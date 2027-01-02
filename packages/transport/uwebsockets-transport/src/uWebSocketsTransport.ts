import querystring, { type ParsedUrlQuery } from 'querystring';
import { STATUS_CODES } from 'http';
import uWebSockets, { type WebSocket } from 'uWebSockets.js';
import type express from 'express';

import { type AuthContext, type BeforeUpgradeHandler, Transport, matchMaker, Protocol, createAuthContext, debugAndPrintError, spliceOne, connectClientToRoom, runBeforeUpgrade, CloseCode, isDevMode, type Router } from '@colyseus/core';
import { uWebSocketClient, uWebSocketWrapper } from './uWebSocketClient.ts';
import { Deferred } from '@colyseus/core';

const uWebSocketsExpress = new Deferred<typeof import('uwebsockets-express')>;
let uWebSocketsExpressModule: typeof import('uwebsockets-express') | undefined = undefined;
import('uwebsockets-express')
  .then((module) => uWebSocketsExpress.resolve(module))
  .catch((error) => uWebSocketsExpress.reject(error));

const noop = () => {};

// stands in for an aborted uWS response: cork() never runs its callback
const abortedResponse = { cork: noop };

const DEFAULT_READ_BODY_MAX_TIME = 500;
const DEFAULT_READ_BODY_MAX_SIZE = 1024 * 1024; // 1 MiB
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_CONTENT_LENGTH_DIGITS = 18; // uWS HttpParser::toUnsignedInteger

type ReadBodyResult =
  | { ok: true; body: Buffer<ArrayBuffer> }
  | { ok: false; status: 408 | 413 | 'aborted' };

function readRequestBody(
  res: uWebSockets.HttpResponse,
  contentLength: string,
  hasTransferEncoding: boolean,
  signal: AbortSignal,
  maxTimeMs: number,
  maxBytes: number,
): Promise<ReadBodyResult> {
  if (signal.aborted) {
    return Promise.resolve({ ok: false, status: 'aborted' });
  }

  // uWS has already normalized the header value. Apply its fixed-length parser's rules.
  if (!hasTransferEncoding && contentLength.length > 0 &&
      contentLength.length <= MAX_CONTENT_LENGTH_DIGITS && !/[^0-9]/.test(contentLength)) {
    // Any rounding above MAX_SAFE_INTEGER still exceeds the configured byte cap.
    const declaredLength = Number(contentLength);

    // uWS may skip the terminal onData callback for fixed zero-length bodies
    // when headers arrive across reads.
    if (declaredLength === 0) {
      return Promise.resolve({ ok: true, body: Buffer.alloc(0) });
    }

    if (declaredLength > maxBytes) {
      return Promise.resolve({ ok: false, status: 413 });
    }
  }

  return new Promise<ReadBodyResult>((resolve) => {
    let settled = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];

    const settle = (result: ReadBodyResult) => {
      if (settled) { return; }
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (result.ok === false) { chunks.length = 0; }
      resolve(result);
    };

    const onAbort = () => settle({ ok: false, status: 'aborted' });
    signal.addEventListener('abort', onAbort, { once: true });

    const deadline = performance.now() + maxTimeMs;
    const timer = setTimeout(() => settle({ ok: false, status: 408 }), maxTimeMs);

    res.onData((ab, isLast) => {
      if (settled) { return; }

      totalBytes += ab.byteLength;
      if (totalBytes > maxBytes) {
        settle({ ok: false, status: 413 });
        return;
      }

      // uWS neuters `ab` once onData returns, so copy each non-empty chunk
      if (ab.byteLength > 0) {
        chunks.push(Buffer.from(new Uint8Array(ab)));
      }

      if (isLast) {
        settle(performance.now() >= deadline
          ? { ok: false, status: 408 }
          : { ok: true, body: Buffer.concat(chunks, totalBytes) });
      }
    });
  });
}

// uWS wants the status line before any header, and a synchronous cork callback
function writeResponse(res: uWebSockets.HttpResponse, response: Response, body: ArrayBuffer) {
  res.cork(() => {
    res.writeStatus(`${response.status} ${response.statusText || STATUS_CODES[response.status] || ''}`);
    response.headers.forEach((value, key) => {
      if (key.toLowerCase() !== 'content-length') { res.writeHeader(key, value); }
    });
    res.end(body);
  });
}

