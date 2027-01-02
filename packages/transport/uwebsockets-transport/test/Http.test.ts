import http from "http";
import net from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type express from "express";
import type { HttpRequest, HttpResponse } from "uWebSockets.js";

import { createEndpoint, createRouter, defineRoom, defineServer, Room } from "@colyseus/core";
import { Client } from "@colyseus/sdk";
import { uWebSocketsTransport, type TransportOptions } from "../src/index.ts";

const TEST_PORT = 8592;

let server: ReturnType<typeof defineServer>;
let onSlowRequest: (res: express.Response) => void;

const client = new Client(`http://127.0.0.1:${TEST_PORT}`);

beforeAll(async () => {
  server = defineServer({
    greet: false,
    transport: new uWebSocketsTransport(),
    rooms: {},
    routes: createRouter({
      echo: createEndpoint("/echo", { method: "POST" }, async (ctx) => ctx.body),
      rejects: createEndpoint("/rejects", { method: "GET" }, async () => { throw new Error("endpoint failed"); }),
    }, { throwError: true }),
    express: (app) => {
      app.get("/slow", (_req, res) => onSlowRequest(res));
      app.get("/health", (_req, res) => res.json({ status: "ok" }));
    },
  });

  await server.listen(TEST_PORT);
});

afterAll(async () => {
  await server.gracefullyShutdown(false);
});

/**
 * A client that disconnects before an Express route responds must not take the
 * process down when the route responds anyway. (#1005, #924)
 */
describe("response after client abort", () => {
  /** Resolves with the response of the next `/slow` request, left unanswered. */
  function nextSlowRequest() {
    return new Promise<express.Response>((resolve) => onSlowRequest = resolve);
  }

  /** Requests `/slow`, disconnects, and resolves once the server noticed. */
  async function abortedRequest() {
    const reached = nextSlowRequest();
    const controller = new AbortController();
    const request = client.http.get("/slow", { signal: controller.signal });

    const res = await reached;
    controller.abort();
    await expect(request).rejects.toThrow();

    await expect.poll(() => res.writableEnded).toBe(true);
    return res;
  }

  const writeHeadAndEnd = (res: express.Response) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
  };

  const RESPONSES: { [name: string]: (res: express.Response) => void } = {
    "res.json()": (res) => res.json({ ok: true }),
    "res.status().send()": (res) => res.status(500).send("failed"),
    "res.writeHead() + res.end()": writeHeadAndEnd,
    "res.write() + res.end()": (res) => {
      res.write("partial");
      res.end("ok");
    },
    "res.redirect()": (res) => res.redirect("/health"),
  };

  for (const [name, respond] of Object.entries(RESPONSES)) {
    it(`${name} should be a no-op`, async () => {
      respond(await abortedRequest());

      // server remains operational
      const health = await client.http.get("/health");
      expect(health.data).toEqual({ status: "ok" });
    });
  }

  it("should still respond to a client that stays connected", async () => {
    const reached = nextSlowRequest();
    const request = client.http.get("/slow");

    writeHeadAndEnd(await reached);

    expect((await request).data).toBe("ok");
  });
});

