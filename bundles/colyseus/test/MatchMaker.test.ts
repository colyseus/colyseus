import assert, { match } from "assert";
import { generateId, matchMaker, Room, subscribeLobby, type MatchMakerDriver, type IRoomCache, initializeRoomCache } from "@colyseus/core";
import { DummyRoom, Room2Clients, createDummyClient, timeout, waitUntil, ReconnectRoom, Room3Clients, DRIVERS, ReconnectTokenRoom } from "./utils/index.ts";

const DEFAULT_SEAT_RESERVATION_TIME = Number(process.env.COLYSEUS_SEAT_RESERVATION_TIME);

describe("MatchMaker", () => {
  for (let i = 0; i < DRIVERS.length; i++) {
    describe(`Driver: ${DRIVERS[i].name}`, () => {
      let driver: MatchMakerDriver;

      /**
       * register room types
       */
      before(async () => {
        driver = new DRIVERS[i]();
        matchMaker.setup(undefined, driver);

        // boot the driver if implemented
        if (driver.boot) { await driver.boot(); }

        matchMaker.defineRoomType("empty", DummyRoom);
        matchMaker.defineRoomType("dummy", DummyRoom);
        matchMaker.defineRoomType("room2", Room2Clients);
        matchMaker.defineRoomType("room3", Room3Clients);
        matchMaker.defineRoomType("reconnect", ReconnectRoom);
        matchMaker.defineRoomType("reconnect_token", ReconnectTokenRoom);

        // a room name that is also an Object.prototype key (see "room names
        // colliding with Object.prototype keys" below)
        matchMaker.defineRoomType("isPrototypeOf", DummyRoom);

        matchMaker
          .defineRoomType("room2_filtered", Room2Clients)
          .filterBy(['mode'])

        matchMaker
          .defineRoomType("room3_sorted_desc", Room3Clients)
          .filterBy(['clients'])
          .sortBy({ clients: -1 });

        matchMaker
          .defineRoomType("room3_sorted_asc", Room3Clients)
          .filterBy(['clients'])
          .sortBy({ clients: 1 });

        /**
         * give some time for `cleanupStaleRooms()` to run
         */
        await timeout(50);
      });

      // make sure driver is cleared out and shutdown.
      after(async() => {
        await driver.clear();
        await driver.shutdown();
      });

      /**
       * `setup` matchmaker to re-set graceful shutdown status
       */
      beforeEach(async () => {
        await driver.clear();
        await matchMaker.setup(undefined, driver);
        await matchMaker.accept();
      });

      /**
       * ensure no rooms are avaialble in-between tests
       */
      afterEach(async () => await matchMaker.gracefullyShutdown());

      describe("exposed methods", () => {
        it("joinOrCreate() should create a new room", async () => {
          const reservedSeat = await matchMaker.joinOrCreate("dummy");
          const room = matchMaker.getLocalRoomById(reservedSeat.roomId)
          assert.ok(room.hasReservedSeat(reservedSeat.sessionId));
          assert.ok(room instanceof Room);
          assert.ok(room instanceof DummyRoom);
        });

        it("joinOrCreate() should not find private rooms", async () => {
          const reservedSeat = await matchMaker.joinOrCreate("dummy");

          const room = matchMaker.getLocalRoomById(reservedSeat.roomId)
          await room.setPrivate();

          const reservedSeat2 = await matchMaker.joinOrCreate("dummy");
          assert.notStrictEqual(reservedSeat2.roomId, reservedSeat.roomId, "should not join a private room");
        });

        it("joinOrCreate() should not find locked rooms", async () => {
          const reservedSeat = await matchMaker.joinOrCreate("dummy");

          const room = matchMaker.getLocalRoomById(reservedSeat.roomId)
          await room.lock();

          const reservedSeat2 = await matchMaker.joinOrCreate("dummy");
          assert.notStrictEqual(reservedSeat2.roomId, reservedSeat.roomId, "should not join a locked room");
        });

        it("join() should fail if room doesn't exist", async () => {
          await assert.rejects(async () => await matchMaker.join("empty"), /no rooms found/i);
        });

        it("join() should succeed if room exists", async () => {
          const reservedSeat1 = await matchMaker.joinOrCreate("dummy");

          const reservedSeat2 = await matchMaker.join("dummy");
          const room = matchMaker.getLocalRoomById(reservedSeat2.roomId);

          assert.strictEqual(reservedSeat1.roomId, reservedSeat2.roomId);
          assert.ok(room.hasReservedSeat(reservedSeat2.sessionId));
        });

        it("create() should create a new room", async () => {
          const reservedSeat1 = await matchMaker.joinOrCreate("dummy");
          const reservedSeat2 = await matchMaker.create("dummy");
          const room = matchMaker.getLocalRoomById(reservedSeat2.roomId);

          assert.notStrictEqual(reservedSeat1.roomId, reservedSeat2.roomId);
          assert.ok(reservedSeat2.roomId);
          assert.ok(room.hasReservedSeat(reservedSeat2.sessionId));
        });

        it("joinById() should allow to join a room by id", async () => {
          const reservedSeat1 = await matchMaker.create("room2");
          const reservedSeat2 = await matchMaker.joinById(reservedSeat1.roomId);
          const room = matchMaker.getLocalRoomById(reservedSeat2.roomId);

          assert.strictEqual(reservedSeat1.roomId, reservedSeat2.roomId);
          assert.ok(room.hasReservedSeat(reservedSeat2.sessionId));
        });

        it("joinById() should not allow to join a locked room", async () => {
          const reservedSeat1 = await matchMaker.create("room2");
          await matchMaker.joinById(reservedSeat1.roomId);
          await assert.rejects(async () => await matchMaker.joinById(reservedSeat1.roomId), /locked/i);
        });

        it("joinById() should allow to join a private room", async () => {
          const reservedSeat1 = await matchMaker.create("room2");
          const room = matchMaker.getLocalRoomById(reservedSeat1.roomId);
          await room.setPrivate();

          const reservedSeat2 = await matchMaker.joinById(reservedSeat1.roomId)
          assert.strictEqual(reservedSeat1.roomId, reservedSeat2.roomId);
        });

        it("should throw error trying to create a room not defined", async () => {
          await assert.rejects(async () => await matchMaker.joinOrCreate("non_existing_room"), /not defined/i);
          await assert.rejects(async () => await matchMaker.create("non_existing_room"), /not defined/i);
        });

        it("create() should dispose the room when onCreate() throws", async () => {
          let ticks = 0;
          let messages = 0;
          let disposed = false;

          matchMaker.defineRoomType("failing_on_create", class extends Room {
            onCreate() {
              this.autoDispose = false; // so the auto-dispose timer can't mask the leak
              this.clock.setInterval(() => ticks++, 10);
              this.presence.subscribe("failing_on_create", () => messages++);
              throw new Error("onCreate failed");
            }
            onDispose() { disposed = true; }
          });

          await assert.rejects(async () => await matchMaker.create("failing_on_create"), /onCreate failed/);
          assert.ok(disposed, "onDispose() should run, to release what onCreate() acquired");

          await matchMaker.presence.publish("failing_on_create", "ping");
          await timeout(100);
          assert.strictEqual(ticks, 0, "clock should stop ticking");
          assert.strictEqual(messages, 0, "presence subscription should be released");
        });

        it("filterBy(): filter by 'mode' field", async () => {
          const reservedSeat1 = await matchMaker.joinOrCreate("room2_filtered", { mode: "squad" });
          const reservedSeat2 = await matchMaker.joinOrCreate("room2_filtered", { mode: "duo" });
          assert.notStrictEqual(reservedSeat1.roomId, reservedSeat2.roomId);

          const reservedSeat3 = await matchMaker.joinOrCreate("room2_filtered", { mode: "squad" });
          const reservedSeat4 = await matchMaker.joinOrCreate("room2_filtered", { mode: "duo" });
          assert.strictEqual(reservedSeat1.roomId, reservedSeat3.roomId);
          assert.strictEqual(reservedSeat2.roomId, reservedSeat4.roomId);
        });

        it("sortBy(): sort desc by 'clients' field", async () => {
          await matchMaker.createRoom("room3_sorted_desc", { roomId: "aaa" });
          await matchMaker.createRoom("room3_sorted_desc", { roomId: "bbb" });
          await matchMaker.createRoom("room3_sorted_desc", { roomId: "ccc" });

          // The RedisDriver do not rely on insertion order when querying for rooms.
          const roomsCachedOrder = await matchMaker.query({});

          const reservedSeat1 = await matchMaker.join("room3_sorted_desc");
          assert.strictEqual(roomsCachedOrder[0].roomId, reservedSeat1.roomId);

          const reservedSeat2 = await matchMaker.join("room3_sorted_desc");
          assert.strictEqual(roomsCachedOrder[0].roomId, reservedSeat2.roomId);

          const reservedSeat3 = await matchMaker.join("room3_sorted_desc");
          assert.strictEqual(roomsCachedOrder[0].roomId, reservedSeat3.roomId);

          const reservedSeat4 = await matchMaker.join("room3_sorted_desc");
          assert.strictEqual(roomsCachedOrder[1].roomId, reservedSeat4.roomId);

          const reservedSeat5 = await matchMaker.join("room3_sorted_desc");
          assert.strictEqual(roomsCachedOrder[1].roomId, reservedSeat5.roomId);

          const reservedSeat6 = await matchMaker.join("room3_sorted_desc");
          assert.strictEqual(roomsCachedOrder[1].roomId, reservedSeat6.roomId);

          const reservedSeat7 = await matchMaker.join("room3_sorted_desc");
          assert.strictEqual(roomsCachedOrder[2].roomId, reservedSeat7.roomId);

          const reservedSeat8 = await matchMaker.join("room3_sorted_desc");
          assert.strictEqual(roomsCachedOrder[2].roomId, reservedSeat8.roomId);

          const reservedSeat9 = await matchMaker.join("room3_sorted_desc");
          assert.strictEqual(roomsCachedOrder[2].roomId, reservedSeat9.roomId);
        });

        it("sortBy(): sort asc by 'clients' field", async () => {
          await matchMaker.createRoom("room3_sorted_asc", { roomId: "aaa" });
          await matchMaker.createRoom("room3_sorted_asc", { roomId: "bbb" });
          await matchMaker.createRoom("room3_sorted_asc", { roomId: "ccc" });

          // The RedisDriver do not rely on insertion order when querying for rooms.
          const roomsCachedOrder = await matchMaker.query({});

          const reservedSeat1 = await matchMaker.join("room3_sorted_asc");
          assert.strictEqual(roomsCachedOrder[0].roomId, reservedSeat1.roomId);

          const reservedSeat2 = await matchMaker.join("room3_sorted_asc");
          assert.strictEqual(roomsCachedOrder[1].roomId, reservedSeat2.roomId);

          const reservedSeat3 = await matchMaker.join("room3_sorted_asc");
          assert.strictEqual(roomsCachedOrder[2].roomId, reservedSeat3.roomId);

          const reservedSeat4 = await matchMaker.join("room3_sorted_asc");
          assert.strictEqual(roomsCachedOrder[0].roomId, reservedSeat4.roomId);

          const reservedSeat5 = await matchMaker.join("room3_sorted_asc");
          assert.strictEqual(roomsCachedOrder[1].roomId, reservedSeat5.roomId);

          const reservedSeat6 = await matchMaker.join("room3_sorted_asc");
          assert.strictEqual(roomsCachedOrder[2].roomId, reservedSeat6.roomId);

          const reservedSeat7 = await matchMaker.join("room3_sorted_asc");
          assert.strictEqual(roomsCachedOrder[0].roomId, reservedSeat7.roomId);

          const reservedSeat8 = await matchMaker.join("room3_sorted_asc");
          assert.strictEqual(roomsCachedOrder[1].roomId, reservedSeat8.roomId);

          const reservedSeat9 = await matchMaker.join("room3_sorted_asc");
          assert.strictEqual(roomsCachedOrder[2].roomId, reservedSeat9.roomId);
        });
      });

      //
      // Room names are client-supplied strings used as keys into the handler
      // registry. While that was a plain object, these names resolved to inherited
      // `Object.prototype` members instead of missing.
      // https://github.com/colyseus/colyseus/issues/951
      //
      describe("room names colliding with Object.prototype keys", () => {
        const PROTO_KEYS = ["__proto__", "constructor", "toString", "valueOf", "hasOwnProperty"];

        it("should report an undefined room name as such", async () => {
          for (const roomName of PROTO_KEYS) {
            await assert.rejects(
              async () => await matchMaker.joinOrCreate(roomName),
              /not defined/i,
              `unexpected error for room name "${roomName}"`,
            );
          }
        });

        it("should allow a room to be defined under one of those names", async () => {
          const reservedSeat = await matchMaker.joinOrCreate("isPrototypeOf");
          const room = matchMaker.getLocalRoomById(reservedSeat.roomId);
          assert.ok(room.hasReservedSeat(reservedSeat.sessionId));
          assert.ok(room instanceof DummyRoom);
        });
      });

      //
      // Client options come from JSON.parse, so their keys can be Object.prototype
      // names. "__proto__" stays an own key: copied by assignment, it replaced the
      // prototype of the options onCreate() receives, so clients could add fields
      // that onAuth's `"field" in options` never saw. A "hasOwnProperty" key
      // shadowed the method used to copy and filter options, failing the request,
      // and once copied into a room's metadata, every filtered join of that type.
      // https://github.com/colyseus/colyseus/issues/992
      //
      describe("client options with Object.prototype keys", () => {
        let createOptions: any;

        before(() => {
          matchMaker.defineRoomType("captures_create_options", class extends Room {
            onCreate(options: any) { createOptions = options; }
          });

          matchMaker
            .defineRoomType("metadata_from_options", class extends Room {
              async onCreate(options: any) { await this.setMetadata(options); }
            })
            .filterBy(["mode"])
            .sortBy({ rank: 1 });
        });

        it("should not reach onCreate() options through the prototype", async () => {
          const clientOptions = JSON.parse('{ "__proto__": { "isAdmin": true }, "mode": "duo" }');
          await matchMaker.create("captures_create_options", clientOptions);

          assert.strictEqual(createOptions.isAdmin, undefined);
          assert.strictEqual(Object.getPrototypeOf(createOptions), Object.prototype);
          assert.strictEqual(createOptions.mode, "duo");
        });

        it("should accept a \"hasOwnProperty\" option", async () => {
          const clientOptions = JSON.parse('{ "hasOwnProperty": 1, "mode": "duo" }');

          await matchMaker.create("captures_create_options", clientOptions);
          assert.strictEqual(createOptions.hasOwnProperty, 1);

          // filterBy() reads options on both the find and the create path
          const seat1 = await matchMaker.joinOrCreate("room2_filtered", clientOptions);
          const seat2 = await matchMaker.joinOrCreate("room2_filtered", clientOptions);
          assert.strictEqual(seat1.roomId, seat2.roomId);
        });

        it("should keep finding rooms that copy a \"hasOwnProperty\" option into metadata", async () => {
          const first = await matchMaker.createRoom("metadata_from_options", { mode: "duo", rank: 1, hasOwnProperty: 1 });
          await matchMaker.createRoom("metadata_from_options", { mode: "duo", rank: 2, hasOwnProperty: 1 });

          const seat = await matchMaker.joinOrCreate("metadata_from_options", { mode: "duo" });
          assert.strictEqual(seat.roomId, first.roomId);
        });

        // setMetadata() merges into existing metadata by assignment
        it("should not let setMetadata() options replace the metadata's prototype", async () => {
          const { roomId } = await matchMaker.createRoom("metadata_from_options", { mode: "duo", rank: 1 });
          const room = matchMaker.getLocalRoomById(roomId);

          await room.setMetadata(JSON.parse('{ "__proto__": { "isAdmin": true } }'));
          assert.strictEqual((room.metadata as any).isAdmin, undefined);
          assert.strictEqual((room.metadata as any).mode, "duo");
        });
      });

      describe("query() for cached rooms", () => {
        it("should list all", async () => {
          // create 4 rooms
          for (let i = 0; i < 4; i++) {
            await matchMaker.create("dummy");
          }

          const rooms = await matchMaker.query({});
          assert.strictEqual(4, rooms.length);
        });

        it("should list only public and unlocked rooms", async () => {
          // create 4 public rooms
          for (let i = 0; i < 4; i++) {
            await matchMaker.create("dummy");
          }

          // create 2 private rooms
          for (let i = 0; i < 2; i++) {
            const reservedSeat = await matchMaker.create("dummy");
            await matchMaker.remoteRoomCall(reservedSeat.roomId, "setPrivate");
          }

          //
          for (let i = 0; i < 2; i++) {
            const reservedSeat = await matchMaker.create("dummy");
            await matchMaker.remoteRoomCall(reservedSeat.roomId, "lock");
          }

          assert.strictEqual(8, (await matchMaker.query({})).length);
          assert.strictEqual(6, (await matchMaker.query({ private: false })).length);
          assert.strictEqual(4, (await matchMaker.query({ private: false, locked: false })).length);
        });
      });

      describe("reconnect", async () => {
        it("should allow to reconnect", async () => {
          const reservedSeat1 = await matchMaker.joinOrCreate("reconnect");

          const client1 = createDummyClient(reservedSeat1);
          const room = matchMaker.getLocalRoomById(reservedSeat1.roomId);
          await client1.confirmJoinRoom(room);

          assert.strictEqual(1, room.clients.length);

          client1.close();
          await timeout(100);

          let rooms = await matchMaker.query({});
          assert.strictEqual(1, rooms.length);
          assert.strictEqual(1, rooms[0].clients, "should keep seat reservation after disconnection");

          await matchMaker.reconnect(room.roomId, { reconnectionToken: client1.reconnectionToken });
          await createDummyClient(reservedSeat1).confirmJoinRoom(room, client1.reconnectionToken);

          rooms = await matchMaker.query({});
          assert.strictEqual(1, rooms.length);
          assert.strictEqual(1, rooms[0].clients);
          assert.strictEqual(1, room.clients.length);

          client1.close();
          await timeout(100);
        });

        it("room should be disposed on reconnection timeout", async () => {
          const reservedSeat1 = await matchMaker.joinOrCreate("reconnect");
          const client1 = createDummyClient(reservedSeat1);
          const room = matchMaker.getLocalRoomById(reservedSeat1.roomId);
          await client1.confirmJoinRoom(room);

          const reservedSeat2 = await matchMaker.joinOrCreate("reconnect");
          const client2 = createDummyClient(reservedSeat2);
          await client2.confirmJoinRoom(room);

          assert.strictEqual(2, room.clients.length);

          client1.terminate();
          client2.terminate();
          await timeout(1300); // resetAutoDisposeTimeout is 1000ms by default

          assert.strictEqual(0, matchMaker.stats.local.ccu);
          assert.strictEqual(0, matchMaker.stats.local.roomCount);

          let rooms = await matchMaker.query({});
          assert.strictEqual(0, rooms.length, "should have disposed room if client did not reconnected.");
        });

        it("should not allow to reconnect", async () => {
          const reservedSeat1 = await matchMaker.joinOrCreate("reconnect");
          const reservedSeat2 = await matchMaker.joinOrCreate("reconnect");

          const client1 = createDummyClient(reservedSeat1);
          const room = matchMaker.getLocalRoomById(reservedSeat1.roomId);
          await client1.confirmJoinRoom(room);

          /**
           * Create a second client so the room won't dispose
           */
          const client2 = createDummyClient(reservedSeat2);
          await client2.confirmJoinRoom(room);
          assert.strictEqual(2, room.clients.length);

          client1.close();
          await timeout(250);
          assert.strictEqual(1, room.clients.length);

          await assert.rejects(async () => await matchMaker.reconnect(room.roomId, {
            reconnectionToken: client1.reconnectionToken
          }), /expired/);
        });

        it("using token: should allow to reconnect", async () => {
          const reservedSeat1 = await matchMaker.joinOrCreate("reconnect_token");

          const client1 = createDummyClient(reservedSeat1);
          const room = matchMaker.getLocalRoomById(reservedSeat1.roomId) as ReconnectTokenRoom;
          await client1.confirmJoinRoom(room);

          assert.strictEqual(1, room.clients.length);

          client1.close();
          await timeout(100);

          let rooms = await matchMaker.query({});
          assert.strictEqual(1, rooms.length);
          assert.strictEqual(1, rooms[0].clients, "should keep seat reservation after disconnection");

          await matchMaker.reconnect(room.roomId, { reconnectionToken: client1.reconnectionToken });
          const reconnectingClient = createDummyClient(reservedSeat1);
          await reconnectingClient.confirmJoinRoom(room, client1.reconnectionToken);

          rooms = await matchMaker.query({});
          assert.strictEqual(1, rooms.length);
          assert.strictEqual(1, rooms[0].clients);
          assert.strictEqual(1, room.clients.length);

          client1.close();
          await timeout(100);
        });

        it("using token: should not allow to reconnect", async () => {
          const reservedSeat1 = await matchMaker.joinOrCreate("reconnect_token");
          const reservedSeat2 = await matchMaker.joinOrCreate("reconnect_token");

          const client1 = createDummyClient(reservedSeat1);
          const room = matchMaker.getLocalRoomById(reservedSeat1.roomId) as ReconnectTokenRoom;
          await client1.confirmJoinRoom(room);

          /**
           * Create a second client so the room won't dispose
           */
          const client2 = createDummyClient(reservedSeat2);
          await client2.confirmJoinRoom(room);
          assert.strictEqual(2, room.clients.length);

          client1.close();

          await timeout(100);

          room.token.reject();
          await timeout(100);

          assert.strictEqual(1, room.clients.length);

          await assert.rejects(async() => await matchMaker.reconnect(room.roomId, { reconnectionToken: client1.reconnectionToken }), /expired/);
        });

      });

      describe("maxClients", () => {
        it("when `maxClients` is reached, the room should be locked", async () => {
          // first client joins
          const reservedSeat1 = await matchMaker.joinOrCreate("room3");
          const room = matchMaker.getLocalRoomById(reservedSeat1.roomId);
          assert.strictEqual(false, room.locked);

          // more 2 clients join
          await matchMaker.joinOrCreate("room3");
          await matchMaker.joinOrCreate("room3");

          const roomsBeforeExpiration = await matchMaker.query({});
          assert.strictEqual(1, roomsBeforeExpiration.length);
          assert.strictEqual(3, roomsBeforeExpiration[0].clients);
          assert.strictEqual(true, room.locked);
          assert.strictEqual(true, roomsBeforeExpiration[0].locked);
        });

        it("maxClients: updating after room creation should change locked status", async () => {
          matchMaker.defineRoomType("maxClients", class extends Room {
            maxClients = 2;
          });

          const reservedSeat1 = await matchMaker.joinOrCreate("maxClients");
          const room = matchMaker.getLocalRoomById(reservedSeat1.roomId);
          assert.strictEqual(false, room.locked);

          // join another, room should be locked
          await matchMaker.joinOrCreate("maxClients");

          let rooms = await matchMaker.query({});
          assert.strictEqual(1, rooms.length);
          assert.strictEqual(2, rooms[0].clients);
          assert.strictEqual(true, room.locked);
          assert.strictEqual(true, rooms[0].locked);

          // change maxClients, room should be unlocked
          room.maxClients = 3;
          await timeout(20); // wait for async persist to complete

          rooms = await matchMaker.query({});
          assert.strictEqual(false, room.locked);
          assert.strictEqual(false, rooms[0].locked);

          // change maxClients, room should be locked again
          room.maxClients = 2;
          await timeout(20); // wait for async persist to complete

          rooms = await matchMaker.query({});
          assert.strictEqual(true, room.locked);
          assert.strictEqual(true, rooms[0].locked);
        });
      });

      it("seat reservation should expire", async () => {
        const reservedSeat1 = await matchMaker.joinOrCreate("room3");
        const room = matchMaker.getLocalRoomById(reservedSeat1.roomId);
        assert.strictEqual(false, room.locked);

        // more 2 clients join
        await matchMaker.joinOrCreate("room3");
        await matchMaker.joinOrCreate("room3");

        const roomsBeforeExpiration = await matchMaker.query({});
        assert.strictEqual(1, roomsBeforeExpiration.length);
        assert.strictEqual(3, roomsBeforeExpiration[0].clients);
        assert.strictEqual(true, roomsBeforeExpiration[0].locked);

        // only 1 client actually joins the room, 2 of them are going to expire
        await createDummyClient(reservedSeat1).confirmJoinRoom(room);

        await timeout(DEFAULT_SEAT_RESERVATION_TIME * 1100);

        // connect 2 clients to the same room again
        await matchMaker.joinOrCreate("room3");
        await matchMaker.joinOrCreate("room3");
        const roomsAfterExpiration2 = await matchMaker.query({});
        assert.strictEqual(1, roomsAfterExpiration2.length);
        assert.strictEqual(3, roomsAfterExpiration2[0].clients);
        assert.strictEqual(true, roomsAfterExpiration2[0].locked);
      });

      describe("locking rooms", () => {
        it("should automatically lock rooms", async () => {
          const _firstRoom = await matchMaker.joinOrCreate("room3");
          await matchMaker.joinOrCreate("room3");
          await matchMaker.joinOrCreate("room3");

          let rooms = await matchMaker.query({});
          assert.strictEqual(1, rooms.length);
          assert.strictEqual(3, rooms[0].clients);
          assert.strictEqual(true, rooms[0].locked);

          const _secondRoom = await matchMaker.joinOrCreate("room3");
          rooms = await matchMaker.query({});

          const firstRoom = rooms.find((r) => r.roomId === _firstRoom.roomId)!;
          const secondRoom = rooms.find((r) => r.roomId === _secondRoom.roomId)!;
          assert.strictEqual(2, rooms.length);
          assert.strictEqual(3, firstRoom.clients);
          assert.strictEqual(1, secondRoom.clients);
          assert.strictEqual(true, firstRoom.locked);
          assert.strictEqual(false, secondRoom.locked);
        });

        it("should allow to manually lock rooms", async () => {
          const reservedSeat1 = await matchMaker.joinOrCreate("room3");
          await matchMaker.remoteRoomCall(reservedSeat1.roomId, "lock");

          const reservedSeat2 = await matchMaker.joinOrCreate("room3");
          await matchMaker.remoteRoomCall(reservedSeat2.roomId, "lock");

          const reservedSeat3 = await matchMaker.joinOrCreate("room3");
          await matchMaker.remoteRoomCall(reservedSeat3.roomId, "lock");

          let rooms = await matchMaker.query({});
          assert.strictEqual(3, rooms.length);
          assert.strictEqual(true, rooms[0].locked);
          assert.strictEqual(true, rooms[1].locked);
          assert.strictEqual(true, rooms[2].locked);
        });
      });

      it("remote room call should always serialize as JSON", async () => {
        matchMaker.defineRoomType('remoteroomcall', class _ extends Room {
          methodName(arg1, arg2) {
            return [arg1, arg2];
          }
        });

        class CustomClass {
          attr = 1;
        }

        const reservedSeat = await matchMaker.joinOrCreate("remoteroomcall");
        const result = await matchMaker.remoteRoomCall(reservedSeat.roomId, "methodName", [new CustomClass(), new CustomClass()]);

        assert.ok(!(result[0] instanceof CustomClass));
        assert.ok(!(result[1] instanceof CustomClass));

        assert.strictEqual(result[0].attr, 1);
        assert.strictEqual(result[1].attr, 1);
      });

      describe("concurrency", async () => {
        it("should create 50 rooms", async () => {
          const numConnections = 100;

          const promises: any = [];
          for (let i = 0; i < numConnections; i++) {
            promises.push(new Promise<void>(async (resolve, reject) => {
              try {
                const reservedSeat = await matchMaker.joinOrCreate("room2");
                const room = matchMaker.getLocalRoomById(reservedSeat.roomId);
                await createDummyClient(reservedSeat).confirmJoinRoom(room);
                resolve();

              } catch (e) {
                reject();
              }
            }));
          }

          // await for all calls to be complete
          const results = await Promise.all(promises);
          assert.strictEqual(100, results.length);

          const rooms = await matchMaker.query({});
          assert.strictEqual(50, rooms.length);

          for (let i = 0; i < Math.floor(numConnections / 2); i++) {
            assert.strictEqual(2, rooms[i].clients);
            assert.strictEqual(true,rooms[i].locked);
          }
        });

        it("should join or create concurrently", async () => {
          matchMaker.defineRoomType("concurrent", class extends Room {
            maxClients = 2;
            onCreate(_: { code: string }) {}
          }).filterBy(['code']);

          const codes = ["000", "111", "222"];
          const promises: Promise<any>[] = [];
          for (let i = 0; i < 2; i++) {
            codes.forEach((code) => {
              promises.push(matchMaker.joinOrCreate("concurrent", { code }));
            })
          }
          await Promise.all(promises);

          const rooms = await matchMaker.query({});
          assert.strictEqual(rooms.length, 3);
          assert.deepStrictEqual(rooms.map((r) => r.clients).sort(), [2, 2, 2]);

          // disconnect room
          for (const room of rooms) {
            await matchMaker.getLocalRoomById(room.roomId).disconnect();
          }
        });
      });

      describe("cleaning up stale rooms and processId's", async () => {
        async function createDummyRoomCache(data: Partial<IRoomCache>) {
          const cache = initializeRoomCache(data);
          await driver.persist(cache, true);
          return cache;
        }

        // a room listing owned by another process, which is also registered in 'roomcount'
        async function createRemoteRoomCache(processId: string, roomId: string) {
          matchMaker.presence.hset('roomcount', processId, "1,1");
          await createDummyRoomCache({
            processId, roomId, name: "one", locked: false, clients: 1, maxClients: 4,
          });
        }

        it("should clean up stale processId's", async () => {
          //
          // create fake processId and room caches
          //
          const fakeProcessIds = ["dummy1", "dummy2", "dummy3", matchMaker.processId];
          for (const fakeProcessId of fakeProcessIds) {
            matchMaker.presence.hset('roomcount', fakeProcessId, "10,10");

            for (let i = 0; i < 10; i++) {
              await createDummyRoomCache({
                processId: fakeProcessId,
                roomId: generateId(),
                name: "one",
                locked: false,
                clients: 1,
                maxClients: 2,
              });
            }
          }

          const allStats = await matchMaker.stats.fetchAll();
          assert.strictEqual(4, allStats.length);

          assert.strictEqual(40, (await driver.query({})).length);

          const allChecksPromise = matchMaker.healthCheckAllProcesses();

          assert.ok(matchMaker.healthCheckProcessId("dummy1") == matchMaker.healthCheckProcessId("dummy1"), "should return the ongoing promise");
          assert.ok(matchMaker.healthCheckProcessId("dummy2") == matchMaker.healthCheckProcessId("dummy2"), "should return the ongoing promise");
          assert.ok(matchMaker.healthCheckProcessId("dummy3") == matchMaker.healthCheckProcessId("dummy3"), "should return the ongoing promise");

          await allChecksPromise;

          assert.strictEqual(10, (await driver.query({})).length);

        });

        it("should leave a receipt for the process whose room listings it removed", async () => {
          await createRemoteRoomCache("stalled1", "StalledRoom");

          assert.strictEqual(false, await matchMaker.healthCheckProcessId("stalled1"));

          assert.strictEqual(0, (await driver.query({})).length);
          assert.strictEqual(true, await matchMaker.presence.exists("swept:stalled1"));
        });

        it("should not hang when cleaning up an unresponsive process fails", async () => {
          await createRemoteRoomCache("stalled2", "StalledRoom");

          const presence = matchMaker.presence;
          const setex = presence.setex;
          presence.setex = async () => { throw new Error("presence is down"); };

          try {
            assert.strictEqual(false, await matchMaker.healthCheckProcessId("stalled2"));

          } finally {
            presence.setex = setex;
          }
        });

        it("should re-publish its own room listings when they go missing", async () => {
          const room = await matchMaker.createRoom("dummy", {});

          // a peer believed this process was dead and removed its listings
          await driver.cleanup!(matchMaker.processId);

          await matchMaker.restoreMissingRoomCaches();

          const rooms = await driver.query({});
          assert.strictEqual(1, rooms.length);
          assert.strictEqual(room.roomId, rooms[0].roomId);
          assert.strictEqual(matchMaker.processId, rooms[0].processId);
        });

        it("should leave no listing behind after shutting down", async () => {
          await matchMaker.createRoom("dummy", {});

          // a restore that runs mid-shutdown must not outlive it
          const shuttingDown = matchMaker.gracefullyShutdown();
          await matchMaker.restoreMissingRoomCaches();
          await shuttingDown;

          assert.strictEqual(0, (await driver.query({})).length);

          // afterEach expects a running matchmaker
          await matchMaker.setup(undefined, driver);
          await matchMaker.accept();
        });

        describe("swept receipt", () => {
          const CHECK_INTERVAL = Number(process.env.COLYSEUS_SWEPT_CHECK_INTERVAL);
          const sweptKey = () => `swept:${matchMaker.processId}`;
          const listedRoomIds = async () => (await driver.query({})).map((r) => r.roomId);

          // what a peer does when this process fails its health-check
          async function sweep() {
            await driver.cleanup!(matchMaker.processId);
            await matchMaker.presence.setex(sweptKey(), "1", 60);
          }

          // an empty room is disposed after the suite's 0.3s seat reservation time
          function createLastingRoom() {
            matchMaker.defineRoomType("lasting", class extends Room { autoDispose = false; }).enableRealtimeListing();
            return matchMaker.createRoom("lasting", {});
          }

          before(function () {
            // these wait for real checks: only practical with the short interval set by `npm test`
            if (!(CHECK_INTERVAL <= 500)) { this.skip(); }
          });

          it("should restore its listings and consume the receipt", async () => {
            const room = await createLastingRoom();

            await sweep();
            await timeout(CHECK_INTERVAL * 2.5);

            assert.deepStrictEqual([room.roomId], await listedRoomIds());
            assert.strictEqual(false, await matchMaker.presence.exists(sweptKey()));
          });

          it("should not look at its listings without a receipt", async () => {
            await createLastingRoom();

            let numLookups = 0;
            const has = driver.has;
            driver.has = function (...args: any[]) {
              numLookups++;
              return has.apply(driver, args as any);
            };

            try {
              await timeout(CHECK_INTERVAL * 3.5);

            } finally {
              driver.has = has;
            }

            assert.strictEqual(0, numLookups);
          });

          for (const alreadyListed of [false, true]) {
            it(`should announce its rooms to lobbies (listing already re-created: ${alreadyListed})`, async () => {
              const { roomId } = await createLastingRoom();
              await driver.cleanup!(matchMaker.processId);

              if (alreadyListed) {
                // as a queued seat reservation does: RedisDriver's update() writes the whole listing
                await driver.persist(matchMaker.getLocalRoomById(roomId)["_listing"], true);
              }

              const announced = new Set<string>();
              const unsubscribe = await subscribeLobby((id, listing) => listing && announced.add(id));

              try {
                await matchMaker.presence.setex(sweptKey(), "1", 60);
                await waitUntil(() => announced.has(roomId));
                assert.ok(announced.has(roomId));

              } finally {
                unsubscribe();
              }
            });
          }

          it("should be joinable again after missing a health-check", async () => {
            const room = await createLastingRoom();
            const presence = matchMaker.presence;

            // stalled: nothing sent to this process gets through
            const publish = presence.publish;
            presence.publish = function (topic: string, ...args: any[]) {
              if (topic === `p:${matchMaker.processId}`) { return; }
              return (publish as Function).call(presence, topic, ...args);
            } as any;

            try {
              assert.strictEqual(false, await matchMaker.healthCheckProcessId(matchMaker.processId));
              await assert.rejects(matchMaker.joinById(room.roomId, {}));

            } finally {
              presence.publish = publish;
            }

            await timeout(CHECK_INTERVAL * 2.5);

            const reservation = await matchMaker.joinById(room.roomId, {});
            assert.strictEqual(room.roomId, reservation.roomId);
          });

          it("should restore again when a second peer removes them after the first restore", async () => {
            const room = await createLastingRoom();

            await sweep();
            await timeout(CHECK_INTERVAL * 2.5);
            assert.deepStrictEqual([room.roomId], await listedRoomIds());

            await sweep();
            await timeout(CHECK_INTERVAL * 2.5);
            assert.deepStrictEqual([room.roomId], await listedRoomIds());
          });

          it("should restore listings removed while a restore is in progress", async () => {
            const room = await createLastingRoom();

            // a second peer's removal lands while this process is still restoring
            const persist = driver.persist;
            let raced = false;
            driver.persist = async function (...args: any[]) {
              const persisted = await persist.apply(driver, args as any);
              if (!raced) { raced = true; await sweep(); }
              return persisted;
            };

            try {
              await sweep();
              await timeout(CHECK_INTERVAL * 4.5);

            } finally {
              driver.persist = persist;
            }

            assert.strictEqual(true, raced);
            assert.deepStrictEqual([room.roomId], await listedRoomIds());
          });

          it("should keep restoring while rooms are still shutting down", async () => {
            matchMaker.defineRoomType("slow_shutdown", class extends Room {
              autoDispose = false; // only onBeforeShutdown() ends this room
              onBeforeShutdown() { setTimeout(() => this.disconnect(), CHECK_INTERVAL * 6); }
            });
            const room = await matchMaker.createRoom("slow_shutdown", {});

            const shuttingDown = matchMaker.gracefullyShutdown();

            await timeout(CHECK_INTERVAL);
            await sweep();
            await timeout(CHECK_INTERVAL * 2.5);
            assert.deepStrictEqual([room.roomId], await listedRoomIds());

            await shuttingDown;
            assert.strictEqual(0, (await driver.query({})).length);

            // afterEach expects a running matchmaker
            await matchMaker.setup(undefined, driver);
            await matchMaker.accept();
          });
        });

        it("auto-heal when trying to reserve seat on stale processId", async () => {
          assert.strictEqual(0, (await driver.query({})).length);

          matchMaker.defineRoomType("one", class extends Room { });
          matchMaker.presence.hset('roomcount', "dummy1", "1,1");
          await createDummyRoomCache({
            processId: "dummy1",
            roomId: 'BadRoomId',
            name: "one",
            locked: false,
            clients: 1,
            maxClients: 4,
          });

          assert.strictEqual(1, (await driver.query({})).length);

          let room!: matchMaker.ISeatReservation;
          await assert.doesNotReject(async () => {
            room = await matchMaker.joinOrCreate("one");
          });

          assert.strictEqual(room.processId, matchMaker.processId);
          assert.strictEqual(1, (await driver.query({})).length);
        });

      });

    });

  }

});