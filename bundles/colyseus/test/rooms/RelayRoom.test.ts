import assert from "assert";
import { Client as SDKClient, type Room as SDKRoom } from "@colyseus/sdk";
import { matchMaker, RelayRoom, Server } from "@colyseus/core";
import { waitUntil } from "../utils/index.ts";

const TEST_PORT = 4000 + Math.floor((Math.random() * 1000));

describe("RelayRoom", () => {
  const client = new SDKClient(`ws://localhost:${TEST_PORT}`);
  let server: Server;

  before(async () => {
    server = new Server({ greet: false, gracefullyShutdown: false });
    matchMaker.defineRoomType("relay", RelayRoom);
    matchMaker.defineRoomType("relay_reconnect", RelayRoom, { allowReconnectionTime: 10 });
    await server.listen(TEST_PORT);
  });

  after(() => server.gracefullyShutdown(false));

  async function joinTwoPlayers(roomName: string) {
    const staying = await client.create(roomName);
    const leaving = await client.joinById(staying.roomId);
    leaving.reconnection.enabled = false;

    const room = matchMaker.getLocalRoomById(staying.roomId) as RelayRoom;
    assert.deepStrictEqual(sessionIds(room), [staying.sessionId, leaving.sessionId]);

    return { room, staying, leaving };
  }

  function sessionIds(room: RelayRoom) {
    return Array.from(room.state.players.keys());
  }

  function dropConnection(room: SDKRoom) {
    room.connection.close();
  }

  it("should remove a player who leaves", async () => {
    const { room, staying, leaving } = await joinTwoPlayers("relay");

    await leaving.leave();
    await waitUntil(() => room.clients.length === 1);

    assert.deepStrictEqual(sessionIds(room), [staying.sessionId]);
  });

  it("should remove a player who loses the connection", async () => {
    const { room, staying, leaving } = await joinTwoPlayers("relay");

    dropConnection(leaving);
    await waitUntil(() => room.clients.length === 1);

    assert.deepStrictEqual(sessionIds(room), [staying.sessionId]);
  });

  it("allowReconnectionTime: should keep a player who loses the connection as not connected", async () => {
    const { room, staying, leaving } = await joinTwoPlayers("relay_reconnect");

    dropConnection(leaving);
    await waitUntil(() => room.clients.length === 1);

    assert.deepStrictEqual(sessionIds(room), [staying.sessionId, leaving.sessionId]);
    assert.strictEqual(room.state.players.get(leaving.sessionId)?.connected, false);
  });

  it("allowReconnectionTime: should remove a player who leaves", async () => {
    const { room, staying, leaving } = await joinTwoPlayers("relay_reconnect");

    await leaving.leave();
    await waitUntil(() => room.clients.length === 1);

    assert.deepStrictEqual(sessionIds(room), [staying.sessionId]);
  });
});