/** No request may take the process down, however malformed. */
describe("malformed requests", () => {
  /** `fetch` doesn't allow setting the Host header. */
  function requestStatus(path: string, options: http.RequestOptions = {}, body?: string) {
    return new Promise<number | undefined>((resolve, reject) => {
      http.request({ port: TEST_PORT, host: "127.0.0.1", path, ...options }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on("error", reject).end(body);
    });
  }

  for (const host of ["localhost:99999", "a b"]) {
    it(`should reply 400 to Host "${host}"`, async () => {
      expect(await requestStatus("/__healthcheck", { headers: { host } })).toBe(400);
      expect(await requestStatus("/echo", {
        method: "POST",
        headers: { host, "content-type": "application/json" },
      }, "{}")).toBe(400);

      expect(await requestStatus("/__healthcheck")).toBe(200);
    });
  }

  it("should ignore a Referer that isn't a URL", async () => {
    expect(await requestStatus("/__healthcheck", { headers: { referer: "foo" } })).toBe(200);
  });

  it("should reply 500 when the router itself rejects", async () => {
    expect(await requestStatus("/rejects")).toBe(500);
    expect(await requestStatus("/__healthcheck")).toBe(200);
  });
});

const BODY_LIMITS_PORT = 8593;
const MAX_BODY_SIZE = 256;
const MAX_BODY_TIME = 120;

class EchoRoom extends Room {
  static createdOptions: unknown[] = [];
  onCreate(options: unknown) {
    EchoRoom.createdOptions.push(options);
  }
}

function sendRawHttp(
  chunks: string[],
  opts?: { chunkDelayMs?: number; destroyAfterMs?: number; timeoutMs?: number; requireServerClose?: boolean },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const timers: NodeJS.Timeout[] = [];
    const cleanup = () => {
      for (const timer of timers) { clearTimeout(timer); }
    };

    const socket = net.createConnection({ host: "127.0.0.1", port: BODY_LIMITS_PORT }, () => {
      chunks.forEach((chunk, index) => {
        if (index === 0 || !opts?.chunkDelayMs) {
          socket.write(chunk);
        } else {
          timers.push(setTimeout(() => {
            if (!socket.destroyed) { socket.write(chunk); }
          }, opts.chunkDelayMs * index));
        }
      });

      if (opts?.destroyAfterMs !== undefined) {
        timers.push(setTimeout(() => {
          socket.destroy();
          cleanup();
          resolve("");
        }, opts.destroyAfterMs));
      }
    });

    socket.setTimeout(opts?.timeoutMs ?? 2000, () => {
      socket.destroy(new Error("raw HTTP test socket timed out"));
    });

    let response = "";
    socket.on("data", (chunk) => {
      response += chunk.toString("utf8");
    });
    socket.on("end", () => { cleanup(); resolve(response); });
    socket.on("close", () => {
      cleanup();
      if (opts?.requireServerClose) {
        reject(new Error("server did not end the connection"));
      } else {
        resolve(response);
      }
    });
    socket.on("error", (err) => {
      cleanup();
      if (!opts?.requireServerClose && (response.length > 0 || opts?.destroyAfterMs !== undefined)) {
        resolve(response);
      } else {
        reject(err);
      }
    });
  });
}

