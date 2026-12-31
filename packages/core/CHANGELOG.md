# Changelog

## 0.18.33

- Bun: joining no longer fails in an app that uses both `require()` and `import`.

## 0.18.32

- pnpm 10: joining no longer fails with `seat reservation expired` after you add a package to another workspace project, such as your client.
- Bun: joining no longer fails with `seat reservation expired` in CommonJS apps that use the `colyseus` package.
- Loading two copies of `@colyseus/core` in one process now prints a warning with the path of each.
- `@colyseus/ws-transport` and `@colyseus/auth` are no longer peer dependencies. If you use this package without `colyseus` in a pnpm workspace, import `@colyseus/ws-transport` 0.18.7 or later in your server to keep it as the default transport, and `@colyseus/auth` 0.18.7 or later if you use the `auth` option.
- Hardened how malformed messages, inputs and connection requests are handled. Thanks @Zesuperaker!
- `room.request()` payloads that fail validation are now only logged with `DEBUG=colyseus:errors`. The client still receives the error.

## 0.18.31

- Hardened how HTTP requests are handled (`@colyseus/better-call` 1.3.5). Thanks @Zesuperaker!
- Hardened how timed reliable input is decoded.
- Rooms that vanished from the lobby because their process missed a health check now reappear once it recovers, instead of on their next update. Thanks @sylvainpolletvillard and @brobinett! [#968](https://github.com/colyseus/colyseus/issues/968)

## 0.18.30

- Hardened how room input is decoded. Update `@colyseus/schema` to 5.0.51 or later as well. Thanks @NissanBoss!

## 0.18.29

- HTTP responses from your endpoints no longer hang when a large body, like a static file, goes to a slow client, and are no longer cut short when streamed in several chunks (`@colyseus/better-call` 1.3.4). Thanks @k-monkey! [#1003](https://github.com/colyseus/colyseus/issues/1003)
- An `APIError`'s `cause` is no longer sent to the client, and values set by middleware no longer leak between concurrent requests when `createRouter()` is given a `routerContext`. An `onError` passed to `createRouter()` now also receives the `request`. A request body with malformed JSON still gets a 400, now with a `{ message, code }` body instead of `{ error }`.

## 0.18.28

- Rooms that send many messages per tick (hits, projectiles, effects) can now spend far less server CPU sending them: set `this.autoBatchMessages = true`, and everything one `setFixedTimestep()` / `setTimestep()` tick sends to a client goes out in a single socket write, in the same order. To batch sends anywhere else, like a message handler or a timer, wrap them in `this.batchMessages(() => { … })`. It's off by default, and needs the matching transport release (e.g. `@colyseus/ws-transport` 0.18.5); with an older transport, messages still go out one at a time. [#995](https://github.com/colyseus/colyseus/pull/995)
- In development (when `NODE_ENV` isn't `production`), the server log now says why a room refused a client, like `ServerError 520: provided room name "gameRoom" not defined` thrown from `onJoin()`, and shows the exception when `onLeave()` or `onDrop()` throws. You used to need `DEBUG=colyseus:errors` to see either. Thanks @RoyallGuards!
- When a join fails for a reason other than a full room, the error now says what went wrong, like `<roomId> could not reserve a seat: <reason>`, instead of a misleading `<roomId> is already full.` This also applies to `QueueRoom` groups. Thanks @kristenmontesano for the report and @JROtto5 for the fix! [#1001](https://github.com/colyseus/colyseus/pull/1001)
- You can now set `matchMaker.controller.standardHttpStatus = true` so failed matchmaking requests use regular HTTP statuses (404 when there's no such room, 401 when auth fails, and so on) instead of 520–526, which Cloudflare uses for its own errors. It's off by default, because older clients read the error code from the status: turn it on once all your clients are on at least `@colyseus/sdk` 0.18.10, Unity 0.18.11, Godot 0.18.10, GameMaker 0.18.13, Defold 0.18.3, Haxe 0.18.9, Construct 3 0.18.0.1, Flutter 0.18.12 or Swift 0.18.15. Thanks @kristenmontesano! [#999](https://github.com/colyseus/colyseus/issues/999)
- A custom error code thrown from `onCreate()` or a static `onAuth()`, like `ServerError(4000, …)`, now reaches the client with its message (and its code, from `@colyseus/sdk` 0.18.10), instead of an empty 500 error. A database or Redis error during matchmaking now fails the join with `MATCHMAKE_UNHANDLED`, instead of coming back as a successful response.

## 0.18.27

- Matchmaking requests during a graceful shutdown now fail with a `MatchMakeError` (code 503) instead of `SyntaxError: Unexpected end of JSON input`. Thanks @portable-one! [#996](https://github.com/colyseus/colyseus/issues/996)

## 0.18.26

- Awaiting `allowReconnection()` in `onLeave()` no longer keeps a consented `room.leave()` waiting for the whole reconnection window, which let SDKs before 0.18.7 reconnect into the room the player had just left. Thanks @sylvainpolletvillard!
- When a client sends a message type with no `onMessage()` handler, the server now logs a warning instead of disconnecting it silently. Define `onUnhandledMessage()` in a room to report these messages yourself, for example to Sentry. Thanks @konistehrad!

## 0.18.25

- Capturing a `defineInput()` input is about 7× cheaper: buffered frames no longer carry change tracking, and a `sanitize` range map only writes the fields it clamps.

## 0.18.24

- Hardened `LobbyRoom` filtering. Thanks @Omair-Asdaq! [#994](https://github.com/colyseus/colyseus/pull/994)
- `FilterInput.name` is now required in the types: a lobby filter without it has never matched any room.
- An error thrown by an `onMessage()` handler in a room without `onUncaughtException()` is now logged, and the room keeps running, instead of shutting down the server.

## 0.18.23

- No longer requires the latest `@colyseus/shared-types`, and installs alongside any 0.18 `@colyseus/auth` or `@colyseus/ws-transport`.

## 0.18.22

- Hardened how matchmaking handles client options. Thanks @hoan02! [#992](https://github.com/colyseus/colyseus/issues/992)

## 0.18.21

- The process no longer stays alive after `server.gracefullyShutdown(false)` until unused seat reservations and pending `allowReconnection()` holds expire. Thanks @eminl! [#991](https://github.com/colyseus/colyseus/issues/991)

## 0.18.20

- State patches no longer get corrupted (`"refId" not found`) for clients whose connection is backed up, or when `perMessageDeflate` is enabled. Thanks @chaeso! [#982](https://github.com/colyseus/colyseus/issues/982)
- Clients joining with a `StateView` no longer receive an incomplete state when it's larger than `Encoder.BUFFER_SIZE`, and the buffer overflow warning no longer repeats on every join.

## 0.18.19

- `RoomPlugin` hooks now run in the first room of a class that defines `onUncaughtException`. Thanks @agudulin! [#988](https://github.com/colyseus/colyseus/issues/988)
- Hooks declared as class fields (`onJoin = () => {}`) now run plugin hooks and report errors to `onUncaughtException`, which can now be a class field too.
- Defining `onUncaughtException` without `onAuth()` no longer sets `client.auth` to `true`.

## 0.18.18

- Rooms and clients now stay in V8's fast-properties mode, so hot-path property reads are no longer hash lookups. A broadcast to 6 clients is about 1.8× faster. Thanks @sarpaslan for reporting!

## 0.18.17

- `createRoom()` no longer leaves two rooms running when the process it asked answers after the request timed out, as happens during an event-loop stall or when `onCreate()` outlasts the IPC timeout. Needs a driver that implements `insert()`, such as `@colyseus/redis-driver` 0.18.4. Thanks @brobinett! [#978](https://github.com/colyseus/colyseus/issues/978)
- Creating a room while the server is shutting down now fails, instead of leaving behind a room that shutdown never disposes.
- A process that misses a health-check no longer loses its room listings for good. Those rooms kept running, invisible to matchmaking, until someone left and rejoined one of them. The process now re-publishes them within a few seconds. Thanks @sylvainpolletvillard and @brobinett! [#968](https://github.com/colyseus/colyseus/issues/968)

## 0.18.16

- Reaching Colyseus through both `require()` and `import` in the same process no longer loads two copies of the matchmaker. The monitor's `/api` answered 500 with `Cannot read properties of undefined (reading 'query')`, and `matchMaker` calls from the duplicated copy saw no rooms. Thanks @konistehrad! [#979](https://github.com/colyseus/colyseus/issues/979)

## 0.18.15

- Internal: `client._lastMessageTime` is stamped on every inbound frame. The rate-limit bookkeeping it used to hold moved to `client._messageCountResetsAt`.

## 0.18.14

- A room whose `onCreate()` throws is now disposed — its timers and presence subscriptions kept running, so one with `autoDispose = false` stayed in memory until the process restarted. `onDispose()` now also runs in this case, so it must tolerate a partially created room.

## 0.18.13

- A room's `onAuth()` and plugin `onAuth` hooks now run when a client joins with a valid `@colyseus/auth` token — any validly-signed token used to bypass them. Thanks charmantle!

## 0.18.12

- Fix `devMode: true` discarding the `rooms` passed to `defineServer()` (and to `@colyseus/tools`' `config()`): no room type was registered at all, so every join failed and the playground showed "No room types defined". Broken since 0.18.9 — `colyseus/vite` and `gameServer.define()` were never affected. Thanks @JoaoCnh! [#964](https://github.com/colyseus/colyseus/issues/964)

## 0.18.11

- A reconnection attempt with a missing or wrong `reconnectionToken` is now rejected before it can claim the seat it targets. One such attempt used to keep the room alive until the process restarted, and left the legitimate client with "already consumed" on every retry. Thanks @juhaelee! [#962](https://github.com/colyseus/colyseus/issues/962)

- `maxMessagesPerSecond` now applies on every transport. It only ever took effect on `@colyseus/ws-transport` — on `@colyseus/uwebsockets-transport`, `@colyseus/bun-websockets` and `@colyseus/h3-transport` the limit was silently ignored.

## 0.18.10

- A host that serves Colyseus without calling `listen()` can now run the `beforeListen` hook, `database.boot()` and the endpoints a database contributes — this is what unblocks them under `vite dev`.

- `ServerOptions.database` accepts an optional `shutdown()`, so such a host can release a replaced instance's connections.

## 0.18.9

- Fix `server.onShutdown()`, `server.listen()` and the rest of the `Server` API throwing `is not a function` under the Vite plugin. In dev mode `defineServer()` returned a plain configuration object rather than a `Server`, so only `simulateLatency()` was callable. Your shutdown callbacks now also run when the dev server stops. [#956](https://github.com/colyseus/colyseus/issues/956)

- In dev mode, `listen()` and a `transport` passed to `defineServer()` now warn that they are ignored — the Vite plugin serves Colyseus on Vite's own HTTP server and port.

## 0.18.8

- `LocalPresence` no longer treats `__proto__`, `constructor`, `toString` and other `Object.prototype` names specially — `hset("__proto__", …)` polluted `Object.prototype`, and set/list operations on such keys threw. Keys are plain data now, matching `RedisPresence`. [#942](https://github.com/colyseus/colyseus/issues/942)

## 0.18.7

- `server.simulateLatency()` can now be called before `listen()` — it previously threw when the server was created without an explicit `transport`. It also works in Vite dev mode now.

- New `COLYSEUS_LATENCY=<ms>` environment variable enables latency simulation without code changes. It overrides `simulateLatency()` calls made before the server boots.

## 0.18.6

- `dualModeEndpoints()` now provides a default express middleware — `buildMiddleware` is optional; pass `prefix` and `staticDir` instead. It works at any mount path, redirects the bare index URL to its trailing-slash form, and only serves catch-all requests for files that exist on disk. The monitor and playground panels are built on it.

## 0.18.5

- New `beforeUpgrade` transport option, called before the WebSocket handshake with the incoming `Request` and the same read-only context `onAuth()` receives. Return a `Response` to answer the request instead of upgrading it. Supported by `@colyseus/ws-transport`, `@colyseus/uwebsockets-transport` and `@colyseus/bun-websockets`; WebTransport has no handshake to intercept, so `@colyseus/h3-transport` warns and ignores it. (thanks @mikkas70 for the proposal and @Br1an67 for the first pass - https://github.com/colyseus/colyseus/issues/912)

- `context.ip` is now a single address on every transport, resolved the same way everywhere: `x-real-ip`, then the first entry of `x-forwarded-for`, then `x-client-ip`, then the address of the connection. It previously varied per transport, could be a `string[]`, and returned the entire `x-forwarded-for` proxy chain. It is `undefined` when no source provides one.

- Fix `context.headers` not being a `Headers` instance under `@colyseus/uwebsockets-transport`, where it was a plain object. `context.headers.get()` threw in `onAuth()` on that transport only.

- `context.headers` is now built on first read instead of on every connection, so a room that never reads it pays nothing. Connection setup on `@colyseus/ws-transport` is ~2.2µs cheaper as a result.

- `allowRewindState()` now lag-compensates clients sending `input({ mode: "unreliable" })`. `decodeUnreliable()` previously ignored the TIMED modifier and captured every input with a zero stamp, so those clients were always read live. It now parses the per-slot stamp block the SDK sends and pairs it with the ring's slots; a packet without the modifier still reads live, so older clients are unaffected.

- Schema fields marked `@unreliable` now sync over the transport's unreliable channel (a WebTransport datagram) instead of the state patch, so a dropped frame costs one stale value instead of stalling the ordered stream behind a retransmit. They flush with each `broadcastPatch()` by default; set `room.unreliablePatchRate` to give them their own cadence — 60Hz movement over a 20Hz `patchRate`. Needs a transport with a datagram channel — today only `@colyseus/h3-transport` (WebTransport), which is experimental; on WebSocket transports those fields keep their join-time value and the room warns once.

  A faster `unreliablePatchRate` has a known cost: entity ADDs ride the reliable channel, so datagrams sent between patches can name a refId the client hasn't received yet. The client skips those frames — state can't desync, since `@unreliable` is primitives-only — but each logs `"refId" not found` and that entity's first value arrives one mutation later. Leaving `unreliablePatchRate` unset avoids it entirely.

- Fix `gracefullyShutdown()` returning before every room's async `onDispose()` had finished, tearing down presence/driver (and exiting the process) while rooms were still writing. `matchMaker.stats.local.roomCount` is decremented when a room *starts* disposing, so with several rooms shutting down at once the first one to finish released the whole shutdown. A room that was already mid-dispose when shutdown began was also not waited on at all. (thanks @hunkydoryrepair for reporting - https://github.com/colyseus/colyseus/issues/823)

- `MatchMakerDriver`'s `clear()` and `shutdown()` are now typed `void | Promise<void>`, matching how every driver except `LocalDriver` already behaved. Anything calling them must `await`.

## 0.18.4

Brings in the 0.17.48 and 0.17.50 fixes.

- Fix reconnection being killed right after succeeding when `onDrop` `await`s `allowReconnection()` and the server never saw the old connection close. As reported: a page refresh behind a proxy that discards in-flight data on disconnect (swallowing the client's WS close frame — observed on Render.com) leaves the server believing the old connection is still alive; a page refresh on localhost doesn't trigger it because the close frame reaches the server. When the reconnect request arrived in that state, `checkReconnectionToken()` force-closed the stale client and deferred `client.leave(4002)` until `_onLeave` resolved — but with an awaited `allowReconnection()`, `_onLeave` resolves only *after* the successful reconnection has transplanted the new socket into `client.ref`, so the deferred `leave()` closed the freshly reconnected socket (`onDrop 4002 → onReconnect → onDrop 4002 → onLeave 4002`, with the client burning its retry budget against a dead session). The deferred `leave()` is now skipped when the client's `ref` has been transplanted by a successful reconnection. Regression test under "Auto-reconnection" in `bundles/colyseus/test/RoomReconnection.test.ts` — no proxy needed: calling `reconnect()` while the old connection is still open creates the same server-side state. (thanks @ehart004 for the detailed diagnosis - https://github.com/colyseus/colyseus/issues/950)
- Fix `matchMaker.stats.local.ccu` drifting negative when `onDrop()` `await`s `allowReconnection()`: a late-resuming `_onLeave()` held the replacement's `reconnectionToken` and registered a second leave for one join. The `RECONNECTED` guard now runs before the `_reconnections` lookup.
- Fix crash on a non-JSON `POST /matchmake/*` body: `JSON.parse` threw inside the request stream's `"end"` listener in the raw Node adapter (`router/node.ts`, used by `colyseus/vite`), escaping as an `uncaughtException`. Now replies `400`, and the body is capped at 1MB (`413`).
- Malformed body on the default router replies `400` instead of `500` with a stack trace on stderr.
- Fix JSDoc `@param` names that did not match the actual arguments, which reach users through editor tooltips and the generated docs: `Room.allowReconnection()` documented `client` (the parameter is `previousClient`), and `matchMaker.findOneRoomAvailable()` documented `sortOptions` — the parameter is `additionalSortOptions`, and `sortOptions` is a different value inside the function (the room handler's defaults, with the argument merged over them). (thanks @darkdi for the fix - https://github.com/colyseus/colyseus/pull/953)
- Fix message types and room names that collide with `Object.prototype` keys (`__proto__`, `constructor`, `toString`, `valueOf`, `hasOwnProperty`, …) resolving to inherited members on the plain objects used as dispatch registries. Four symptoms: `onMessage("constructor", cb)` threw at registration (`this.events[event].push is not a function`), so the room failed to be created at all; an incoming message of such a type false-positived the per-type validator lookup, threw inside `standardValidate()` and disconnected the sender with `WITH_ERROR` instead of reaching the registered handler or the `'*'` catch-all; a `room.request()` of such a type was answered with `ERROR` for the same reason; and matchmaking against such a room name surfaced `handler.getFilterOptions is not a function` instead of `MATCHMAKE_NO_HANDLER`. The handler, validator and room-handler registries are now null-prototype objects, so these names behave like any other. Regression tests under "message types colliding with Object.prototype keys" (`Integration.test.ts`) and "room names colliding with Object.prototype keys" (`MatchMaker.test.ts`). Note that the process-killing variant reported against 0.16 does not apply here: 0.16 indexed `onMessageHandlers` directly and called `.callback` on the inherited value, throwing an uncaught exception outside dispatch. (thanks @BestOlumese for the report and repro - https://github.com/colyseus/colyseus/issues/951)
- Fix `matchMaker.remoteRoomCall()` return type resolving to a union of every room member instead of the selected method's return type. The method name is now captured as a literal type parameter, so `remoteRoomCall(roomId, 'myMethod')` (types inferred) and `remoteRoomCall<MyRoom, 'myMethod'>(roomId, 'myMethod')` (both type arguments given) resolve to the method's awaited return type — or the property's type when accessing an attribute. Note that `remoteRoomCall<MyRoom>(roomId, 'myMethod')` with *only* the room type given cannot be made precise: TypeScript applies the method parameter's default instead of inferring the literal once an explicit type argument list is present (microsoft/TypeScript#26242) — that call style now resolves to `any` rather than the previous member-union noise; pass both type arguments for a precise result. A fallback overload keeps dynamic method names (not present on the room type — e.g. rooms defined via `defineRoomType()`, or private methods) compiling as before, typed `any`. (thanks @ColaFanta for reporting - https://github.com/colyseus/colyseus/issues/952)
- Typing tests are now normalized on vitest typecheck mode (`test/*.test-d.ts` with `expectTypeOf`): the compile-only strict-declarations suite in `@colyseus/core` was converted from an ad-hoc `tsc -p` script, and `@colyseus/shared-types` now actually enforces its existing type assertions (`expectTypeOf` is a runtime no-op unless typecheck mode is enabled). Internal only — no published API change.

## 0.18.3

Brings in the 0.17.47 fix, which the published 0.18.2 predates.

- Fix `TS2883` / `TS2742` ("The inferred type of ... cannot be named without a reference to `StandardSchemaV1` ... This is likely not portable") when emitting declarations for code that calls `createEndpoint()`. The inferred return type expands to a structure naming `StandardSchemaV1`, which is declared inside `@colyseus/better-call` — a package consumers do not depend on directly, and which under pnpm's isolated `node_modules` is only reachable through `.pnpm/…`. TypeScript therefore refuses to emit the reference. `@colyseus/core` now re-exports every `@colyseus/better-call` type reachable from an inferred type: `StandardSchemaV1`, `MiddlewareOptions`, `MiddlewareInputContext`, `CookieOptions`, `CookiePrefixOptions` and `Status`. (thanks @ColaFanta for reporting - https://github.com/colyseus/colyseus/issues/949)
- The same error also affected `createMiddleware()`, `createRouter()` and endpoints using `ctx.setCookie()`. Only isolated `node_modules` layouts (pnpm) were affected — npm/yarn hoisting makes `@colyseus/better-call` reachable from the project root, which is why this went unnoticed. No runtime or public API change: the added exports are type-only, and they live on `@colyseus/core/router/index` rather than the package root so the top-level API surface is unchanged.

## 0.18.2

Brings in the 0.17.46 fix (Express v4 crash on `listen()` when the app has no routes registered — see its section below), which the published 0.18.1 predates.

## 0.18.1

0.18 preview refresh — the server side of the client-prediction stack. Experimental surfaces below may still change before 0.18 stable. **Compat:** rooms that call `defineInput()` changed wire format — upgrade `@colyseus/sdk` to 0.18.1 alongside. This release also brings in the 0.17.43 / 0.17.44 fixes (`Server.serverless()`, Redis auto-config on Colyseus Cloud — see their sections below), which the published 0.18.0 predates.

### Experimental: fixed timestep (**breaking** — replaces `setTickedSimulation`)

- `Room.setTickedSimulation(cb, delay?, startTick?)` and the `room.tick` getter are gone, split into two explicit APIs:
  - `setTimestep(cb, delay?)` — variable timestep, callback receives the measured `deltaTime`. (Rename of `setSimulationInterval()`, which stays as a deprecated alias.)
  - `setFixedTimestep(step, tickRate = 60, opts?)` — framework-owned fixed-step accumulator for deterministic simulation / rollback. The callback receives a `StepContext`: `{ dt, dtMs, tick, subSteps, subDt, subDtMs }`. Catch-up is capped at 5 steps per wake — a stalled event loop drops backlog instead of spiraling.
- Physics sub-steps: `subSteps` (on `setFixedTimestep` or `defineInput`) decouples the physics rate from the input/network rate — each fixed step integrates `subSteps` engine sub-steps of `dt / subSteps`, identically on client and server (`ctx.subDt` / `ctx.subDtMs`).
- `SimulationIntervalException` renamed to `TimestepException` (deprecated alias kept).

### Experimental: input (**breaking** — accessor rework)

- `defineInput()`'s return is now assigned to `room.inputs` (was `input`); the per-client accessor is `room.inputs.get(sessionId)`. The API object also exposes the declared step (`tickRate` / `stepSeconds` / `stepMs`, `subSteps` / `subStepSeconds` / `subStepMs`).
- The accessor was redesigned around explicit consumption (was `.latest` / `.at` / `.drain` / `.peek` / `.size` / `.clear`):
  - `consume(opts?)` — one-at-a-time iterator (also `[Symbol.iterator]`), advancing the reconcile ack as you go; `next(opts?)` — oldest single input; `take(n)`; `drain(opts?)` — all + clear; `peek()` — read without consuming.
  - `latest`, `at(seq)`, `size`, `clear()` remain.
  - New reads: `consumedCount` (the ack the SDK reconciles against), `wasIdle`, `renderTime` / `reckonTime` (lag-comp timeline stamps of the last consumed input).
- `seqField` is now opt-in (no `"seq"` default) and only powers `.at()` lookup and reliable-channel dedupe. Unreliable dedupe uses a framework-owned wire sequence over the redundancy ring — rollback input needs zero schema ceremony.
- New `defineInput()` options:
  - `sanitize` — per-field `[min, max]` clamp map or `(input) => void` function; never trust the wire.
  - `idle` — synthesized input for quiet/absent clients: `true` (reuse latest), a `Partial<I>`, or `(ctx) => …`; also per-call via `next({ idle })` / `consume({ idle })`.
  - `tickRate` / `stepMs` / `stepSeconds` and `subSteps` — the declared step, advertised to the SDK in the JOIN handshake (`HandshakeSection.INPUT_OPTIONS`: tick rate, patch rate, sub-steps, lag-comp timeline flags).

### Experimental: lag compensation

- New `Room.allowRewindState(opts?)` returns a per-room `Rewind` recorder for validating hits at what the client actually saw:
  - `rewind.attachAll(collection, { fields, mode?, interpolate?, maxRewindMs? })` / `rewind.attach(instance, …)` — record numeric fields per entity. `mode: "snapshot"` (default) rewinds to the client's interpolated render time; `mode: "reckon"` rewinds to the client's forward-reckoned display time (its serverNow estimate, stamped directly on inputs, so the rewind read is immune to RTT-estimation error).
  - `rewind.lastSeenBy(sessionId)` / `rewind.at(time)` return a `RewindView` with `.value(entity, field)` and batch `.read(entity, fields, out?)`; one-off `rewind.valueAt(instance, time, field)`.
  - Recording is automatic on every broadcast patch, stamped with the same server-time the frame carries — display and rewind agree even when `patchRate` ≠ timestep. Manual `record(now)` during a tick supersedes that tick's auto-record.
- Input timeline stamps are delta-coded on the wire (≈1 byte/frame); the SDK gates them per-input via `room.input({ allowRewind })`.

### Experimental: request/response replies

`room.request()` (client → server with a reply, shipped undocumented in 0.18.0) matured:

- Message handlers now receive an optional 3rd argument, `ctx: MessageContext` — existing 2-arg handlers are unaffected. `ctx.id` is the request id (`undefined` for fire-and-forget), and `return ctx.resolve(value)` / `return ctx.reject(reason)` are typed reply arms: the SDK's `room.request()` promise resolves/rejects accordingly, with the reject reason type inferred (`ExtractRejectReason`).
- A plain return value is still the response payload (`ExtractResponseType` now subtracts the reply arms); thrown errors reply `ERROR`.
- Synchronous handlers reply in the same tick (no microtask deferral).

### TIMED protocol

- New `ProtocolModifier.TIMED` envelope bit: rooms that called `defineInput()` prepend server-time + per-recipient last-input-ack timestamps to `ROOM_STATE` / `ROOM_STATE_PATCH`, giving the SDK RTT / server-clock / offset estimation with no application-level schema cooperation.

### Performance

- `broadcast(..., { afterNextPatch: true })` no longer keeps a per-client queue: non-timed rooms fan out one shared buffer right after the patch; timed rooms stage per-client frames flushed via a dirty list (no full client scan per patch).

### Security

- better-call's `/api/reference` OpenAPI page is **disabled by default** — it dumps the full API surface unauthenticated. Opt back in by passing `openapi` to `createRouter(endpoints, config)`, optionally guarded with the `basicAuth()` middleware.

### Other

- New: `clients.get(sessionId)` — canonical O(1) session lookup, mirroring `inputs.get(sessionId)`. `clients.getById()` is deprecated.
- New exports: `Rewind` / `RewindView` / `RewindOptions` / `RewindMode`, `StepContext` / `FixedTimestepCallback` / `SimulationCallback`, `TimestepException`, input types (`DefineInputOptions`, `InputAPI`, `InputAccessor`, `ConsumeOptions`, `IdleInput`, `SanitizeInput`, …), `MessageContext` / `Rejection` / `Resolution` / `ExtractResponseType` / `ExtractRejectReason`, `ProtocolModifier`, and `enqueueClientRaw` (raw-send queueing centralized here; used by the 0.18.1 transports).
- Fix: `OnMessageException` now carries the correct `type` / `payload` across all dispatch paths.
- Require `@colyseus/schema` `^5.0.8` — monotonic refIds + `decodeResync` for the SDK's reconnect resync.

## 0.18.0

### Experimental: typed binary client→server input

> **Status: experimental.** API surface and wire format may change before 0.18 stable. Feedback welcome.

- New: `Room.defineInput(InputClass, opts?)` — declare the per-client input schema. Returns a callable accessor; assign it to the room's `input` field. `opts` accepts `{ seqField?, bufferMaxSize? }` (defaults: `seqField: "seq"`, `bufferMaxSize: 32`). The framework allocates one input instance + `InputDecoder` per joining client and dedupes redundant unreliable frames via `seqField` when present.
- New: `room.input(sessionId)` returns a per-client `InputAccessor` with:
  - `.latest` — bound schema instance, mutated in place by the decoder (cheapest read)
  - `.at(seq)` — buffered snapshot whose `[seqField]` matches `seq` (rollback / lockstep)
  - `.drain()` / `.peek()` — buffered snapshots oldest → newest
  - `.size` / `.clear()`
  - Returns a frozen no-op accessor for unknown sessionIds and for rooms that didn't call `defineInput()`.
- New: `Room.setTickedSimulation(callback, delay?, startTick?)` — fixed-rate simulation that passes `(tick, deltaTime)` to the callback.
- New: `room.tick` — current simulation tick getter (incremented after each `setTickedSimulation` callback returns). **Breaking:** subclasses with a user-defined `tick()` method must rename to avoid the accessor/method override clash.
- New: `Protocol.ROOM_INPUT_RELIABLE` and `Protocol.ROOM_INPUT_UNRELIABLE` wire bytes routed to the per-client `InputDecoder`. Unreliable mode supports framed ring redundancy.
- New: `ClientArray.getById(sessionId)` — O(1) lookup for the per-tick hot path. Existing mutating methods (`push` / `splice` / `pop` / `shift` / `unshift` / `delete`) keep the secondary index in sync.
- Handshake: when `defineInput()` was called, the JOIN_ROOM payload now carries the input schema's `Reflection.encode(...)` bytes as a tagged section (`HandshakeSection.INPUT_REFLECTION`). Cached once per input ctor via a module-level `WeakMap`.
- Generics on the input feature are intentionally unconstrained (`new () => any`, no `extends Schema`) so user input classes from a different copy of `@colyseus/schema` (multi-version installs) still type-check.

### Other

- Bump `@colyseus/schema` to `^5.0.3` (required for input-reflection auto-discovery on the SDK side via `Reflection.makeEncodable`).
- Remove deprecated `Client#id` property. Use `Client#sessionId` instead.
## 0.17.46

- Fix crash on `listen()` when using Express v4 with an app that has no routes registered. Detecting whether the app already handles `/` read `app._router` and fell back to `app.router` — but on Express v4 `_router` is only created once the first route/middleware is registered, and reading `app.router` throws `'app.router' is deprecated!`. Registering any route (e.g. `app.use("/", ...)`) masked it, which is why it only surfaced on an otherwise empty `app.config.ts`. Express v5 was unaffected. (thanks m.ilan on Discord for reporting)
- Root route detection no longer reports "a root route exists" when the Express app exposes no router stack, which would have suppressed the default `Colyseus <version>` response on `/`.

## 0.17.45

- Fix published type declarations for strict TypeScript consumers (`strict: true` + `skipLibCheck: false` under NodeNext resolution): `RoomExceptions` no longer applies `Parameters<>` to the optional lifecycle hooks, and `LocalPresence.subscriptions` no longer leaks an inferred `EventEmitter<[never]>` type that rejected every `.on()`/`.emit()` call. (thanks @Hoodgail for the fix - https://github.com/colyseus/colyseus/pull/947)
- Type-level: the `room()` helper generic is now constrained to `RoomOptions`, matching the existing `Room<T>` class constraint. Explicit type arguments incompatible with `RoomOptions` (already rejected by `Room<T>`) now error at the call site.
- Add a compile-only regression test (`pnpm --filter @colyseus/core test`) that type-checks the built declarations as a strict NodeNext consumer.

## 0.17.44

- Add `Server.serverless()`: prepares matchmaking + HTTP routes and returns the underlying `http.Server` **without** binding to a port — for serverless platforms that consume an exported server instead of a listening one (e.g. Vercel, whose Express/Hono WebSocket examples use `export default server`). Calling `listen()` on those platforms selects their "captured server" path, which does not invoke Express-style app handlers. Pass an `http.Server` to the transport so it can be exported:
  ```ts
  import { createServer } from "node:http";
  const httpServer = createServer();
  const gameServer = new Server({
    transport: new WebSocketTransport({ server: httpServer }),
    express: (app) => { app.get("/hello", (req, res) => res.json({ ok: true })); },
  });
  gameServer.define("my_room", MyRoom);
  export default await gameServer.serverless(); // no listen()
  ```
  (On Vercel, also set `package.json` `"main"` to the entrypoint file.)
- `serverless()` pre-reads request bodies into `req.body` so matchmaking `POST`s work when the server is consumed via `export default` (the router otherwise reads from a lazy request stream that does not drain in that mode). Added `prereadRequestBodies()` to `router/node.ts`.
- Internal: `listen()` and `serverless()` now share a private `bindRoutes()` helper (set transport + bind matchmaking routes). `listen()` behavior is unchanged.

## 0.17.43

- Fix `defineServer()` + `server.listen()` not configuring `RedisDriver` / `RedisPresence` on Colyseus Cloud. The `Server` constructor was pre-instantiating `LocalPresence` / `LocalDriver`, shadowing the cloud auto-detection in `matchMaker.setup()` (`utils/Env.ts`). Now passes `options.presence` / `options.driver` through as-is so `getDefaultPresence` / `getDefaultDriver` can pick Redis when running on Cloud.
- `Env.ts` `getDefaultPresence` / `getDefaultDriver` now gate Redis selection on `os.cpus().length > 1 || REDIS_URI`, matching the existing behavior in `@colyseus/tools`. Single-CPU Cloud instances without `REDIS_URI` keep using Local.
- Guard `Server.gracefullyShutdown()` against `presence` / `driver` being unset during the brief window before `matchMaker.setup()` resolves (relevant when setup is slow, e.g. Redis client connecting).

## 0.17.42

- `defineServer()` / `new Server()`: `express` callback can now return a `Promise<void>`, and is awaited before the transport is marked ready. This lets async setup inside the callback (e.g. `await apolloServer.start()`) complete before any request is served.

## 0.17.41

- Export `registerRoomDefinitions`, `unregisterRoomDefinitions`, `RoomDefinitions`, and `createNodeMatchmakingMiddleware` from `@colyseus/core` (used by `colyseus/vite` plugin).
- Silence expected `ServerError("disconnecting")` in default `onBeforeShutdown`.

### DevMode: 

- fix `gracefullyShutdown` ordering — reject pending `allowReconnection()` deferreds before caching room state, so `onLeave()` cleanup runs first and the cached state doesn't contain stale player data.
- fix reconnection path seat cleanup — delete `_reservedSeats` and `_reconnections` entries after successful reconnection in `_onJoin`, preventing stale seats from blocking room disposal.
- `_reserveSeat` timeout now calls `onLeave()` for clients that fail to reconnect, cleaning up stale player state.
- cache and restore the encoder's `nextRefId` across HMR cycles, ensuring Schema refIds increase monotonically and preventing client-side decoder refId collisions.
- skip restoring reserved seats without a `reconnectionToken` (stale `allowReconnection` from page refresh) to prevent orphaned seats blocking room disposal.
- use `recreatedRoom.seatReservationTimeout` instead of hardcoded 20s in `reloadFromCache`.

## 0.17.40

- Fix endpoints with query params returning 404 when Express app is present. `bindRouterToTransport` was passing `req.url` (including query string) to `router.findRoute()`, causing route mismatches. (thanks @thedomeffm for reporting - https://github.com/colyseus/colyseus/issues/930)
- Internal `onDrop`/`onLeave` errors (e.g. "not joined", "disconnecting", "promise rejected") are no longer logged to stderr. They are now only logged when `DEBUG=colyseus:errors` is enabled.

## 0.17.39

- Introduce `isStandaloneMatchMaker` option for `defineServer()`. When enabled, the current process will not spawn rooms and will only be responsible for matchmaking.

## 0.17.38

- Make `zod` an optional peer dependency

## 0.17.37

- `SchemaSerializer`: fix clearing "full encode" cache when state is mutated while no clients are connected (reported by @krabas https://github.com/colyseus/colyseus/issues/917)

## 0.17.36

- Allow to provide `server` with Express app bound as argument for `WebSocketTransport`, while keeping `better-call` + Express stacks working.
- Fix `Error: 'app.router' is deprecated!` error when not providing `"express"` key to `defineServer()`

## 0.17.35

- Bun: Fix `dynamicImport` utility method to prevent dual-loading of CJS + ESM modules in Bun, causing "seat reservation" errors.

## 0.17.34

- Fix express and auth routes hanging. Use `@colyseus/better-auth` version that exposes `.findRoute()`.

## 0.17.33

- Fix order of route processing. Process custom routes first. This prevents conflict with eager Express routes (e.g. `app.use("/", serveIndex(...), express.static(...))`).

