# Changelog

## 0.18.2

- Fix the tunnel going down for everyone when a player joined over WebTransport from a browser that sends many headers. On macOS and Linux for now; Windows keeps the previous tunnel agent.
- When the tunnel agent crashes, `colyseus-tunnel` and `vite dev` say why before they stop sharing.

## 0.18.1

- Downloads through a tunnel are several times faster on a fast connection: 88 Mbit/s where it was 15, over a 100 Mbit/s link. On macOS and Linux for now; Windows keeps the previous tunnel agent.

## 0.18.0

- First release: share a local server on `https://<name>.play.colyseus.dev`, from `vite dev` (`s` + enter), `npx colyseus-tunnel` or `openTunnel()`. Runs on macOS, Linux and Windows.
