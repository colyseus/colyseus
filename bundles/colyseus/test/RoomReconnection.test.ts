import assert from "assert";
import net from "net";
import WebSocket from "ws";
import { CloseCode, ColyseusSDK, getStateCallbacks, Room as SDKRoom } from "@colyseus/sdk";
import { type Client,  type MatchMakerDriver, type Presence, matchMaker, Room, Server, Transport, LocalDriver, LocalPresence, Deferred } from "@colyseus/core";

import { WebSocketTransport } from "@colyseus/ws-transport";
import { timeout, waitUntil } from "./utils/index.ts";
import { schema, t, type SchemaType } from "@colyseus/schema";

const TEST_PORT = 8567;
const TEST_ENDPOINT = `ws://localhost:${TEST_PORT}`;

function simulateAbnormalClosure(client: Client) {
  // @ts-ignore
  setTimeout(() => client['ref']._socket.destroy(), 50);
}

// "pending" when it doesn't settle in time
const settle = <T>(promise: Promise<T>, ms: number = 500) =>
  Promise.race([promise, timeout(ms).then(() => "pending" as const)]);

describe("Room Reconnection", () => {
  let driver: MatchMakerDriver;
  let server: Server;
  let presence: Presence;
  let transport: Transport;

  const client = new ColyseusSDK(TEST_ENDPOINT);

  function setupReconnection(conn: SDKRoom) {
    conn.reconnection.minDelay = 0;
    conn.reconnection.minUptime = 0;
    conn.reconnection.backoff = (attempt: number, delay: number) => 0;
  }

  before(async () => {
    driver = new LocalDriver();
    presence = new LocalPresence()
    transport = new WebSocketTransport({ pingInterval: 100, pingMaxRetries: 3, });

    server = new Server({ greet: false, gracefullyShutdown: false, presence, driver, transport, });

    // setup matchmaker
    await matchMaker.setup(presence, driver);

    // listen for testing
    await server.listen(TEST_PORT);
  });

  beforeEach(async() => {
    await matchMaker.stats.reset();
    await driver.clear()
  });

  after(async () => {
    await server.gracefullyShutdown(false);
    await driver.clear();
  });

  describe("Auto-reconnection", () => {

    it("should allow to deny reconnection via client.leave() during onReconnect()", async () => {
      let onDropCalled = false;
      let onReconnectCalled = false;

      let onLeaveCalled = false;
      let onDisposeCalled = false;

      let onDropCode: number | undefined;
      let onLeaveCode: number | undefined;

      matchMaker.defineRoomType('auto_reconnect_leave', class _ extends Room {

        async onDrop(client: Client, code: number) {
          onDropCalled = true;
          onDropCode = code;
          await this.allowReconnection(client, 10);
        }

        async onReconnect(client: Client) {
          onReconnectCalled = true;
          client.leave();
        }

        async onLeave(client: Client, code: number) {
          onLeaveCalled = true;
          onLeaveCode = code;
        }

        onDispose() {
          onDisposeCalled = true;
        }
      });

      const conn = await client.joinOrCreate('auto_reconnect_leave');
      setupReconnection(conn);

      // trigger abnormal closure from client side (simulates network drop)
      conn.leave(false);

      // wait for the connection to be abnormally closed
      let sdkDropCode!: number;
      await new Promise((resolve) => conn.onDrop.once((code, reason) => {
        sdkDropCode = code;
        resolve(true);
      }));

      let sdkLeaveCode!: number;
      conn.onLeave((code) => sdkLeaveCode = code);

      // wait a tiny bit for server-side onDrop to be called
      await timeout(20);

      assert.strictEqual(sdkDropCode, onDropCode);
      assert.strictEqual(sdkDropCode, CloseCode.NO_STATUS_RECEIVED);

      assert.strictEqual(sdkLeaveCode, onLeaveCode);
      assert.strictEqual(sdkLeaveCode, CloseCode.FAILED_TO_RECONNECT);

      assert.strictEqual(false, conn.connection.isOpen);
      assert.strictEqual(onDropCalled, true, "server-side onDrop should be called");
      assert.strictEqual(onLeaveCalled, true, "server-side onLeave should be called");
      assert.strictEqual(onReconnectCalled, true, "server-side onReconnect should be called");

      assert.strictEqual(onDisposeCalled, true, "onDispose should be called");
    });

    it("should allow to deny reconnection throwing an error during onReconnect()", async () => {
      let onDropCalled = false;
      let onReconnectCalled = false;

      let onLeaveCalled = false;
      let onDisposeCalled = false;

      let onDropCode: number | undefined;
      let onLeaveCode: number | undefined;

      matchMaker.defineRoomType('auto_reconnect_leave', class _ extends Room {

        async onDrop(client: Client, code: number) {
          onDropCalled = true;
          onDropCode = code;
          await this.allowReconnection(client, 10);
        }

        async onReconnect(client: Client) {
          onReconnectCalled = true;
          throw new Error("reconnection denied");
        }

        async onLeave(client: Client, code: number) {
          onLeaveCalled = true;
          onLeaveCode = code;
        }

        onDispose() {
          onDisposeCalled = true;
        }
      });

      const conn = await client.joinOrCreate('auto_reconnect_leave');
      setupReconnection(conn);

      // trigger abnormal closure from client side (simulates network drop)
      conn.leave(false);

      // wait for the connection to be abnormally closed
      let sdkDropCode!: number;
      await new Promise((resolve) => conn.onDrop.once((code, reason) => {
        sdkDropCode = code;
        resolve(true);
      }));

      let sdkLeaveCode!: number;
      conn.onLeave((code) => sdkLeaveCode = code);

      // wait a tiny bit for server-side onDrop to be called
      await timeout(20);

      assert.strictEqual(sdkDropCode, onDropCode);
      assert.strictEqual(sdkDropCode, CloseCode.NO_STATUS_RECEIVED);

      assert.strictEqual(sdkLeaveCode, onLeaveCode);
      assert.strictEqual(sdkLeaveCode, CloseCode.FAILED_TO_RECONNECT);

      assert.strictEqual(false, conn.connection.isOpen);
      assert.strictEqual(onDropCalled, true, "server-side onDrop should be called");
      assert.strictEqual(onLeaveCalled, true, "server-side onLeave should be called");
      assert.strictEqual(onReconnectCalled, true, "server-side onReconnect should be called");

      assert.strictEqual(onDisposeCalled, true, "onDispose should be called");
    });

    it("should reconnect on abnormal closure", async () => {
      let onDropCalled = false;
      let onReconnectCalled = false;
      let onLeaveCalled = false;
      matchMaker.defineRoomType('auto_reconnect', class _ extends Room {
        onJoin(client: Client, options: any) {
          // simulate abnormal closure
          simulateAbnormalClosure(client);
        }
        async onDrop(client: Client, code: number) {
          onDropCalled = true;
          this.allowReconnection(client, 10);
        }
        async onReconnect(client: Client) {
          onReconnectCalled = true;
        }
        async onLeave(client: Client, code: number) {
          onLeaveCalled = true;
        }
      });

      const conn = await client.joinOrCreate('auto_reconnect', { string: "hello", number: 1 });
      setupReconnection(conn);

      // wait for the connection to be abnormally closure
      await new Promise((resolve) => conn.onDrop.once((code, reason) => resolve(true)));

      // wait a tiny bit for server-side onDrop to be called
      await timeout(1);

      assert.strictEqual(false, conn.connection.isOpen);
      assert.strictEqual(onDropCalled, true);
      assert.strictEqual(onLeaveCalled, false);
      assert.strictEqual(onReconnectCalled, false);

      // wait for the reconnection to happen
      await new Promise((resolve) => conn.onReconnect.once(() => resolve(true)));
      assert.strictEqual(true, conn.connection.isOpen);
      assert.strictEqual(onDropCalled, true);
      assert.strictEqual(onLeaveCalled, false);
      assert.strictEqual(onReconnectCalled, true);

      const room = matchMaker.getLocalRoomById(conn.roomId);
      assert.strictEqual(room.roomId, conn.roomId);

      await conn.leave();

      await timeout(50);
      assert.strictEqual(onDropCalled, true);
      assert.strictEqual(onLeaveCalled, true);
      assert.strictEqual(onReconnectCalled, true);

      assert.ok(!matchMaker.getLocalRoomById(conn.roomId));
    });

    it("should keep retrying while the server is unreachable", async () => {
      matchMaker.defineRoomType('reconnect_unreachable', class _ extends Room {
        onJoin(client: Client) { simulateAbnormalClosure(client); }
      });

      const conn = await client.joinOrCreate('reconnect_unreachable');
      setupReconnection(conn);
      conn.reconnection.maxRetries = 3;

      // retries go to a port nothing listens on
      const unreachable = net.createServer();
      await new Promise<void>((resolve) => unreachable.listen(0, resolve));
      const url = new URL(conn.connection.url!);
      url.port = String((unreachable.address() as net.AddressInfo).port);
      await new Promise((resolve) => unreachable.close(resolve));
      conn.connection.url = url.toString();

      const leaveCode = new Promise<number>((resolve) => conn.onLeave((code) => resolve(code)));

      assert.strictEqual(await settle(leaveCode, 2000), CloseCode.FAILED_TO_RECONNECT);
      assert.strictEqual(conn.reconnection.retryCount, 3);
    });

    it("should report each failed attempt once when onError closes the connection", async () => {
      matchMaker.defineRoomType('reconnect_unreachable_close_on_error', class _ extends Room {
        onJoin(client: Client) { simulateAbnormalClosure(client); }
      });

      const conn = await client.joinOrCreate('reconnect_unreachable_close_on_error');
      setupReconnection(conn);
      conn.reconnection.maxRetries = 3;

      // retries go to a port nothing listens on
      const unreachable = net.createServer();
      await new Promise<void>((resolve) => unreachable.listen(0, resolve));
      const url = new URL(conn.connection.url!);
      url.port = String((unreachable.address() as net.AddressInfo).port);
      await new Promise((resolve) => unreachable.close(resolve));
      conn.connection.url = url.toString();

      let errors = 0;
      conn.onError(() => {
        if (++errors > 10) { return; } // a runaway would otherwise never stop
        conn.leave(false);
      });

      const leaveCode = new Promise<number>((resolve) => conn.onLeave((code) => resolve(code)));

      assert.strictEqual(await settle(leaveCode, 2000), CloseCode.FAILED_TO_RECONNECT);
      assert.strictEqual(errors, 3);
    });

    it("should send enqueued messages after reconnecting", async () => {
      type MessageType = { index: number };

      const receivedMessages: Array<MessageType> = [];
      matchMaker.defineRoomType('reconnect_with_enqueued_messages', class _ extends Room {
        messages = {
          test(client: Client, message: MessageType) {
            receivedMessages.push(message);
          }
        }
        onJoin(client: Client, options: any) {
          // simulate abnormal closure
          simulateAbnormalClosure(client);
        }
        onDrop(client: Client, code: number) {
          this.allowReconnection(client, 10);
        }
        onReconnect(client: Client) { }
        onLeave(client: Client, code: number) { }
      });

      const conn = await client.joinOrCreate('reconnect_with_enqueued_messages');
      setupReconnection(conn);

      let onDropCode: number | undefined = undefined;
      let onDropReason: string | undefined = undefined;
      await new Promise((resolve) => conn.onDrop.once((code, reason) => {
        onDropCode = code;
        onDropReason = reason;
        resolve(true);
      }));
      assert.strictEqual(false, conn.connection.isOpen);

      assert.strictEqual(onDropCode, CloseCode.ABNORMAL_CLOSURE);
      assert.strictEqual(onDropReason, "");

      // send 20 messages (default maxEnqueuedMessages is 10)
      for (let i = 0; i < 20; i++) { conn.send("test", { index: i }); }

      // wait for the reconnection to happen
      await new Promise((resolve) => conn.onReconnect.once(() => resolve(true)));

      assert.strictEqual(true, conn.connection.isOpen);

      await timeout(50);

      assert.strictEqual(receivedMessages.length, 10, "should receive offline enqueued messages");
      assert.deepStrictEqual(receivedMessages.map(message => message.index), Array.from({ length: 10 }, (_, i) => 10 + i), "should receive messages in the correct order");

      assert.strictEqual(matchMaker.getLocalRoomById(conn.roomId).roomId, conn.roomId);

      await conn.leave();

      await timeout(50);
      assert.ok(!matchMaker.getLocalRoomById(conn.roomId));
    });

    it("should deliver sendBytes() payloads queued while disconnected", async () => {
      const received: number[][] = [];

      matchMaker.defineRoomType('reconnect_with_enqueued_bytes', class _ extends Room {
        onCreate() {
          this.onMessageBytes("bytes", (client, payload) => {
            received.push(Array.from(payload as Uint8Array));
          });
        }
        onJoin(client: Client, options: any) {
          // simulate abnormal closure
          simulateAbnormalClosure(client);
        }
        onDrop(client: Client, code: number) {
          this.allowReconnection(client, 10);
        }
        onReconnect(client: Client) { }
        onLeave(client: Client, code: number) { }
      });

      const conn = await client.joinOrCreate('reconnect_with_enqueued_bytes');
      setupReconnection(conn);

      await new Promise((resolve) => conn.onDrop.once(() => resolve(true)));
      assert.strictEqual(false, conn.connection.isOpen);

      // queue three payloads of the same length while the connection is down
      conn.sendBytes("bytes", new Uint8Array([1, 1, 1]));
      conn.sendBytes("bytes", new Uint8Array([2, 2, 2]));
      conn.sendBytes("bytes", new Uint8Array([3, 3, 3]));

      // wait for the reconnection to happen
      await new Promise((resolve) => conn.onReconnect.once(() => resolve(true)));
      assert.strictEqual(true, conn.connection.isOpen);

      await timeout(50);

      assert.deepStrictEqual(received, [[1, 1, 1], [2, 2, 2], [3, 3, 3]], "should receive every sendBytes() payload queued while offline, intact and in order");

      await conn.leave();
    });

    it("should receive messages sent by server during onReconnect() after client onReconnect fires", async () => {
      const events: string[] = [];

      matchMaker.defineRoomType('reconnect_server_messages', class _ extends Room {
        onJoin(client: Client) {
          simulateAbnormalClosure(client);
        }
        onDrop(client: Client) {
          this.allowReconnection(client, 10);
        }
        onReconnect(client: Client) {
          client.send("reconnect-msg", { hello: "world" });
          this.broadcast("broadcast-msg", { from: "server" });
        }
        onLeave() {}
      });

      const conn = await client.joinOrCreate('reconnect_server_messages');
      setupReconnection(conn);

      // register message handlers before reconnection
      conn.onMessage("reconnect-msg", () => {
        events.push("message:reconnect-msg");
      });
      conn.onMessage("broadcast-msg", () => {
        events.push("message:broadcast-msg");
      });

      // wait for disconnect
      await new Promise((resolve) => conn.onDrop.once(() => resolve(true)));

      // wait for the reconnection to happen
      await new Promise((resolve) => conn.onReconnect.once(() => {
        events.push("onReconnect");
        resolve(true);
      }));

      await timeout(100);

      // messages should arrive after onReconnect
      assert.ok(events.includes("onReconnect"), "onReconnect should have fired");
      assert.ok(events.includes("message:reconnect-msg"), "should receive reconnect-msg");
      assert.ok(events.includes("message:broadcast-msg"), "should receive broadcast-msg");

      await conn.leave();
      await timeout(50);
    });

    it("messages sent during onReconnect() should arrive after client onReconnect event", async () => {
      const events: string[] = [];

      matchMaker.defineRoomType('reconnect_message_order', class _ extends Room {
        onJoin(client: Client) {
          simulateAbnormalClosure(client);
        }
        onDrop(client: Client) {
          this.allowReconnection(client, 10);
        }
        onReconnect(client: Client) {
          // Messages sent here must be enqueued until after JOIN_ROOM
          // handshake completes. Without enqueuing during RECONNECTING,
          // these are sent via raw() immediately — arriving at the client
          // BEFORE the JOIN_ROOM message, and thus BEFORE the client's
          // onReconnect event fires.
          client.send("post-reconnect", { value: 1 });
        }
        onLeave() {}
      });

      const conn = await client.joinOrCreate('reconnect_message_order');
      setupReconnection(conn);

      conn.onMessage("post-reconnect", () => {
        events.push("message");
      });

      // wait for disconnect
      await new Promise((resolve) => conn.onDrop.once(() => resolve(true)));

      // wait for reconnection — track ordering
      await new Promise((resolve) => conn.onReconnect.once(() => {
        events.push("onReconnect");
        resolve(true);
      }));

      await timeout(100);

      // onReconnect must fire before the message arrives.
      // Without the enqueue fix, the message is sent via raw() before
      // JOIN_ROOM, so it arrives at the client first.
      assert.strictEqual(events[0], "onReconnect", "onReconnect should fire before messages arrive");
      assert.ok(events.includes("message"), "message should be received");

      await conn.leave();
      await timeout(50);
    });

    it("state sync: should keep callbacks and not trigger them twice for existing items", async () => {
      const Item = schema({
        name: t.string(),
      });

      const Player = schema({
        items: t.array(Item),
        connected: t.boolean(),
      });

      const State = schema({
        players: t.map(Player),
      });
      type State = SchemaType<typeof State>;

      matchMaker.defineRoomType('state_sync_existing_items', class _ extends Room {
        state = new State();
        onCreate() {
          for (let i = 0; i < 10; i++) {
            this.state.players.set(`player${i}`, new Player().assign({ items: [new Item().assign({ name: `item${i}` })] }));
          }
        }
        async onJoin(client: Client, options: any) {
          this.state.players.set(client.sessionId, new Player().assign({ items: [new Item().assign({ name: `item${client.sessionId}` })] }));
        }
        onDrop(client: Client, code: number) {
          this.allowReconnection(client, 10);
          this.state.players.get(client.sessionId)!.connected = false;
        }
        onReconnect(client: Client) {
          this.state.players.get(client.sessionId)!.connected = true;
          this.state.players.get(client.sessionId)!.items.push(new Item().assign({ name: `item${client.sessionId}` }));
        }
        onLeave(client: Client, code: CloseCode) {
          this.state.players.delete(client.sessionId);
        }
      });

      const conn = await client.joinOrCreate<State>('state_sync_existing_items');
      setupReconnection(conn);

      const $ = getStateCallbacks(conn);
      let onPlayerAddCount = 0;
      let onItemAddCount = 0;
      $(conn.state).players.onAdd((player, key) => {
        onPlayerAddCount++;
        $(player.items).onAdd((item, key) => { onItemAddCount++; });
      });

      await new Promise((resolve) => conn.onStateChange.once((state) => resolve(true)));

      assert.strictEqual(onPlayerAddCount, 11);
      assert.strictEqual(onItemAddCount, 11);

      conn.leave(false);
      await new Promise((resolve) => conn.onDrop.once((code, reason) => resolve(true)));
      assert.strictEqual(false, conn.connection.isOpen);

      await new Promise((resolve) => conn.onReconnect.once(() => resolve(true)));
      assert.strictEqual(true, conn.connection.isOpen);

      await new Promise((resolve) => conn.onStateChange.once((state) => resolve(true)));
      assert.strictEqual(onPlayerAddCount, 11);
      assert.strictEqual(onItemAddCount, 12);
    });

    it("reconnection should replace previous stale client if it's still connected", async () => {
      let onDropCalled = false;
      let onReconnectCalled = false;
      let onLeaveCalled = false;

      matchMaker.defineRoomType('reconnect_while_connected', class _ extends Room {
        onJoin(client: Client, options: any) { }
        async onDrop(client: Client, code: number) {
          onDropCalled = true;
          this.allowReconnection(client, 10);
        }
        async onReconnect(client: Client) {
          onReconnectCalled = true;
        }
        async onLeave(client: Client, code: number) {
          onLeaveCalled = true;
        }
      });

      const conn = await client.joinOrCreate('reconnect_while_connected');
      setupReconnection(conn);

      // Store the reconnection token while still connected
      const reconnectionToken = conn.reconnectionToken;
      const originalSessionId = conn.sessionId;
      assert.ok(reconnectionToken, "reconnectionToken should be available");
      assert.strictEqual(true, conn.connection.isOpen, "connection should be open");

      // Try to reconnect while the original connection is still open
      // This should close the stale connection and allow the new connection
      const newConn = await client.reconnect(reconnectionToken);

      // Give time for the stale connection to close and callbacks to fire
      await timeout(50);

      // Reconnection should succeed
      assert.ok(newConn, "reconnection should succeed");
      assert.strictEqual(true, newConn.connection.isOpen, "new connection should be open");
      assert.strictEqual(originalSessionId, newConn.sessionId, "sessionId should be preserved");

      // Original connection should be closed
      assert.strictEqual(false, conn.connection.isOpen, "original connection should be closed");

      // Server-side callbacks should have been triggered
      assert.strictEqual(onDropCalled, true, "onDrop should be called when stale connection is closed");
      assert.strictEqual(onReconnectCalled, true, "onReconnect should be called");

      // onLeave should NOT be called yet (client reconnected)
      assert.strictEqual(onLeaveCalled, false, "onLeave should not be called after reconnection");

      // Clean up
      await newConn.leave();
      await timeout(50);

      assert.strictEqual(onLeaveCalled, true, "onLeave should be called after explicit leave");
      assert.ok(!matchMaker.getLocalRoomById(newConn.roomId));
    });

    it("automatic reconnection should wait for stale connection to be dropped", async () => {
      let onDropCalled = false;
      let onReconnectCalled = false;
      let onLeaveCalled = false;

      matchMaker.defineRoomType('auto_reconnect_wait_stale', class _ extends Room {
        onJoin(client: Client, options: any) { }
        async onDrop(client: Client, code: number) {
          onDropCalled = true;
          this.allowReconnection(client, 10);
        }
        async onReconnect(client: Client) {
          onReconnectCalled = true;
        }
        async onLeave(client: Client, code: number) {
          onLeaveCalled = true;
        }
      });

      const conn = await client.joinOrCreate('auto_reconnect_wait_stale');
      setupReconnection(conn);

      const originalSessionId = conn.sessionId;
      const reconnectionToken = conn.reconnectionToken;
      assert.ok(reconnectionToken, "reconnectionToken should be available");
      assert.strictEqual(true, conn.connection.isOpen, "connection should be open");

      // Simulate automatic reconnection arriving while old connection is still active.
      // This happens during network switches when the new network establishes
      // connectivity before the server detects the old connection was lost.
      //
      // The server-side code at Room.ts:1132-1147 handles this by:
      // 1. Creating a deferred promise when reconnection arrives for a still-connected client
      // 2. Waiting for the stale connection to trigger onDrop and allowReconnection
      // 3. Resolving the deferred once allowReconnection is called
      // 4. Completing the reconnection process

      // Use reconnect() while old connection is open (simulates network switch scenario)
      const newConn = await client.reconnect(reconnectionToken);

      // Give time for server-side callbacks to fire
      await timeout(50);

      // Reconnection should succeed with preserved session
      assert.ok(newConn, "reconnection should succeed");
      assert.strictEqual(true, newConn.connection.isOpen, "new connection should be open");
      assert.strictEqual(originalSessionId, newConn.sessionId, "sessionId should be preserved");

      // Original connection should be closed
      assert.strictEqual(false, conn.connection.isOpen, "original connection should be closed");

      // Server-side callbacks should have been triggered
      assert.strictEqual(onDropCalled, true, "onDrop should be called when stale connection is closed");
      assert.strictEqual(onReconnectCalled, true, "onReconnect should be called");
      assert.strictEqual(onLeaveCalled, false, "onLeave should not be called after reconnection");

      // Clean up
      await newConn.leave();
      await timeout(50);

      assert.strictEqual(onLeaveCalled, true, "onLeave should be called after explicit leave");
      assert.ok(!matchMaker.getLocalRoomById(newConn.roomId));
    });

    //
    // As reported: a page refresh behind a proxy that discards in-flight data on
    // disconnect (swallowing the client's WS close frame — observed on Render.com)
    // leaves the server believing the old connection is still alive when the
    // reconnect request arrives. checkReconnectionToken() then force-closes the
    // stale client and defers client.leave(WITH_ERROR) until _onLeave resolves —
    // but with an awaited allowReconnection(), _onLeave resolves only *after* the
    // successful reconnection transplanted the new socket into client.ref, so the
    // deferred leave() closed the freshly reconnected socket.
    //
    // No proxy needed to reproduce: calling reconnect() while the old connection
    // is still open creates the same server-side state.
    // https://github.com/colyseus/colyseus/issues/950
    //
    it("awaited allowReconnection() should survive the stale connection's deferred leave()", async () => {
      const events: string[] = [];

      matchMaker.defineRoomType('reconnect_awaited_allow_reconnection', class _ extends Room {
        async onDrop(client: Client, code: number) {
          events.push(`onDrop ${code}`);
          try {
            await this.allowReconnection(client, 10);
            events.push('reconnected');
          } catch (e) {
            events.push('reconnection expired');
          }
        }
        async onReconnect(client: Client) {
          events.push('onReconnect');
        }
        async onLeave(client: Client, code: number) {
          events.push(`onLeave ${code}`);
        }
      });

      const conn = await client.joinOrCreate('reconnect_awaited_allow_reconnection');
      const reconnectionToken = conn.reconnectionToken;
      const originalSessionId = conn.sessionId;

      // do NOT close `conn`: the server must still believe the old connection is
      // alive when the reconnect request arrives
      const newConn = await client.reconnect(reconnectionToken);

      let newConnLeaveCode: number | undefined;
      newConn.onLeave((code) => newConnLeaveCode = code);

      // give the deferred leave() time to (wrongly) fire
      await timeout(100);

      assert.strictEqual(originalSessionId, newConn.sessionId, "sessionId should be preserved");
      assert.deepStrictEqual(events, [`onDrop ${CloseCode.WITH_ERROR}`, 'onReconnect', 'reconnected'],
        `unexpected server event sequence: ${JSON.stringify(events)}`);
      assert.strictEqual(newConnLeaveCode, undefined, "reconnected client should not have been closed");
      assert.strictEqual(true, newConn.connection.isOpen, "reconnected connection should remain open");

      await newConn.leave();
      await timeout(50);
    });

    describe("offline / online", () => {
      it("should reconnect when going online", async () => {

        let onDropCalled = false;
        let onReconnectCalled = false;
        let onLeaveCalled = false;

        matchMaker.defineRoomType('offline_online_reconnect', class _ extends Room {
          onJoin(client: Client, options: any) { }
        });
      });
    })

    describe("onLeave should be backwards-compatible", () => {
      it("should allow to reconnect with onLeave + allowReconnection", async () => {
        let onLeaveCalled = false;
        let onReconnectSuccess = false;
        let onDropCalled = false;

        matchMaker.defineRoomType('backwards_compatible_onleave', class _ extends Room {
          onJoin(client: Client, options: any) {
            // simulate abnormal closure
            simulateAbnormalClosure(client);
          }
          async onLeave(client: Client, code: CloseCode) {
            onLeaveCalled = true;
            console.log("onLeave", { code });
            try {
              if (code === CloseCode.CONSENTED) { throw new Error("consented"); }
              onDropCalled = true;
              await this.allowReconnection(client, 10);
              onReconnectSuccess = true;
            } catch (e: any) {
              // Reconnection failed or timed out. This is expected.
            }
          }
        });

        const conn = await client.joinOrCreate('backwards_compatible_onleave');
        setupReconnection(conn);

        // Wait for client-side drop event
        await new Promise((resolve) => conn.onDrop.once((code, reason) => resolve(true)));

        // Connection should be closed immediately after onDrop
        assert.strictEqual(false, conn.connection.isOpen);

        // Wait for reconnection to complete
        await new Promise((resolve) => conn.onReconnect.once(() => resolve(true)));

        // After reconnection, verify all callbacks were triggered properly
        assert.strictEqual(true, conn.connection.isOpen);
        assert.strictEqual(onDropCalled, true);
        assert.strictEqual(onLeaveCalled, true);
        assert.strictEqual(onReconnectSuccess, true);
      });

      it("should NOT allow to reconnect with onLeave + allowReconnection if reconnection got cancelled", async () => {
        let onLeaveCalled = false;
        let onReconnectCancelled = false;
        let onDropCalled = false;

        matchMaker.defineRoomType('backwards_compatible_onleave_reconnection_cancelled', class _ extends Room {
          async onLeave(client: Client, code: CloseCode) {
            onLeaveCalled = true;
            try {
              if (code === CloseCode.CONSENTED) { throw new Error("consented"); }
              onDropCalled = true;

              const reconnection = this.allowReconnection(client, "manual");
              setTimeout(() => {
                reconnection.reject(new Error("reconnection rejected"));
              }, 1);

              await reconnection;

            } catch (e: any) {
              onReconnectCancelled = true;
            }
          }
        });

        const conn = await client.joinOrCreate('backwards_compatible_onleave_reconnection_cancelled');
        conn.reconnection.minUptime = 0;
        conn.leave(false);

        await new Promise((resolve) => conn.onDrop.once((code, reason) => resolve(true)));
        await timeout(1);
        assert.strictEqual(false, conn.connection.isOpen);
        assert.strictEqual(onDropCalled, true);
        assert.strictEqual(onLeaveCalled, true);

        await timeout(10);
        assert.strictEqual(onReconnectCancelled, true);
      });
    });

    describe("Leave close codes", () => {
      it(".leave(false) without reconnection should result in CloseCode.FAILED_TO_RECONNECT", async () => {
        matchMaker.defineRoomType('leave_without_reconnect', class _ extends Room {
          onJoin(client: Client, options: any) { }
        });

        const conn = await client.joinOrCreate('leave_without_reconnect');
        conn.reconnection.minUptime = 0;

        let closeCode!: number;
        conn.onLeave((code) => closeCode = code);

        await conn.leave(false);
        await timeout(100);

        assert.strictEqual(CloseCode.FAILED_TO_RECONNECT, closeCode);
      });

      it(".leave(false) without minUptime should result in CloseCode.ABNORMAL_CLOSURE", async () => {
        matchMaker.defineRoomType('leave_without_minuptime', class _ extends Room {
          onJoin(client: Client, options: any) { }
        });

        const conn = await client.joinOrCreate('leave_without_minuptime');

        let closeCode!: number;
        conn.onLeave((code) => closeCode = code);

        await conn.leave(false);
        assert.strictEqual(CloseCode.ABNORMAL_CLOSURE, closeCode);
      });

      it(".leave() should result in CloseCode.CONSENTED", async () => {
        matchMaker.defineRoomType('leave_consented', class _ extends Room {
          onJoin(client: Client, options: any) { }
        });

        const conn = await client.joinOrCreate('leave_consented');

        let closeCode!: number;
        conn.onLeave((code) => closeCode = code);

        await conn.leave();
        assert.strictEqual(CloseCode.CONSENTED, closeCode);
      });

      // https://github.com/colyseus/issues/issues/11
      it(".leave() should not wait for an awaited allowReconnection() in onLeave", async () => {
        matchMaker.defineRoomType('leave_held_seat', class _ extends Room {
          async onLeave(client: Client, code: number) {
            if (code === CloseCode.CONSENTED) { await this.allowReconnection(client, 1); }
          }
        });

        const conn = await client.joinOrCreate('leave_held_seat');
        const reconnectionToken = conn.reconnectionToken;

        assert.strictEqual(await settle(conn.leave()), CloseCode.CONSENTED);

        // the seat is still held for an explicit reconnect
        const newConn = await client.reconnect(reconnectionToken);
        assert.strictEqual(newConn.sessionId, conn.sessionId);

        await newConn.leave();
      });

      it(".leave() should still wait for the rest of an async onLeave", async () => {
        const saved = new Deferred();
        matchMaker.defineRoomType('leave_async_work', class _ extends Room {
          async onLeave() { await saved; }
        });

        const conn = await client.joinOrCreate('leave_async_work');
        const leaving = conn.leave();

        assert.strictEqual(await settle(leaving, 50), "pending");
        saved.resolve();
        assert.strictEqual(await settle(leaving), CloseCode.CONSENTED);
      });
    });

    describe(".leave() after the connection dropped", () => {
      // runs fn right after each reconnection attempt creates its socket (still CONNECTING)
      function onReconnectAttempt(conn: SDKRoom, fn: () => void) {
        const reconnect = conn.connection.reconnect.bind(conn.connection);
        conn.connection.reconnect = (params) => {
          reconnect(params);
          fn();
        };
      }

      // the room would let the client back in, so a retry that slips through succeeds
      function defineReconnectableRoom(name: string) {
        matchMaker.defineRoomType(name, class _ extends Room {
          onJoin(client: Client) { simulateAbnormalClosure(client); }
          async onDrop(client: Client) { await this.allowReconnection(client, 1); }
        });
      }

      it("should cancel the pending retry", async () => {
        defineReconnectableRoom('leave_while_waiting_to_retry');

        const conn = await client.joinOrCreate('leave_while_waiting_to_retry');
        setupReconnection(conn);
        conn.reconnection.backoff = () => 20;

        let attempts = 0;
        onReconnectAttempt(conn, () => attempts++);

        await new Promise((resolve) => conn.onDrop.once(() => resolve(true)));
        assert.strictEqual(true, conn.reconnection.isReconnecting);

        assert.strictEqual(await settle(conn.leave()), CloseCode.CONSENTED);
        assert.strictEqual(false, conn.reconnection.isReconnecting);

        await timeout(50); // past the retry delay
        assert.strictEqual(attempts, 0);
        assert.strictEqual(false, conn.connection.isOpen);
      });

      it("should abort a reconnection attempt that is still connecting", async () => {
        defineReconnectableRoom('leave_while_attempt_connecting');

        const conn = await client.joinOrCreate('leave_while_attempt_connecting');
        setupReconnection(conn);

        let attempt!: WebSocket;
        const leaving = new Promise<number>((resolve) => onReconnectAttempt(conn, () => {
          attempt = (conn.connection.transport as any).ws;
          resolve(conn.leave());
        }));

        assert.strictEqual(await settle(leaving), CloseCode.CONSENTED);

        assert.ok(attempt.readyState >= WebSocket.CLOSING); // closed while connecting: it can't open any more
        assert.strictEqual(false, conn.connection.isOpen);
      });

      it("should abort the reconnection attempt even if an onLeave listener throws", async () => {
        defineReconnectableRoom('leave_with_throwing_listener');

        const conn = await client.joinOrCreate('leave_with_throwing_listener');
        setupReconnection(conn);

        conn.onLeave(() => { throw new Error("onLeave listener failed"); });

        let attempt!: WebSocket;
        const leaving = new Promise<unknown>((resolve) => onReconnectAttempt(conn, () => {
          attempt = (conn.connection.transport as any).ws;
          conn.leave().then(resolve, resolve); // rejects with the listener's error
        }));

        assert.strictEqual((await settle(leaving) as Error).message, "onLeave listener failed");
        assert.ok(attempt.readyState >= WebSocket.CLOSING);
      });

      it("should ignore a reconnection JOIN_ROOM that lands after it left", async () => {
        matchMaker.defineRoomType('join_after_leave', class _ extends Room {});

        // keep the JOIN_ROOM frame, to replay it as a late reconnection
        let joinFrame!: ArrayBuffer;
        const sdk = new ColyseusSDK(TEST_ENDPOINT);
        const createRoom = sdk['createRoom'].bind(sdk);
        sdk['createRoom'] = ((name: string, rootSchema?: any) => {
          const room = createRoom(name, rootSchema);
          const onMessage = room['onMessageCallback'].bind(room);
          room['onMessageCallback'] = (event: MessageEvent) => { joinFrame ??= event.data; onMessage(event); };
          return room;
        }) as typeof createRoom;

        const conn = await sdk.joinOrCreate('join_after_leave');
        assert.strictEqual(await settle(conn.leave()), CloseCode.CONSENTED);

        let sent = 0;
        conn.connection.send = () => { sent++; };
        conn['onMessageCallback']({ data: joinFrame } as MessageEvent);

        assert.strictEqual(sent, 0); // no JOIN_ROOM acknowledgement
      });

      it("should not reconnect when called from an onDrop listener", async () => {
        defineReconnectableRoom('leave_from_ondrop');

        const conn = await client.joinOrCreate('leave_from_ondrop');
        setupReconnection(conn);

        const leaving = new Promise<number>((resolve) => conn.onDrop(() => resolve(conn.leave())));

        assert.strictEqual(await settle(leaving), CloseCode.CONSENTED);
        assert.strictEqual(conn.reconnection.retryCount, 0);
        assert.strictEqual(false, conn.connection.isOpen);
      });

      it("should not reconnect if the socket dies before the server closes it", async () => {
        matchMaker.defineRoomType('leave_then_drop', class _ extends Room {
          async onDrop(client: Client) { await this.allowReconnection(client, 1); }
        });

        const conn = await client.joinOrCreate('leave_then_drop');
        setupReconnection(conn);

        conn.connection.send = () => {}; // LEAVE_ROOM is lost
        const leaving = conn.leave();
        simulateAbnormalClosure(matchMaker.getLocalRoomById(conn.roomId).clients[0]);

        assert.strictEqual(await settle(leaving), CloseCode.CONSENTED);
        assert.strictEqual(conn.reconnection.retryCount, 0);
        assert.strictEqual(false, conn.connection.isOpen);
      });

      it("should resolve with the original close code if the room already left", async () => {
        matchMaker.defineRoomType('leave_after_kick', class _ extends Room {
          onJoin(client: Client) { setTimeout(() => client.leave(4321), 10); }
        });

        const conn = await client.joinOrCreate('leave_after_kick');
        const kickCode = await new Promise<number>((resolve) => conn.onLeave((code) => resolve(code)));
        assert.strictEqual(kickCode, 4321);

        assert.strictEqual(await settle(conn.leave()), 4321);
      });
    });

    describe(".leave() while joining, while closing, or through a Proxy", () => {
      it("should work through a Proxy", async () => {
        matchMaker.defineRoomType('leave_through_proxy', class _ extends Room {});

        const conn = await client.joinOrCreate('leave_through_proxy');

        // what Vue's reactive() or valtio hand back
        const proxied = new Proxy(conn, {});
        assert.strictEqual(await settle(proxied.leave()), CloseCode.CONSENTED);
      });

      it("should keep the server's close code if the server is already closing", async () => {
        matchMaker.defineRoomType('leave_while_server_closes', class _ extends Room {});

        const conn = await client.joinOrCreate('leave_while_server_closes');
        const serverClient = matchMaker.getLocalRoomById(conn.roomId).clients[0];

        // hold the TCP close back: the socket stays CLOSING until released
        const socket = (serverClient as any).ref._socket;
        const end = socket.end.bind(socket);
        let release: (() => void) | undefined;
        socket.end = (...args: any[]) => { release = () => end(...args); return socket; };

        serverClient.leave(4321);
        await waitUntil(() => !conn.connection.isOpen && release !== undefined);

        const leaving = conn.leave();
        release!();

        assert.strictEqual(await settle(leaving), 4321);
      });

      it("should leave as soon as the join completes", async () => {
        const serverLeave = new Deferred<number>();
        matchMaker.defineRoomType('leave_before_join', class _ extends Room {
          onLeave(client: Client, code: number) { serverLeave.resolve(code); }
        });

        // a room reference from before the join, as a createRoom() override has
        let leaving!: Promise<number>;
        const sdk = new ColyseusSDK(TEST_ENDPOINT);
        const createRoom = sdk['createRoom'].bind(sdk);
        sdk['createRoom'] = ((name: string, rootSchema?: any) => {
          const room = createRoom(name, rootSchema);
          const connect = room.connect.bind(room);
          room.connect = (endpoint: string, options?: any, headers?: any) => {
            connect(endpoint, options, headers);
            leaving = room.leave(); // socket is CONNECTING
          };
          return room;
        }) as typeof createRoom;

        const conn = await sdk.joinOrCreate('leave_before_join');
        assert.strictEqual(await settle(leaving), CloseCode.CONSENTED);
        assert.strictEqual(false, conn.connection.isOpen);

        assert.strictEqual(await settle(serverLeave.promise), CloseCode.CONSENTED);
      });
    });

    describe("a listener that throws", () => {
      // a listener's error leaves the socket's event as uncaught; collect it instead of failing the test
      function catchListenerErrors(conn: SDKRoom) {
        const errors: Error[] = [];
        const events = conn.connection.events;
        for (const name of ["onmessage", "onclose"] as const) {
          const handler = events[name]!;
          events[name] = (event: any) => {
            try { handler(event); } catch (e) { errors.push(e as Error); }
          };
        }
        return errors;
      }

      it("onDrop: the room still reconnects", async () => {
        matchMaker.defineRoomType('throwing_ondrop', class _ extends Room {
          onJoin(client: Client) { simulateAbnormalClosure(client); }
          async onDrop(client: Client) { await this.allowReconnection(client, 1); }
        });

        const conn = await client.joinOrCreate('throwing_ondrop');
        setupReconnection(conn);
        const errors = catchListenerErrors(conn);

        conn.onDrop(() => { throw new Error("onDrop listener failed"); });
        const reconnected = new Promise<boolean>((resolve) => conn.onReconnect(() => resolve(true)));

        assert.strictEqual(await settle(reconnected), true);
        assert.deepEqual(errors.map((e) => e.message), ["onDrop listener failed"]);

        await conn.leave();
      });

      it("onReconnect: the rejoin is still acknowledged and the queue sent", async () => {
        const received = new Deferred<number>();
        matchMaker.defineRoomType('throwing_onreconnect', class _ extends Room {
          messages = { test(client: Client, index: number) { received.resolve(index); } };
          onJoin(client: Client) { simulateAbnormalClosure(client); }
          async onDrop(client: Client) { await this.allowReconnection(client, 1); }
        });

        const conn = await client.joinOrCreate('throwing_onreconnect');
        setupReconnection(conn);
        const errors = catchListenerErrors(conn);

        conn.onReconnect(() => { throw new Error("onReconnect listener failed"); });
        await new Promise((resolve) => conn.onDrop.once(() => resolve(true)));
        conn.send("test", 1); // queued while reconnecting

        assert.strictEqual(await settle(received.promise), 1);
        assert.deepEqual(errors.map((e) => e.message), ["onReconnect listener failed"]);

        await conn.leave();
      });

      it("onError: a leave() from before a failed join still settles", async () => {
        matchMaker.defineRoomType('throwing_onerror', class _ extends Room {
          async onJoin() { throw new Error("join rejected"); }
        });

        // a room reference from before the join, as a createRoom() override has
        let leaving!: Promise<number>;
        let errors!: Error[];
        const sdk = new ColyseusSDK(TEST_ENDPOINT);
        const createRoom = sdk['createRoom'].bind(sdk);
        sdk['createRoom'] = ((name: string, rootSchema?: any) => {
          const room = createRoom(name, rootSchema);
          const connect = room.connect.bind(room);
          room.connect = (endpoint: string, options?: any, headers?: any) => {
            connect(endpoint, options, headers);
            errors = catchListenerErrors(room);
            room.onError(() => { throw new Error("onError listener failed"); });
            leaving = room.leave(); // socket is CONNECTING
          };
          return room;
        }) as typeof createRoom;

        await sdk.joinOrCreate('throwing_onerror').catch(() => {});

        assert.strictEqual(await settle(leaving), CloseCode.CONSENTED);
        assert.ok(errors.some((e) => e.message === "onError listener failed"));
      });

      it("onLeave: leave() still settles when the server closes", async () => {
        matchMaker.defineRoomType('throwing_onleave', class _ extends Room {});

        const conn = await client.joinOrCreate('throwing_onleave');
        const errors = catchListenerErrors(conn);

        conn.onLeave(() => { throw new Error("onLeave listener failed"); });

        assert.strictEqual(await settle(conn.leave()), CloseCode.CONSENTED);
        assert.deepEqual(errors.map((e) => e.message), ["onLeave listener failed"]);
      });
    });

  });

  describe("Invalid reconnection token", () => {
    // A raw connection carrying a valid sessionId but a bad token — anyone who
    // knows the sessionId can make one. It must leave the reserved seat, its
    // grace timer and the auto-dispose timer exactly as it found them.
    // (https://github.com/colyseus/colyseus/issues/962)
    function attemptWithBadToken(conn: SDKRoom) {
      const ws = new WebSocket(`${TEST_ENDPOINT}/${matchMaker.processId}/${conn.roomId}?sessionId=${conn.sessionId}&reconnectionToken=bad_token`);
      return new Promise<void>((resolve) => {
        const done = () => { ws.terminate(); resolve(); };
        ws.once('close', done);
        ws.once('error', done);
      });
    }

    it("should be rejected by hasReservedSeat(), before the seat is consumed", async () => {
      const room = new Deferred<Room>();
      matchMaker.defineRoomType('bad_token_gate', class _ extends Room {
        onCreate() { room.resolve(this); }
        async onDrop(client: Client) {
          try { await this.allowReconnection(client, 5); } catch (e) { }
        }
      });

      const conn = await client.joinOrCreate('bad_token_gate');
      conn.reconnection.enabled = false; // the reconnection attempt is driven manually here
      const [roomId, token] = conn.reconnectionToken.split(":");

      conn.leave(false);
      await timeout(100);

      const seat = (await room) as any;
      assert.strictEqual(seat.hasReservedSeat(conn.sessionId, "bad_token"), false);
      assert.strictEqual(seat.hasReservedSeat(conn.sessionId), false);
      assert.strictEqual(seat.hasReservedSeat(conn.sessionId, token), true);

      await (await client.reconnect(conn.reconnectionToken)).leave();
    });

    it("should not prevent the room from disposing", async () => {
      const disposed = new Deferred();
      let reconnectionRejected = false;

      matchMaker.defineRoomType('bad_token_dispose', class _ extends Room {
        async onDrop(client: Client) {
          try {
            await this.allowReconnection(client, 0.2);
          } catch (e) {
            reconnectionRejected = true;
          }
        }
        onDispose() { disposed.resolve(true); }
      });

      const conn = await client.joinOrCreate('bad_token_dispose');
      conn.reconnection.enabled = false;

      conn.leave(false);
      await timeout(100);

      await attemptWithBadToken(conn);

      await disposed; // grace timer expires, then auto-dispose
      assert.strictEqual(reconnectionRejected, true, "allowReconnection() should have been rejected");
      assert.ok(!matchMaker.getLocalRoomById(conn.roomId));
    });

    it("should not consume the seat of the legitimate client", async () => {
      let onReconnectCalled = false;

      matchMaker.defineRoomType('bad_token_seat', class _ extends Room {
        async onDrop(client: Client) {
          try { await this.allowReconnection(client, 5); } catch (e) { }
        }
        onReconnect(client: Client) { onReconnectCalled = true; }
      });

      const conn = await client.joinOrCreate('bad_token_seat');
      conn.reconnection.enabled = false;

      conn.leave(false);
      await timeout(100);

      await attemptWithBadToken(conn);

      const reconnected = await client.reconnect(conn.reconnectionToken);
      assert.strictEqual(reconnected.sessionId, conn.sessionId);
      assert.strictEqual(onReconnectCalled, true, "onReconnect should have been called");

      await reconnected.leave();
    });
  });

});