describe("router body read lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function startRequest(
    options: Pick<TransportOptions, "readBodyMaxTime" | "readBodyMaxSize"> = {},
    headers: Record<string, string> = { "content-type": "text/plain", "content-length": "2" },
  ) {
    const transport = new uWebSocketsTransport(options);
    const route = vi.fn(async () => new Response("OK"));
    const register = vi.spyOn(transport.app, "any").mockReturnValue(transport.app);
    transport.bindRouter(createRouter({
      ping: createEndpoint("/api/ping", { method: "POST" }, route),
    }, { throwError: true }));
    const [, handleRequest] = register.mock.calls[0];
    register.mockRestore();
    transport.app.close();

    const unexpectedCall = () => { throw new Error("unexpected native request or response method"); };
    const request: HttpRequest = {
      forEach(callback) {
        for (const [name, value] of Object.entries(headers)) { callback(name, value); }
      },
      getHeader: (name) => headers[name] ?? "",
      getMethod: () => "post",
      getQuery: () => "",
      getUrl: () => "/api/ping",
      getCaseSensitiveMethod: unexpectedCall,
      getParameter: unexpectedCall,
      setYield: unexpectedCall,
    };
    const response: HttpResponse = {
      onData: vi.fn(() => response),
      onAborted: vi.fn(() => response),
      cork(callback) { callback(); return response; },
      getRemoteAddressAsText: () => new ArrayBuffer(0),
      writeStatus: vi.fn(() => response),
      writeHeader: vi.fn(() => response),
      end: vi.fn(() => response),
      close: unexpectedCall,
      pause: unexpectedCall,
      resume: unexpectedCall,
      write: unexpectedCall,
      endWithoutBody: unexpectedCall,
      tryEnd: unexpectedCall,
      getWriteOffset: unexpectedCall,
      onWritable: unexpectedCall,
      getRemoteAddress: unexpectedCall,
      getProxiedRemoteAddress: unexpectedCall,
      getProxiedRemoteAddressAsText: unexpectedCall,
      upgrade: unexpectedCall,
    };

    const done = handleRequest(response, request);
    const onData = (data: ArrayBuffer, isLast: boolean) => {
      const callback = vi.mocked(response.onData).mock.lastCall?.[0];
      if (callback === undefined) { throw new Error("no registered body callback"); }
      callback(data, isLast);
    };
    const [[onAborted]] = vi.mocked(response.onAborted).mock.calls;
    return { response, route, done, onData, onAborted };
  }

  it.each([
    { readBodyMaxTime: undefined, expectedMs: 500 },
    { readBodyMaxTime: 0, expectedMs: 500 },
    { readBodyMaxTime: 0.5, expectedMs: 1 },
    { readBodyMaxTime: 1000.5, expectedMs: 1000 },
  ])(
    "uses a $readBodyMaxTime body timeout setting as $expectedMs ms on the router",
    async ({ readBodyMaxTime, expectedMs }) => {
      const { response, route, done } = startRequest({ readBodyMaxTime });

      await vi.advanceTimersByTimeAsync(expectedMs - 1);
      expect(response.end).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await done;
      expect(response.writeStatus).toHaveBeenCalledWith("408 Request Timeout");
      expect(response.end).toHaveBeenCalledWith("", true);
      expect(route).not.toHaveBeenCalled();
    },
  );

  it("rejects a final chunk at the effective fractional timeout while its timer is pending", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const { response, route, done, onData } = startRequest({ readBodyMaxTime: 1000.5 });

    clock.mockReturnValue(600);
    onData(new Uint8Array([97]).buffer, false);
    clock.mockReturnValue(1000);
    onData(new Uint8Array([98]).buffer, true);
    await done;

    expect(response.writeStatus).toHaveBeenCalledWith("408 Request Timeout");
    expect(response.end).toHaveBeenCalledWith("", true);
    expect(route).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("settles an aborted body read immediately and ignores later data", async () => {
    const { response, route, done, onData, onAborted } = startRequest({ readBodyMaxTime: 100 });

    onAborted();
    await done;
    onData(new Uint8Array([97, 98]).buffer, true);

    expect(vi.getTimerCount()).toBe(0);
    expect(response.end).not.toHaveBeenCalled();
    expect(route).not.toHaveBeenCalled();
  });

  it("passes all chunks to the router when the body exactly reaches the byte cap", async () => {
    const { response, route, done, onData } = startRequest({ readBodyMaxSize: 2 });
    onData(new Uint8Array([97]).buffer, false);
    await vi.advanceTimersByTimeAsync(0);
    expect(route).not.toHaveBeenCalled();
    onData(new Uint8Array([98]).buffer, true);
    await done;

    expect(route).toHaveBeenCalledOnce();
    expect(route).toHaveBeenCalledWith(expect.objectContaining({ body: "ab" }));
    expect(response.writeStatus).toHaveBeenCalledWith(expect.stringMatching(/^200 /));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("admits only an empty body when the byte cap is zero", async () => {
    const empty = startRequest({ readBodyMaxSize: 0 }, { "content-length": "0" });
    await empty.done;
    expect(empty.route).toHaveBeenCalledOnce();
    expect(empty.response.writeStatus).toHaveBeenCalledWith(expect.stringMatching(/^200 /));

    const nonempty = startRequest({ readBodyMaxSize: 0 });
    await nonempty.done;
    expect(nonempty.route).not.toHaveBeenCalled();
    expect(nonempty.response.writeStatus).toHaveBeenCalledWith("413 Payload Too Large");
    expect(nonempty.response.end).toHaveBeenCalledWith("", true);
  });

  it("returns 400 if the request cannot be constructed", async () => {
    const { response, route, done } = startRequest({}, { host: ":", "content-length": "0" });
    await done;

    expect(response.writeStatus).toHaveBeenCalledWith("400 Bad Request");
    expect(response.end).toHaveBeenCalledWith();
    expect(route).not.toHaveBeenCalled();
  });

  it("returns 500 if the router fails after an accepted body", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { response, route, done, onData } = startRequest();
    route.mockRejectedValueOnce(new Error("test router failure"));
    onData(new Uint8Array([97, 98]).buffer, true);
    await done;

    expect(route).toHaveBeenCalledOnce();
    expect(response.writeStatus).toHaveBeenCalledWith("500 Internal Server Error");
    expect(response.end).toHaveBeenCalledWith();
  });

  it("returns 500 if reading the router response body fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { response, route, done, onData } = startRequest();
    const body = new ReadableStream({
      pull(controller) { controller.error(new Error("test response body failure")); },
    });
    route.mockResolvedValueOnce(new Response(body));
    onData(new Uint8Array([97, 98]).buffer, true);
    await done;

    expect(route).toHaveBeenCalledOnce();
    expect(response.writeStatus).toHaveBeenCalledWith("500 Internal Server Error");
    expect(response.end).toHaveBeenCalledWith();
  });
});

