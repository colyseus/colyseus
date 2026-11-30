import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * `uwebsockets-express` is an optional peer dependency. Importing the transport
 * must not eagerly load it (which would trigger an unhandled rejection when
 * missing), and concurrent `getExpressApp()` calls must share one Express app.
 */
describe("optional uwebsockets-express", () => {
  afterEach(() => {
    vi.doUnmock("uwebsockets-express");
    vi.resetModules();
  });

  it("does not import uwebsockets-express at module load", async () => {
    vi.resetModules();
    const factory = vi.fn(() => {
      throw Object.assign(
        new Error("Cannot find package 'uwebsockets-express'"),
        { code: "ERR_MODULE_NOT_FOUND" },
      );
    });
    vi.doMock("uwebsockets-express", factory);

    await import("../src/index.ts");
    await vi.dynamicImportSettled();

    expect(factory).not.toHaveBeenCalled();
  });

  it("returns the same Express app across concurrent getExpressApp() calls", async () => {
    vi.resetModules();
    const { uWebSocketsTransport } = await import("../src/index.ts");
    const transport = new uWebSocketsTransport();

    const [first, second] = await Promise.all([
      transport.getExpressApp(),
      transport.getExpressApp(),
    ]);

    expect(first).toBe(second);
    expect(transport.getExpressApp()).toBe(first);
  });
});
