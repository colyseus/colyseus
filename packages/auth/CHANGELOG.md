# Changelog

## 0.17.11

- Hardened `/auth/register` and the reset-password and OAuth result pages. Thanks Madhava (Qedix)!

## 0.17.10

- Hardened password-reset and email-confirmation tokens. Links sent before upgrading stop working, and confirmation links now expire after 7 days. If you build these links yourself, sign them with the new `JWT.signFor()` / `JWT.verifyFor()`. Thanks @orshih6!

## 0.17.9

- Fix null handling for `onFindUserByEmail` return value in `/login` and `/register` routes. Previously, a `null` return was silently converted to `{}` via `Object.assign`, masking the missing user. (https://github.com/colyseus/colyseus/pull/922, thanks @JoaoCnh)

## 0.17.8

- Fix dynamic 'origin' detection during OAuth. Before this change you were required to manually set `auth.oauth.defaults.origin` per environment for some OAuth providers (e.g. `twitch`). Now the `origin` can be auto-detected.

## 0.17.7

- Fix Express origin/backend_url detector utility for OAuth.

