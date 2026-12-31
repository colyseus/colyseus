/** Messages the SDK never sends: one error logged at most, however many arrive together. */
import assert from "assert";
import WebSocket from "ws";
import { once } from "events";
import { z } from "zod";
import * as Colyseus from "@colyseus/sdk";
import { schema, t } from "@colyseus/schema";
import { CloseCode, Protocol, ProtocolModifier, Room, Server, matchMaker, validate } from "@colyseus/core";
import { captureConsole } from "./utils/index.ts";

const TEST_PORT = 8586;
const BURST = 50;

// type "x", followed by an array of 9 items that aren't there
const TRUNCATED = [0xa1, 0x78, 0xdd, 0, 0, 0, 9];

const MALFORMED = {
  "message": [Protocol.ROOM_DATA, ...TRUNCATED],
  "request": [Protocol.ROOM_REQUEST, 5, ...TRUNCATED],
};

const MALFORMED_INPUT = {
  "reliable": [Protocol.ROOM_INPUT_RELIABLE, 0xff, 0xff, 0xff, 0xff],
  "unreliable": [Protocol.ROOM_INPUT_UNRELIABLE | ProtocolModifier.TIMED, 0xff, 0xff, 0xff],
};

const MoveInput = schema({ x: t.number().default(0) });

describe("Malformed messages", () => {
  let server: Server;
  let errors: ReturnType<typeof captureConsole>;
  const client = new Colyseus.Client(`ws://localhost:${TEST_PORT}`);

  before(async () => {
    server = new Server({ greet: false, gracefullyShutdown: false });
    matchMaker.setup(undefined, undefined);
    matchMaker.defineRoomType("my_room", class extends Room {
      inputs = this.defineInput(MoveInput);
      messages = {
        typed: validate(z.object({ n: z.number() }), () => "ok"),
        asyncSchema: validate(z.object({ n: z.number() }).refine(async () => true), () => "ok"),
      };
    });
    await server.listen(TEST_PORT);
  });

  after(async () => { await server.gracefullyShutdown(false); });

  beforeEach(() => { errors = captureConsole("error"); });

  afterEach(async () => {
    errors.restore();
    await Promise.all(matchMaker.disconnectAll());
  });

  for (const [name, frame] of Object.entries(MALFORMED)) {
    it(`disconnects on the first malformed ${name}`, async () => {
      const conn = await client.joinOrCreate("my_room");
      const left = new Promise<number>((resolve) => conn.onLeave((code) => resolve(code)));

      for (let i = 0; i < BURST; i++) { conn.connection.send(new Uint8Array(frame)); }

      assert.strictEqual(await left, CloseCode.WITH_ERROR);
      assert.strictEqual(errors.calls.length, 1);
    });
  }

  for (const [name, frame] of Object.entries(MALFORMED_INPUT)) {
    it(`logs the first malformed ${name} input only, and keeps the client`, async () => {
      const conn = await client.joinOrCreate("my_room");

      for (let i = 0; i < BURST; i++) { conn.connection.send(new Uint8Array(frame)); }

      assert.strictEqual(await conn.request("typed", { n: 1 }), "ok");
      assert.strictEqual(errors.calls.length, 1);
    });
  }

  it("answers a request that fails validation without logging it", async () => {
    const conn = await client.joinOrCreate("my_room");

    const results = await Promise.allSettled(
      Array.from({ length: BURST }, () => conn.request("typed", { n: "nope" })));

    for (const result of results) {
      assert.strictEqual(result.status, "rejected");
      assert.match(result.reason.message, /expected number/);
    }
    assert.strictEqual(await conn.request("typed", { n: 1 }), "ok");
    assert.strictEqual(errors.calls.length, 0);
  });

  it("logs a schema that can't validate a request", async () => {
    const conn = await client.joinOrCreate("my_room");

    await assert.rejects(conn.request("asyncSchema", { n: 1 }));
    assert.strictEqual(errors.calls.length, 1);
  });

  it("doesn't log a message over maxPayload as an error", async () => {
    const socket = new WebSocket(`ws://localhost:${TEST_PORT}`);
    await once(socket, "open");

    socket.send(Buffer.alloc(4 * 1024 + 1)); // the default is 4kb
    await once(socket, "close");

    assert.strictEqual(errors.calls.length, 0);
  });
});