it("validates readBodyMaxTime and readBodyMaxSize in constructor", () => {
  expect(() => new uWebSocketsTransport({ readBodyMaxTime: -1 })).toThrow(RangeError);
  expect(() => new uWebSocketsTransport({ readBodyMaxTime: Number.NaN })).toThrow(RangeError);
  expect(() => new uWebSocketsTransport({ readBodyMaxTime: Number.POSITIVE_INFINITY })).toThrow(RangeError);
  expect(() => new uWebSocketsTransport({ readBodyMaxTime: 2_147_483_648 })).toThrow(RangeError);
  expect(() => new uWebSocketsTransport({ readBodyMaxSize: -1 })).toThrow(RangeError);
  expect(() => new uWebSocketsTransport({ readBodyMaxSize: 0.5 })).toThrow(RangeError);
  expect(() => new uWebSocketsTransport({ readBodyMaxSize: Number.MAX_SAFE_INTEGER + 1 })).toThrow(RangeError);
  expect(() => new uWebSocketsTransport({ readBodyMaxSize: Number.POSITIVE_INFINITY })).toThrow(RangeError);
});

describe("router request body limits", () => {
  let bodyLimitsServer: ReturnType<typeof defineServer>;

  beforeAll(async () => {
    EchoRoom.createdOptions = [];
    bodyLimitsServer = defineServer({
      greet: false,
      transport: new uWebSocketsTransport({
        readBodyMaxTime: MAX_BODY_TIME,
        readBodyMaxSize: MAX_BODY_SIZE,
      }),
      rooms: {
        echo: defineRoom(EchoRoom),
      },
      routes: createRouter({
        ping: createEndpoint("/api/ping", { method: "POST" }, async (ctx) => {
          return { ok: true, body: ctx.body ?? null };
        }),
      }),
    });

    await bodyLimitsServer.listen(BODY_LIMITS_PORT);
  });

  afterAll(async () => {
    await bodyLimitsServer.gracefullyShutdown(false);
  });

  async function expectEcho(options: Record<string, string>) {
    const res = await fetch(`http://127.0.0.1:${BODY_LIMITS_PORT}/matchmake/create/echo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(options),
    });
    expect(res.status).toBe(200);
    expect(EchoRoom.createdOptions.at(-1)).toEqual(options);
  }

  it("accepts normal JSON POST within limits", async () => {
    await expectEcho({ hello: "world" });
  });

  it("accepts and parses a multipart body at the exact byte cap", async () => {
    const boundary = "router-body-test";
    const prefix = `--${boundary}\r\nContent-Disposition: form-data; name="field"\r\n\r\n`;
    const suffix = `\r\n--${boundary}--\r\n`;
    const field = "x".repeat(MAX_BODY_SIZE - Buffer.byteLength(prefix + suffix));
    const body = prefix + field + suffix;
    expect(Buffer.byteLength(body)).toBe(MAX_BODY_SIZE);

    const res = await fetch(`http://127.0.0.1:${BODY_LIMITS_PORT}/api/ping`, {
      method: "POST",
      headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
      body,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, body: { field } });
  });

  it("accepts split-header zero Content-Length POST without timing out", async () => {
    for (const cl of ["0", "00"]) {
      const raw = await sendRawHttp(
        [
          `POST /api/ping HTTP/1.1\r\nHost: 127.0.0.1:${BODY_LIMITS_PORT}\r\n`,
          `Content-Type: text/plain\r\nContent-Length: ${cl}\r\nConnection: close\r\n\r\n`,
        ],
        { chunkDelayMs: 15 },
      );
      expect(raw).toMatch(/^HTTP\/1\.1 200 /);
      expect(JSON.parse(raw.split("\r\n\r\n")[1])).toEqual({ ok: true, body: "" });
    }
  });

  it.each([
    { description: "without a length header", framing: "\r\n" },
    { description: "with chunked framing", framing: "Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n" },
  ])("accepts an empty POST $description", async ({ framing }) => {
    const raw = await sendRawHttp([
      `POST /api/ping HTTP/1.1\r\nHost: 127.0.0.1:${BODY_LIMITS_PORT}\r\n` +
      `Content-Type: text/plain\r\nConnection: close\r\n${framing}`,
    ]);
    expect(raw).toMatch(/^HTTP\/1\.1 200 /);
    expect(JSON.parse(raw.split("\r\n\r\n")[1])).toEqual({ ok: true, body: "" });
  });

  it("rejects oversized Content-Length with 413 before body arrives", async () => {
    const beforeCount = EchoRoom.createdOptions.length;
    const raw = await sendRawHttp([
      `POST /matchmake/create/echo HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${BODY_LIMITS_PORT}\r\n` +
      `Content-Type: application/json\r\n` +
      `Content-Length: ${MAX_BODY_SIZE + 1024}\r\n\r\n`,
    ], { requireServerClose: true });
    expect(raw).toMatch(/^HTTP\/1\.1 413 /);
    expect(EchoRoom.createdOptions.length).toBe(beforeCount);
  });

  it("rejects oversized chunked body with 413 without invoking handler", async () => {
    const beforeCount = EchoRoom.createdOptions.length;
    const chunk1 = `{"pad":"${"a".repeat(160)}`;
    const chunk2 = `${"b".repeat(160)}"}`;
    const raw = await sendRawHttp([
      `POST /matchmake/create/echo HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${BODY_LIMITS_PORT}\r\n` +
      `Content-Type: application/json\r\n` +
      `Transfer-Encoding: chunked\r\n\r\n` +
      `${Buffer.byteLength(chunk1).toString(16)}\r\n${chunk1}\r\n` +
      `${Buffer.byteLength(chunk2).toString(16)}\r\n${chunk2}\r\n` +
      `0\r\n\r\n`,
    ], { requireServerClose: true });
    expect(raw).toMatch(/^HTTP\/1\.1 413 /);
    expect(EchoRoom.createdOptions.length).toBe(beforeCount);
  });

  it("rejects a slow trickle body with 408 once total readBodyMaxTime elapses", async () => {
    // Complete 24-byte JSON sent in 4 chunks spaced 50ms apart (total 150ms > 120ms,
    // each gap 50ms < 120ms) — ensures total duration is enforced, not idle gap.
    const body = `{"a":"1","b":"2","c":34}`;
    const beforeCount = EchoRoom.createdOptions.length;
    const raw = await sendRawHttp(
      [
        `POST /matchmake/create/echo HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${BODY_LIMITS_PORT}\r\n` +
        `Content-Type: application/json\r\n` +
        `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n` +
        body.slice(0, 6),
        body.slice(6, 12),
        body.slice(12, 18),
        body.slice(18),
      ],
      { chunkDelayMs: 50, requireServerClose: true },
    );
    expect(raw).toMatch(/^HTTP\/1\.1 408 /);
    expect(EchoRoom.createdOptions.length).toBe(beforeCount);
    await expectEcho({ recovered: "after timeout" });
  });

  it("survives client disconnect mid-body and keeps serving requests", async () => {
    const beforeCount = EchoRoom.createdOptions.length;
    await sendRawHttp(
      [
        `POST /matchmake/create/echo HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${BODY_LIMITS_PORT}\r\n` +
        `Content-Type: application/json\r\n` +
        `Content-Length: 100\r\n\r\n` +
        `{"aborted":`,
      ],
      { destroyAfterMs: 20 },
    );

    expect(EchoRoom.createdOptions.length).toBe(beforeCount);
    await expectEcho({ recovered: "after disconnect" });
  });
});