function writeEmptyResponse(res: uWebSockets.HttpResponse, status: number) {
  res.cork(() => {
    res.writeStatus(`${status} ${STATUS_CODES[status]}`);
    res.end();
  });
}

export type TransportOptions = Omit<uWebSockets.WebSocketBehavior<any>, "upgrade" | "open" | "pong" | "close" | "message"> & {
  /**
   * Maximum time (in milliseconds) allowed while reading an HTTP request body
   * before the request is rejected with "408 Request Timeout". Accepts finite
   * numbers from 0 to 2,147,483,647. Omit or set to 0 to use the 500 ms default.
   * Router endpoints truncate positive fractional values to whole milliseconds,
   * with a minimum of 1 ms.
   */
  readBodyMaxTime?: number,

  /**
   * Maximum size (in bytes) allowed while reading an HTTP request body on
   * router endpoints before the request is rejected with "413 Payload Too Large".
   * Accepts non-negative safe integers and defaults to 1 MiB. Set to 0 to
   * allow only empty bodies.
   */
  readBodyMaxSize?: number,

  /**
   * Intercepts an incoming WebSocket upgrade request, before the handshake.
   * Return a `Response` to answer the request instead of upgrading it.
   */
  beforeUpgrade?: BeforeUpgradeHandler,
};

type RawWebSocketClient = uWebSockets.WebSocket<any> & {
  url: string,
  searchParams: ParsedUrlQuery,
  context: AuthContext,
};

export class uWebSocketsTransport extends Transport {
  public app: uWebSockets.TemplatedApp;

  protected clients: RawWebSocketClient[] = [];
  protected clientWrappers = new WeakMap<RawWebSocketClient, uWebSocketWrapper>();

  private _listeningSocket: any;
  private _originalRawSend: typeof uWebSocketClient.prototype.raw | null = null;
  private _expressApp?: express.Application;
  private _readBodyMaxTime?: number;
  private _readBodyMaxSize?: number;
  private _beforeUpgrade?: BeforeUpgradeHandler;

  constructor(options: TransportOptions = {}, appOptions: uWebSockets.AppOptions = {}) {
    super();

    // not uWS.WebSocketBehavior options — must not be spread into app.ws()
    const { readBodyMaxTime, readBodyMaxSize, beforeUpgrade, ...wsOptions } = options;
    if (readBodyMaxTime !== undefined && (!Number.isFinite(readBodyMaxTime) || readBodyMaxTime < 0 || readBodyMaxTime > MAX_TIMEOUT_MS)) {
      throw new RangeError(`readBodyMaxTime must be a finite number between 0 and ${MAX_TIMEOUT_MS}`);
    }
    if (readBodyMaxSize !== undefined && (!Number.isSafeInteger(readBodyMaxSize) || readBodyMaxSize < 0)) {
      throw new RangeError('readBodyMaxSize must be a non-negative safe integer');
    }

    this.app = (appOptions.cert_file_name && appOptions.key_file_name)
      ? uWebSockets.SSLApp(appOptions)
      : uWebSockets.App(appOptions);

    this._readBodyMaxTime = readBodyMaxTime;
    this._readBodyMaxSize = readBodyMaxSize;
    this._beforeUpgrade = beforeUpgrade;

    if (wsOptions.maxBackpressure === undefined) {
      wsOptions.maxBackpressure = 1024 * 1024;
    }

    if (wsOptions.compression === undefined) {
      wsOptions.compression = uWebSockets.DISABLED;
    }

    if (wsOptions.maxPayloadLength === undefined) {
      wsOptions.maxPayloadLength = 4 * 1024;
    }

    if (wsOptions.sendPingsAutomatically === undefined) {
      wsOptions.sendPingsAutomatically = true;
    }

    this.app.ws('/*', {
      ...wsOptions,

      upgrade: (res, req, context) => {
        // get all headers
        const rawHeaders: { [id: string]: string } = {};
        req.forEach((key, value) => rawHeaders[key] = value);

        const query = req.getQuery();
        const searchParams = querystring.parse(query);
        const url = req.getUrl();

        const userData = {
          url,
          searchParams,
          context: createAuthContext({
            headers: rawHeaders,
            token: searchParams._authToken as string,
            remoteAddress: Buffer.from(res.getRemoteAddressAsText()).toString(),
          }),
        };

        // uWS discards `req` as soon as this handler returns, so the handshake
        // headers must be read here — before `beforeUpgrade` gets a chance to yield.
        const secWebSocketKey = req.getHeader('sec-websocket-key');
        const secWebSocketProtocol = req.getHeader('sec-websocket-protocol');
        const secWebSocketExtensions = req.getHeader('sec-websocket-extensions');

        // res.upgrade() immediately calls the open handler; res must not be used after it
        if (this._beforeUpgrade === undefined) {
          res.upgrade(userData, secWebSocketKey, secWebSocketProtocol, secWebSocketExtensions, context);
          return;
        }

        // uWS aborts the process if a handler yields without responding or attaching this
        let aborted = false;
        res.onAborted(() => { aborted = true; });

        runBeforeUpgrade(this._beforeUpgrade, query ? `${url}?${query}` : url, userData.context)
          .then(async (response) => {
            if (response !== undefined) {
              const body = await response.arrayBuffer(); // read before corking
              if (!aborted) { writeResponse(res, response, body); }
              return;
            }

            if (!aborted) {
              res.cork(() => res.upgrade(userData, secWebSocketKey, secWebSocketProtocol, secWebSocketExtensions, context));
            }
          })
          .catch(debugAndPrintError);
      },

      open: async (ws: WebSocket<any>) => {
        // ws.pingCount = 0;
        await this.onConnection(ws as RawWebSocketClient);
      },

      // pong: (ws: RawWebSocketClient) => {
      //     ws.pingCount = 0;
      // },

      close: (ws: WebSocket<any>, code: number, message: ArrayBuffer) => {
        // remove from client list
        spliceOne(this.clients, this.clients.indexOf(ws as RawWebSocketClient));

        const clientWrapper = this.clientWrappers.get(ws as RawWebSocketClient);
        if (clientWrapper) {
          this.clientWrappers.delete(ws as RawWebSocketClient);

          // emit 'close' on wrapper
          clientWrapper.emit('close', code);
        }
      },

      message: (ws: WebSocket<any>, message: ArrayBuffer, isBinary: boolean) => {
        // emit 'message' on wrapper
        this.clientWrappers.get(ws as RawWebSocketClient)?.emit('message', Buffer.from(message));
      },

    });
  }

