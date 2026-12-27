import http from "http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type express from "express";

import { createEndpoint, createRouter, defineServer } from "@colyseus/core";
import { Client } from "@colyseus/sdk";
import { uWebSocketsTransport } from "../src/index.ts";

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
