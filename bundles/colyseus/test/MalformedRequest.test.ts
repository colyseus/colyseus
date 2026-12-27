import assert from "assert";
import http from "http";
import { LocalPresence, LocalDriver, matchMaker, defineServer, defineRoom, Room, createEndpoint, createRouter } from "@colyseus/core";
import { WebSocketTransport } from "@colyseus/ws-transport";

class DummyRoom extends Room {}

const TEST_PORT = 8577;

/** Pass Node's HTTP parser, but can't be turned into a `Request`. */
const INVALID_REQUESTS: { [name: string]: http.RequestOptions } = {
  "Host port out of range": { headers: { host: "localhost:99999" } },
  "Host with a space": { headers: { host: "a b" } },
};

/** `fetch` doesn't allow setting the Host header. */
function requestStatus(path: string, options: http.RequestOptions = {}, body?: string) {
  return new Promise<number>((resolve, reject) => {
    // agent: false, as a pooled socket may belong to the previous server on this port
    http.request({ port: TEST_PORT, host: "127.0.0.1", path, agent: false, ...options }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on("error", reject).end(body);
  });
}

async function assertInvalidRequestsRejected() {
  for (const [name, options] of Object.entries(INVALID_REQUESTS)) {
    assert.strictEqual(await requestStatus("/__healthcheck", options), 400, name);

    const post = { method: "POST", headers: { ...options.headers, "content-type": "application/json" } };
    assert.strictEqual(await requestStatus("/matchmake/joinOrCreate/dummy", post, "{}"), 400, `POST, ${name}`);
  }
  assert.strictEqual(await requestStatus("/__healthcheck"), 200);
}

async function assertForwardedProtoAccepted() {
  for (const proto of ["https,http", "1"]) { // appended to by each proxy; not a valid scheme
    assert.strictEqual(await requestStatus("/__healthcheck", { headers: { "x-forwarded-proto": proto } }), 200, proto);
  }
}

describe("Malformed requests", () => {
  let server: ReturnType<typeof defineServer>;

  async function listen(options: Partial<Parameters<typeof defineServer>[0]>) {
    server = defineServer({
      greet: false,
      gracefullyShutdown: false,
      presence: new LocalPresence(),
      driver: new LocalDriver(),
      transport: new WebSocketTransport(),
      rooms: { dummy: defineRoom(DummyRoom) },
      ...options,
    }) as typeof server;
    await matchMaker.setup(new LocalPresence(), new LocalDriver());
    await server.listen(TEST_PORT);
  }

  describe("default router", () => {
    before(() => listen({}));
    after(() => server.gracefullyShutdown(false));

    it("should reply 400 to a request that isn't a valid URL", assertInvalidRequestsRejected);

    it("should accept any X-Forwarded-Proto", assertForwardedProtoAccepted);
  });

  describe("default router with express", () => {
    before(() => listen({
      routes: createRouter({
        rejects: createEndpoint("/rejects", { method: "GET" }, async () => { throw new Error("endpoint failed"); }),
      }, { throwError: true }),
      express: (app) => { app.get("/hello", (_req, res) => { res.send("hi"); }); },
    }));
    after(() => server.gracefullyShutdown(false));

    it("should reply 400 to a request that isn't a valid URL", assertInvalidRequestsRejected);

    it("should accept any X-Forwarded-Proto", assertForwardedProtoAccepted);

    it("should reply 500 when the router itself rejects", async () => {
      assert.strictEqual(await requestStatus("/rejects"), 500);
      assert.strictEqual(await requestStatus("/__healthcheck"), 200);
    });

    it("should still reach express routes", async () => {
      assert.strictEqual(await requestStatus("/hello"), 200);
    });
  });
});