  public getExpressApp(): Promise<express.Application> | express.Application {
    if (!this._expressApp) {
      return new Promise(async (resolve, reject) => {
        try {
          const module = await uWebSocketsExpress;
          uWebSocketsExpressModule = module;

          // Temporarily stub `app.any` to prevent uwebsockets-express Application.init()
          // from registering its own catch-all handler — we manage HTTP routing ourselves
          // in bindRouter().
          const originalAny = this.app.any;
          this.app.any = (() => this.app) as any;
          this._expressApp = (module.default(this.app, { readBodyMaxTime: this._readBodyMaxTime }) as unknown) as express.Application;
          this.app.any = originalAny;
          resolve(this._expressApp);
        } catch (error) {
          reject(error);
          console.warn("");
          console.warn("❌ Error: could not initialize express.");
          console.warn("");
          console.warn("    For Express v5, use:");
          console.warn("    👉 npm install --save uwebsockets-express@^2.0.1");
          console.warn("");
          console.warn("    For Express v4, use:");
          console.warn("    👉 npm install --save uwebsockets-express@^1.4.1");
          console.warn("");
          process.exit();
        }
      });
    }
    return this._expressApp;
  }

  public bindRouter(router: Router) {
    const readBodyMaxTime = Math.max(1, Math.trunc(this._readBodyMaxTime || DEFAULT_READ_BODY_MAX_TIME));

    const getCorsHeaders = (requestHeaders: Headers) => {
      return Object.assign(
        {},
        matchMaker.controller.DEFAULT_CORS_HEADERS,
        matchMaker.controller.getCorsHeaders(requestHeaders)
      );
    }

    const writeCorsHeaders = (res: uWebSockets.HttpResponse, requestHeaders: Headers) => {
      // skip if aborted
      if (res.aborted) { return; }

      const headers = getCorsHeaders(requestHeaders);

      for (const header in headers) {
        res.writeHeader(header, headers[header].toString());
      }

      return true;
    }

    this.app.options("/*", (res, req) => {
      res.onAborted(() => res.aborted = true);

      // cache all headers
      const reqHeaders = new Headers();
      req.forEach((key, value) => reqHeaders.set(key, value));

      res.cork(() => {
        res.writeStatus("204 No Content");
        writeCorsHeaders(res, reqHeaders);
        res.end();
      });
    });

    const onRequest = async (res: uWebSockets.HttpResponse, req: uWebSockets.HttpRequest) => {
      const abortController = new AbortController();

      res.onAborted(() => {
        res.aborted = true;
        abortController.abort();
      });

      // cache all headers and request info synchronously
      // (uWebSockets.js req is only valid in the synchronous callback scope)
      const headers = new Headers();
      req.forEach((key, value) => headers.set(key, value));

      const method = req.getMethod().toUpperCase();
      const url = req.getUrl();
      const query = req.getQuery();
      const contentLength = req.getHeader('content-length');
      const hasTransferEncoding = req.getHeader('transfer-encoding') !== '';
      const remoteAddress = res.getRemoteAddressAsText();

      // check if the route is defined in the router
      // if so, use the router handler, otherwise fallback to express
      if (router.findRoute(method, url) !== undefined) {
        const referrer = headers.get('referer');
        const requestInit: RequestInit = {
          method,
          referrer: URL.canParse(referrer) ? referrer : undefined, // Request throws on an invalid one
          keepalive: headers.get('keep-alive') === 'true',
          headers,
          signal: abortController.signal,
        };

        const sendStatus = (status: number, closeConnection = false) => {
          if (res.aborted) { return; }
          res.cork(() => {
            res.writeStatus(`${status} ${STATUS_CODES[status] || ''}`);
            writeCorsHeaders(res, headers);
            res.end('', closeConnection);
          });
        };

        // read request body
        if (method !== "GET" && method !== "HEAD") {
          const bodyResult = await readRequestBody(
            res,
            contentLength,
            hasTransferEncoding,
            abortController.signal,
            readBodyMaxTime,
            this._readBodyMaxSize ?? DEFAULT_READ_BODY_MAX_SIZE,
          );

          if (bodyResult.ok === false) {
            if (bodyResult.status !== 'aborted') {
              sendStatus(bodyResult.status, true);
            }
            return;
          }

          if (res.aborted) { return; }
          requestInit.body = bodyResult.body;
        }

        const fullUrl = `http://${headers.get('host') || 'localhost'}${url}${(query ? `?${query}` : '')}`;
        let request: Request;
        try {
          request = new Request(fullUrl, requestInit);
        } catch (e: any) {
          // e.g. an out-of-range port in `Host`
          if (!res.aborted) { writeEmptyResponse(res, 400); }
          return;
        }

        const response = await router.handler(request);
        if (res.aborted) { return; }

        // read response body before cork (cork callback must be synchronous)
        const responseBody = await response.arrayBuffer();

        // skip if aborted while reading response body
        if (res.aborted) { return; }

        // writeStatus() must be called before writeHeader() in uWebSockets.js
        res.cork(() => {
          res.writeStatus(`${response.status} ${response.statusText}`);
          writeCorsHeaders(res, headers);
          response.headers.forEach((value, key) => {
            if (key.toLowerCase() !== 'content-length') {
              res.writeHeader(key, value);
            }
          });
          res.end(responseBody);
        });

      } else if (this._expressApp) {
        // skip if already aborted
        if (res.aborted) { return; }

        const corsHeaders = getCorsHeaders(headers);

        const ereq = new uWebSocketsExpressModule.IncomingMessage(req, res, this._expressApp as any, {
          headers: Object.fromEntries((headers as any).entries()),
          method,
          url,
          query,
          remoteAddress
        });
        const eres = new uWebSocketsExpressModule.ServerResponse(res, req, this._expressApp);

        // a late response must not touch the aborted uWS response
        abortController.signal.addEventListener('abort', () => {
          eres.finished = true; // end() bails on it
          if (!eres.writableEnded) { (eres as any).writableEnded = true; } // own field in 1.x, getter over `finished` in 2.x
          (eres as any).res = abortedResponse; // the wrapper only writes inside res.cork()
        });

        // Apply CORS headers through the Express response wrapper
        for (const header in corsHeaders) {
          eres.setHeader(header, corsHeaders[header].toString());
        }

        // uwebsockets-express <= 2.0.2 emits a bare 'error' on body-read timeout,
        // which throws process-wide when unhandled (colyseus/uWebSockets-express#43)
        // TODO: remove once minimum uwebsockets-express is >= 2.0.3
        ereq.on('error', noop);

        // Read the request body from uWebSockets before passing to express
        // (uWebSockets requires res.onData() to be called to consume the body)
        try {
          await ereq._readBody();
        } catch (e: any) {
          // every rejection is a body-read timeout (versions <= 2.0.2 reject without
          // an error value); eres.end() is a no-op if the client already aborted
          eres.statusCode = 408;
          eres.end();
          return;
        }

        // skip if aborted during body read
        if (res.aborted) { return; }

        this._expressApp['handle'](ereq, eres);
      }
    };

    this.app.any('/*', (res, req) => {
      // nothing above this can catch: a rejection would shut the process down
      return onRequest(res, req).catch((e) => {
        debugAndPrintError(e);
        if (res.aborted) { return; }
        try { writeEmptyResponse(res, 500); } catch { } // uWS throws if it was already answered
      });
    });
  }

