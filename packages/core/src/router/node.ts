/**
 * Raw Node.js adapter for Colyseus matchmaking routes used by `colyseus/vite`.
 *
 * This file exists specifically so the Vite plugin can share Vite's dev HTTP
 * server while still exposing the Colyseus `/matchmake/*` endpoints.
 *
 * Keep the matchmaking behavior itself in `router/default_routes.ts` and use
 * this file only as the thin raw Node/Express adapter around it.
 */
import type http from 'http';
import * as matchMaker from '../MatchMaker.ts';
import { setResponse } from '@colyseus/better-call/node';
import { postMatchmakeMethod } from './default_routes.ts';

/** Matchmaking options are small — the cap only stops unbounded buffering. */
const MAX_BODY_SIZE = 1024 * 1024;

const badRequest = (status: number, message: string) =>
  Object.assign(new Error(message), { status });

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let data = '';

    req.on('data', (chunk: Buffer | string) => {
      data += chunk.toString();
      if (data.length > MAX_BODY_SIZE) {
        reject(badRequest(413, 'request body too large'));
        req.destroy();
      }
    });
    // JSON.parse throws on a later tick — uncaught here it kills the process.
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); }
      catch { reject(badRequest(400, 'malformed JSON body')); }
    });
    req.on('error', reject);
  });
}

/**
 * Buffer incoming request bodies and expose them as `req.body` before the
 * server's existing "request" listeners run.
 *
 * Needed when the HTTP server is consumed via `export default` (e.g. on Vercel)
 * rather than `listen()`: the matchmaking router reads the body from `req.body`
 * when present, otherwise from a lazy request stream that does not drain in that
 * mode — which would stall matchmaking POSTs.
 */
export function prereadRequestBodies(server: http.Server) {
  type WithBody = http.IncomingMessage & { body?: unknown };
  const listeners = server.listeners('request') as Array<(req: http.IncomingMessage, res: http.ServerResponse) => void>;
  const run = (req: http.IncomingMessage, res: http.ServerResponse) => {
    for (const listener of listeners) { listener.call(server, req, res); }
  };

  server.removeAllListeners('request');
  server.on('request', (req: WithBody, res) => {
    const method = req.method ?? 'GET';
    const needsBody =
      method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' &&
      req.body === undefined &&
      Number(req.headers['content-length']) > 0;

    if (!needsBody) {
      run(req, res);
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if ((req.headers['content-type'] || '').includes('application/json')) {
        try { req.body = JSON.parse(raw || '{}'); } catch { req.body = raw; }
      } else {
        req.body = raw;
      }
      run(req, res);
    });
    req.on('error', () => run(req, res));
  });
}

function getCorsHeaders(req: http.IncomingMessage, headers?: Headers): Record<string, string> {
  return {
    ...matchMaker.controller.DEFAULT_CORS_HEADERS,
    ...matchMaker.controller.getCorsHeaders(headers),
  };
}

export function createNodeMatchmakingMiddleware() {
  return async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    next: () => void,
  ) => {
    const pathname = (req.url ?? '/').split('?')[0]; // not `new URL()`: it throws on some targets
    const isMatchmakeRoute = pathname.startsWith(`/${matchMaker.controller.matchmakeRoute}/`);

    if (!isMatchmakeRoute) {
      next();
      return;
    }

    const headers = new Headers(req.headers as Record<string, string>);
    const corsHeaders = getCorsHeaders(req, headers);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      next();
      return;
    }

    const match = pathname.match(/^\/matchmake\/(\w+)\/(.+)/);
    if (!match) {
      next();
      return;
    }

    const [, method, roomName] = match;

    let body: any;
    try {
      body = await readBody(req);
    } catch (e: any) {
      // answer here — next() would report a misleading 404 for a bad body
      res.writeHead(e.status ?? 400, { ...corsHeaders, 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
      return;
    }

    try {
      const response = await postMatchmakeMethod({
        params: { method, roomName },
        body,
        headers: req.headers as Record<string, string>,
        request: { headers } as any,
        asResponse: true,
      });

      await setResponse(res, response);

    } catch {
      // Endpoint-level failures are returned as Response when `asResponse` is true.
      // Any thrown error here is unexpected, so let the next middleware decide.
      next();
    }
  };
}
