# Changelog

## 0.18.7

- In pnpm workspaces, `@colyseus/core` 0.18.32 and later need this version to find their default transport.
- In production, WebSocket errors caused by a client, such as a message over `maxPayload`, are now only logged with `DEBUG=colyseus:errors`. Thanks @Zesuperaker!

## 0.18.6

- Hardened how WebSocket upgrade requests are handled. Thanks @Zesuperaker!

## 0.18.5

- Supports `room.autoBatchMessages` and `room.batchMessages()` from `@colyseus/core` 0.18.28, which send a tick's messages to each client in one write instead of one per message. Nothing changes with an older `@colyseus/core`. [#995](https://github.com/colyseus/colyseus/pull/995)

## 0.18.4

- npm and pnpm now install `express` along with this package. It was declared optional, but the transport can't load without it, so a setup that didn't already have `express` crashed at startup with `Cannot find package 'express'`.

## 0.18.3

- `require()` of this package now resolves to the same ESM build `import` gets, so a process that uses both no longer loads two copies. [#979](https://github.com/colyseus/colyseus/issues/979)

## 0.18.2

- New `beforeUpgrade` option: called before the WebSocket handshake with the incoming `Request` and the same read-only context `onAuth()` receives. Return a `Response` to answer the request instead of upgrading it. Requires `@colyseus/core` 0.18.5.

## 0.18.1

- Internal: `enqueueRaw()` now delegates to `enqueueClientRaw()` from `@colyseus/core`, which centralizes join-time message buffering and `afterNextPatch` routing; the per-client `_afterNextPatchQueue` field is gone. Requires `@colyseus/core` 0.18.1.

## 0.17.13

- Use `MAY_TRY_RECONNECT` close code (instead of `FAILED_TO_RECONNECT`) in devMode when a reconnection token is present but the seat hasn't been reserved yet. This allows the SDK to retry during the brief HMR reload window.

## 0.17.12

- Add `attachToServer()` method and `AttachToServerOptions` for sharing an external HTTP server (e.g. Vite's dev server) instead of creating a dedicated one.
- Add `noServer` support in constructor to allow deferred attachment via `attachToServer()`.
- Add `shouldShutdownServer` flag to prevent closing shared HTTP servers on `shutdown()`.
- Start heartbeat ping immediately when attaching to an already-listening server.

## 0.17.11

- Defensive check for enqueuing messages after client has already joined (#927)

## 0.17.10

- Enqueue messages sent during `onReconnect()`, ensuring they arrive after the client completes the reconnection handshake.

## 0.17.8

- Initial changelog entry

