# Changelog

## 0.18.10

- The panel no longer fails to start when installed with pnpm's `hoist: false`.

## 0.18.9

- Signing in no longer briefly shows the dashboard with an incomplete sidebar before the page reloads.

## 0.18.8

- Hardened panel access: accounts without the `admin` or `mod` role can no longer sign in or read through the API, and a custom action without `roles` is limited to admins and mods. The room state editor also rejects unsafe paths. Thanks Madhava (Qedix)!

## 0.18.7

- Hardened admin sessions and password-reset links. Operators need to sign in again after upgrading. Requires `@colyseus/auth` 0.18.5. Thanks @orshih6!

## 0.18.6

- `require()` of this package now resolves to the same ESM build `import` gets, so a process that uses both no longer loads two copies. [#979](https://github.com/colyseus/colyseus/issues/979)

## 0.18.5

- Fix admin URLs two or more levels deep (`/admin/rooms/<id>`, `/admin/users/show/<id>`) rendering a blank page on direct load, refresh or bookmark.

## 0.18.4

- `admin()` now works under any express path mount: `app.use("/x", admin())` serves the UI at `/x/` with the API at `/x/admin-api`. Previously only a root mount (or `createRouter`) worked — sub-mounting rendered the UI but every API call 404'd. Reverse-proxy sub-paths are also supported via `X-Forwarded-Prefix`, and customizing `uiPath`/`apiPath` no longer breaks the prebuilt UI.

## 0.18.3

- The bare-path redirect (`/admin` → `/admin/`) is now a 302, so browsers no longer cache it permanently.

## 0.18.2

- Fix the published package shipping without its `build/` directory, so nothing it exported could be resolved. 0.18.0 and 0.18.1 are unusable.

- Node.js 22 is now the declared minimum (`engines`).