  public listen(port: number, hostname?: string, backlog?: number, listeningListener?: () => void) {
    const callback = (listeningSocket: any) => {
      this._listeningSocket = listeningSocket;
      listeningListener?.();
    };

    if (typeof (port) === "string") {
      this.app.listen_unix(callback, port);

    } else {
      this.app.listen(port, callback);

    }
    return this;
  }

  public shutdown() {
    if (this._listeningSocket) {
      uWebSockets.us_listen_socket_close(this._listeningSocket);
    }
  }

  public simulateLatency(milliseconds: number) {
    if (this._originalRawSend == null) {
      this._originalRawSend = uWebSocketClient.prototype.raw;
    }

    const originalRawSend = this._originalRawSend;
    uWebSocketClient.prototype.raw = milliseconds <= Number.EPSILON ? originalRawSend : function (...args: any[]) {
      // copy buffer
      let [buf, ...rest] = args;
      buf = Buffer.from(buf);
      // @ts-ignore
      setTimeout(() => originalRawSend.apply(this, [buf, ...rest]), milliseconds);
    };
  }

  protected async onConnection(rawClient: RawWebSocketClient) {
    const wrapper = new uWebSocketWrapper(rawClient);
    // keep reference to client and its wrapper
    this.clients.push(rawClient);
    this.clientWrappers.set(rawClient, wrapper);

    const url = rawClient.url;
    const searchParams = rawClient.searchParams;

    const sessionId = searchParams.sessionId as string;
    const processAndRoomId = url.match(/\/[a-zA-Z0-9_\-]+\/([a-zA-Z0-9_\-]+)$/);
    const roomId = processAndRoomId && processAndRoomId[1];

    // If sessionId is not provided, allow ping-pong utility.
    if (!sessionId && !roomId) {
      // Disconnect automatically after 1 second if no message is received.
      // uWS throws "Invalid access of closed uWS.WebSocket" if the socket closed between the readyState check and the end()/close() call.
      const timeout = setTimeout(() => {
        try { rawClient.close(); } catch (e: any) {}
      }, 1000);
      wrapper.on('message', (_) => {
        try { rawClient.send(new Uint8Array([Protocol.PING]), true); } catch (e: any) {}
      });
      wrapper.on('close', () => clearTimeout(timeout));
      return;
    }

    const room = matchMaker.getLocalRoomById(roomId);
    const client = new uWebSocketClient(sessionId, wrapper);
    const reconnectionToken = searchParams.reconnectionToken as string;
    const skipHandshake = (searchParams.skipHandshake !== undefined);

    try {
      await connectClientToRoom(room, client, rawClient.context, {
        reconnectionToken,
        skipHandshake
      });

    } catch (e: any) {
      debugAndPrintError(e);

      // send error code to client then terminate
      client.error(e.code, e.message, () => {
        // uWS throws "Invalid access of closed uWS.WebSocket" if the socket closed between the readyState check and the end()/close() call.
        // Use MAY_TRY_RECONNECT in devMode so the SDK retries — the seat
        // may not be reserved yet during HMR reload.
        try {
          rawClient.end(reconnectionToken
            ? (isDevMode)
              ? CloseCode.MAY_TRY_RECONNECT
              : CloseCode.FAILED_TO_RECONNECT
            : CloseCode.WITH_ERROR);
        } catch (e: any) {}
      });
    }
  }

}
