# Changelog

## 0.18.8

- Fix `/auth/register` failing with `already_registered` when the client still holds the token of a registered account (0.18.7). It creates a new account, and only an anonymous account is upgraded in place.

## 0.18.7

- Hardened the anonymous-to-email upgrade: only an anonymous account can be upgraded, and registering with the token of an already registered account now fails with `already_registered`. Thanks Madhava (Qedix)!

## 0.18.6

- Hardened anonymous sign-in: `options` can no longer override the stored user's columns. Thanks @orshih6!

## 0.18.5

- Reloading server code under `colyseus/vite` no longer corrupts a file-backed PGlite database (lost rows, or duplicates under one primary key). `GameDatabase` instances on the same data dir now share one PGlite connection.

## 0.18.4

- `require()` of this package now resolves to the same ESM build `import` gets, so a process that uses both no longer loads two copies. [#979](https://github.com/colyseus/colyseus/issues/979)

## 0.18.3

- A missing `postgres` or `@electric-sql/pglite` driver now names the package to install, instead of Node's `ERR_MODULE_NOT_FOUND` pointing inside the build. The message also warns that `pg` (node-postgres) is a different package. [#965](https://github.com/colyseus/colyseus/issues/965)
- `new GameDatabase({ db })` now works under the default `migrations: "auto"` (it threw a `TypeError` before), accepts a node-postgres instance, and reads the dialect off the instance when you don't pass one.

## 0.18.2

- `migrations: "auto"` now applies the `UNIQUE` and `CHECK` constraints declared on a custom table, and creates its `index()` / `uniqueIndex()` definitions on every boot. They were previously ignored without an error, so a constraint you declared never existed in the database.
- The `tables.sqlite.*` / `tables.pg.*` factories accept a third argument for indexes and constraints, mirroring drizzle's own `sqliteTable()` / `pgTable()`:

```ts
const users = tables.sqlite.users("colyseus_users", {
    handle: text("handle"),
    handleLower: text("handle_lower"),
}, (t) => [
    uniqueIndex("users_handle_lower_idx").on(t.handleLower),
    check("users_handle_lower_chk", sql`${t.handleLower} = lower(${t.handle})`),
]);
```
