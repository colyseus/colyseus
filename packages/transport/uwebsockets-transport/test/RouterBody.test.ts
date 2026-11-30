import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createEndpoint, createRouter, defineRoom, defineServer, Room } from "@colyseus/core";
import { uWebSocketsTransport } from "../src/index.ts";

const TEST_PORT = 8593;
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
  opts?: { chunkDelayMs?: number; destroyAfterMs?: number; timeoutMs?: number },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const timers: NodeJS.Timeout[] = [];
    const cleanup = () => {
      for (const timer of timers) { clearTimeout(timer); }
    };

    const socket = net.createConnection({ host: "127.0.0.1", port: TEST_PORT }, () => {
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
    socket.on("close", () => { cleanup(); resolve(response); });
    socket.on("error", (err) => {
      cleanup();
      if (response.length > 0 || opts?.destroyAfterMs !== undefined) {
        resolve(response);
      } else {
        reject(err);
      }
    });
  });
}

describe("router request body limits", () => {
  let server: ReturnType<typeof defineServer>;

  beforeAll(async () => {
    EchoRoom.createdOptions = [];
    server = defineServer({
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

    await server.listen(TEST_PORT);
  });

  afterAll(async () => {
    await server.gracefullyShutdown(false);
  });

  it("validates readBodyMaxTime and readBodyMaxSize in constructor", () => {
    expect(() => new uWebSocketsTransport({ readBodyMaxTime: 0 })).toThrow(RangeError);
    expect(() => new uWebSocketsTransport({ readBodyMaxTime: -1 })).toThrow(RangeError);
    expect(() => new uWebSocketsTransport({ readBodyMaxTime: Number.NaN })).toThrow(RangeError);
    expect(() => new uWebSocketsTransport({ readBodyMaxTime: 2_147_483_648 })).toThrow(RangeError);
    expect(() => new uWebSocketsTransport({ readBodyMaxSize: -1 })).toThrow(RangeError);
    expect(() => new uWebSocketsTransport({ readBodyMaxSize: Number.POSITIVE_INFINITY })).toThrow(RangeError);
  });

  it("accepts normal JSON POST within limits", async () => {
    const res = await fetch(`http://127.0.0.1:${TEST_PORT}/matchmake/create/echo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hello: "world" }),
    });
    expect(res.status).toBe(200);
    expect(EchoRoom.createdOptions).toContainEqual({ hello: "world" });
  });

  it("accepts split-header zero Content-Length POST without timing out", async () => {
    for (const cl of ["0", "00"]) {
      const raw = await sendRawHttp(
        [
          `POST /api/ping HTTP/1.1\r\nHost: 127.0.0.1:${TEST_PORT}\r\n`,
          `Content-Length: ${cl}\r\nConnection: close\r\n\r\n`,
        ],
        { chunkDelayMs: 15 },
      );
      expect(raw).toMatch(/^HTTP\/1\.1 200 /);
    }
  });

  it("rejects oversized Content-Length with 413 before body arrives", async () => {
    const beforeCount = EchoRoom.createdOptions.length;
    const raw = await sendRawHttp([
      `POST /matchmake/create/echo HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${TEST_PORT}\r\n` +
      `Content-Type: application/json\r\n` +
      `Content-Length: ${MAX_BODY_SIZE + 1024}\r\n` +
      `Connection: close\r\n\r\n`,
    ]);
    expect(raw).toMatch(/^HTTP\/1\.1 413 /);
    expect(EchoRoom.createdOptions.length).toBe(beforeCount);
  });

  it("rejects oversized chunked body with 413 without invoking handler", async () => {
    const beforeCount = EchoRoom.createdOptions.length;
    const chunk1 = `{"pad":"${"a".repeat(160)}`;
    const chunk2 = `${"b".repeat(160)}"}`;
    const raw = await sendRawHttp([
      `POST /matchmake/create/echo HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${TEST_PORT}\r\n` +
      `Content-Type: application/json\r\n` +
      `Transfer-Encoding: chunked\r\n` +
      `Connection: close\r\n\r\n` +
      `${Buffer.byteLength(chunk1).toString(16)}\r\n${chunk1}\r\n` +
      `${Buffer.byteLength(chunk2).toString(16)}\r\n${chunk2}\r\n` +
      `0\r\n\r\n`,
    ]);
    expect(raw).toMatch(/^HTTP\/1\.1 413 /);
    expect(EchoRoom.createdOptions.length).toBe(beforeCount);
  });

  it("rejects a slow trickle body with 408 once total readBodyMaxTime elapses", async () => {
    // Complete 24-byte JSON sent in 4 chunks spaced 50ms apart (total 150ms > 120ms,
    // each gap 50ms < 120ms) — ensures total duration is enforced, not idle gap.
    const body = `{"a":"1","b":"2","c":34}`;
    const raw = await sendRawHttp(
      [
        `POST /matchmake/create/echo HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${TEST_PORT}\r\n` +
        `Content-Type: application/json\r\n` +
        `Content-Length: ${Buffer.byteLength(body)}\r\n` +
        `Connection: close\r\n\r\n` +
        body.slice(0, 6),
        body.slice(6, 12),
        body.slice(12, 18),
        body.slice(18),
      ],
      { chunkDelayMs: 50 },
    );
    expect(raw).toMatch(/^HTTP\/1\.1 408 /);
  });

  it("survives client disconnect mid-body and keeps serving requests", async () => {
    await sendRawHttp(
      [
        `POST /matchmake/create/echo HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${TEST_PORT}\r\n` +
        `Content-Type: application/json\r\n` +
        `Content-Length: 100\r\n\r\n` +
        `{"aborted":`,
      ],
      { destroyAfterMs: 20 },
    );

    const health = await fetch(`http://127.0.0.1:${TEST_PORT}/__healthcheck`);
    expect(health.status).toBe(200);
  });
});
