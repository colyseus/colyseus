import assert from "assert";

import { PRESENCE_IMPLEMENTATIONS } from "./utils/index.ts";
import { subscribeIPC, requestFromIPC, ServerError } from "@colyseus/core";
import { subscribeWithTimeout } from "@colyseus/core/IPC";

async function trackSentinelTimers(
  sentinelTimeout: number,
  fn: (activeTimers: Set<ReturnType<typeof setTimeout>>) => Promise<void>,
) {
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    const handle = origSetTimeout(...args);
    if (args[1] === sentinelTimeout) {
      activeTimers.add(handle);
    }
    return handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
    if (handle !== undefined) {
      activeTimers.delete(handle);
    }
    return origClearTimeout(handle);
  }) as typeof clearTimeout;

  try {
    await fn(activeTimers);
  } finally {
    for (const handle of activeTimers) {
      origClearTimeout(handle);
    }
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
}

describe("Inter-process Communication", () => {
  for (let i = 0; i < PRESENCE_IMPLEMENTATIONS.length; i++) {
    const presence = new PRESENCE_IMPLEMENTATIONS[i]();

    describe(`Using presence: ${presence.constructor.name}`, () => {

      it("#subscribeIPC / #publishIPC", async () => {
        await subscribeIPC(presence, "channel", (method, args) => {
          assert.equal("methodName", method);
          assert.deepEqual(["one", 2, { boolean: true }], args);
          return new Promise((resolve) => {
            setTimeout(() => resolve(["two", 3, { boolean: true }]), 100);
          });
        });

        await assert.doesNotReject(async () => {
          const response = await requestFromIPC(presence, "channel", "methodName", ["one", 2, { boolean: true }]);
          assert.deepEqual(["two", 3, { boolean: true }], response);
        });

      });

      it("#publishIPC should allow 'undefined' methodName", async () => {
        const channel = 'test-channel';

        subscribeIPC(presence, channel, (method, args) => {
          assert.equal(undefined, method);
          assert.deepEqual([true], args);
          return "hello!"
        });

        await assert.doesNotReject(async () => {
          const response = await requestFromIPC(presence, channel, undefined, [true]);
          assert.equal("hello!", response);
        });
      });

      it("IPC timeout error should be thrown", async () => {
        try {
          await requestFromIPC(presence, "nonexisting", "nonexisting", [])
          throw new Error("should have errored.");
        } catch (e: any) {
          assert.strictEqual(e.message, "ipc_timeout");
        }
      });

      it("should reject with error message", async () => {
        const channel = 'error-channel';

        subscribeIPC(presence, channel, (method, args) => {
          throw new Error("error message");
        });

        try {
          await requestFromIPC(presence, channel, "anything", []);
          assert.fail("should have errored.");

        } catch (e) {
          assert.ok(e instanceof Error);
          assert.strictEqual(e.message, "error message");
        }
      });

      it("should reject with plain error string", async () => {
        const channel = 'error-string-channel';

        await subscribeIPC(presence, channel, (method, args) => {
          throw "error message";
        });

        try {
          await requestFromIPC(presence, channel, "anything", []);
          assert.fail("should have errored.");

        } catch (e) {
          assert.ok(e instanceof Error);
          assert.strictEqual(e.message, "error message");
        }
      });

      it("ServerError: should reject containing error code", async () => {
        const channel = 'error-code';

        await subscribeIPC(presence, channel, (method, args) => {
          throw new ServerError(1000, "error message");
        });

        try {
          await requestFromIPC(presence, channel, "anything", []);
          assert.fail("should have errored.");

        } catch (e: any) {
          assert.ok(e instanceof ServerError);
          assert.strictEqual(e.message, "error message");
          assert.strictEqual(e.code, 1000);
        }
      });

      it("ServerError: async rejection should preserve error code", async () => {
        const channel = 'async-error-code';

        await subscribeIPC(presence, channel, async () => {
          throw new ServerError(4212, "invalid map");
        });

        try {
          await requestFromIPC(presence, channel, "anything", []);
          assert.fail("should have errored.");
        } catch (e: any) {
          assert.ok(e instanceof ServerError);
          assert.strictEqual(e.code, 4212);
          assert.strictEqual(e.message, "invalid map");
        }
      });

      it("async rejection should preserve JSON-shaped and empty error messages", async () => {
        const jsonChannel = 'async-json-message';
        await subscribeIPC(presence, jsonChannel, async (method) => {
          if (method === "number") {
            throw new Error("123");
          } else if (method === "spoofed") {
            throw new Error('{"code":999,"message":"fake"}');
          } else {
            throw new Error("");
          }
        });

        for (const [method, expected] of [
          ["number", "123"],
          ["spoofed", '{"code":999,"message":"fake"}'],
          ["empty", ""],
        ]) {
          try {
            await requestFromIPC(presence, jsonChannel, method, []);
            assert.fail("should have errored.");
          } catch (e: any) {
            assert.ok(e instanceof Error, `expected Error for ${method}, got ${typeof e}`);
            assert.strictEqual(e.message, expected);
            assert.strictEqual((e as any).code, undefined);
          }
        }
      });

      it("sync throw of null should reject cleanly without timing out", async () => {
        const channel = 'sync-null-error';

        await subscribeIPC(presence, channel, () => {
          throw null;
        });

        try {
          await requestFromIPC(presence, channel, "anything", [], 150);
          assert.fail("should have errored.");
        } catch (e: any) {
          assert.strictEqual(e, null);
        }
      });

      it("requestFromIPC should clear its timeout on synchronous reply", async () => {
        const channel = 'sync-no-timer-leak';
        await subscribeIPC(presence, channel, () => "ok");

        const sentinelTimeout = 54321;
        await trackSentinelTimers(sentinelTimeout, async (activeTimers) => {
          const response = await requestFromIPC(presence, channel, "ping", [], sentinelTimeout);
          assert.strictEqual(response, "ok");
          assert.strictEqual(activeTimers.size, 0, "requestFromIPC leaked an uncancelled timeout");
        });
      });

      it("subscribeWithTimeout should not unsubscribe other waiters on the same channel", async () => {
        const channel = 'shared-wait-channel';

        const first = subscribeWithTimeout(presence, channel, 40);
        const second = subscribeWithTimeout(presence, channel, 2000);

        await assert.rejects(first, /timeout/);

        // Publish after the first waiter timed out: the second waiter must still receive it
        presence.publish(channel, "room-123");
        assert.strictEqual(await second, "room-123");
      });

      it("should preserve error payloads across JSON-serialized presence transport", async () => {
        const jsonPresence = Object.create(presence);
        jsonPresence.publish = (topic: string, data: any) =>
          presence.publish(topic, JSON.parse(JSON.stringify(data === undefined ? false : data)));

        const channel = 'json-transport-errors';
        await subscribeIPC(jsonPresence, channel, async (method) => {
          if (method === "server-error") {
            throw new ServerError(4212, "invalid map");
          } else if (method === "zero-code") {
            throw new ServerError(0, "zero");
          } else if (method === "string-code") {
            throw Object.assign(new Error("missing"), { code: "ENOENT" });
          } else if (method === "spoofed-json") {
            throw new Error('{"code":999,"message":"fake"}');
          } else if (method === "plain-string") {
            throw "plain failure";
          } else {
            throw null;
          }
        });

        await assert.rejects(
          () => requestFromIPC(jsonPresence, channel, "server-error", []),
          (e: any) => e instanceof ServerError && e.code === 4212 && e.message === "invalid map",
        );
        await assert.rejects(
          () => requestFromIPC(jsonPresence, channel, "zero-code", []),
          (e: any) => e instanceof ServerError && e.code === 0 && e.message === "zero",
        );
        await assert.rejects(
          () => requestFromIPC(jsonPresence, channel, "string-code", []),
          (e: any) => e instanceof Error && !(e instanceof ServerError) && (e as any).code === "ENOENT" && e.message === "missing",
        );
        await assert.rejects(
          () => requestFromIPC(jsonPresence, channel, "spoofed-json", []),
          (e: any) => e instanceof Error && (e as any).code === undefined && e.message === '{"code":999,"message":"fake"}',
        );
        await assert.rejects(
          () => requestFromIPC(jsonPresence, channel, "plain-string", []),
          (e: any) => e instanceof Error && e.message === "plain failure",
        );
        try {
          await requestFromIPC(jsonPresence, channel, "null-error", []);
          assert.fail("should have errored.");
        } catch (e) {
          assert.strictEqual(e, null);
        }
      });

      it("should reject cleanly when coded error has non-stringifiable message", async () => {
        const channel = 'bad-message-tostring';
        await subscribeIPC(presence, channel, async () => {
          throw { code: 4212, message: { toString: 42 } };
        });

        await assert.rejects(
          () => requestFromIPC(presence, channel, "run", [], 300),
          (e: any) => e instanceof ServerError && e.code === 4212 && e.message === "[Unserializable error]",
        );
      });

      it("should reject cleanly when async handler throws circular null-prototype object", async () => {
        const channel = 'circular-null-proto';
        await subscribeIPC(presence, channel, async () => {
          const obj: any = Object.create(null);
          obj.self = obj;
          throw obj;
        });

        await assert.rejects(
          () => requestFromIPC(presence, channel, "run", [], 300),
          (e: any) => e instanceof Error && e.message === "[Unserializable error]",
        );
      });

      it("should reject as plain Error when error code is NaN", async () => {
        const channel = 'nan-error-code';
        await subscribeIPC(presence, channel, async () => {
          throw new ServerError(Number.NaN, "bad");
        });

        await assert.rejects(
          () => requestFromIPC(presence, channel, "run", [], 300),
          (e: any) => e instanceof Error && !(e instanceof ServerError) && (e as any).code === undefined && e.message === "bad",
        );
      });

      it("should reject cleanly when sync Error has a throwing message getter", async () => {
        const channel = 'throwing-message-getter';
        await subscribeIPC(presence, channel, () => {
          throw Object.defineProperty(new Error("bad"), "message", {
            get() { throw new Error("getter-message"); },
          });
        });

        await assert.rejects(
          () => requestFromIPC(presence, channel, "run", [], 300),
          (e: any) => e instanceof Error && e.message === "[Unserializable error]",
        );
      });

      it("should not await non-Promise reply objects with a .then property", async () => {
        const jsonPresence = Object.create(presence);
        jsonPresence.publish = (topic: string, data: any) =>
          presence.publish(topic, JSON.parse(JSON.stringify(data === undefined ? false : data)));

        let thenCalled = false;
        const channel = 'plain-then-object';
        await subscribeIPC(jsonPresence, channel, () => ({
          value: 42,
          then() {
            thenCalled = true;
            throw new Error("should not be awaited");
          },
        }));

        const response: any = await requestFromIPC(jsonPresence, channel, "get", []);
        assert.strictEqual(thenCalled, false);
        assert.strictEqual(response.value, 42);
      });

      it("should reject cleanly without leaking timers when publish or subscribe fails", async () => {
        const sentinelTimeout = 54321;
        await trackSentinelTimers(sentinelTimeout, async (activeTimers) => {
          const failingPublish = Object.create(presence);
          failingPublish.publish = async () => { throw new Error("publish failed"); };
          await assert.rejects(
            () => requestFromIPC(failingPublish, "any", "ping", [], sentinelTimeout),
            /publish failed/,
          );
          assert.strictEqual(activeTimers.size, 0, "requestFromIPC leaked a timer after async publish failure");

          const syncFailingPublish = Object.create(presence);
          syncFailingPublish.publish = () => { throw new Error("sync publish failed"); };
          await assert.rejects(
            () => requestFromIPC(syncFailingPublish, "any", "ping", [], sentinelTimeout),
            /sync publish failed/,
          );
          assert.strictEqual(activeTimers.size, 0, "requestFromIPC leaked a timer after sync publish failure");

          const failingSubscribe = Object.create(presence);
          failingSubscribe.subscribe = async () => { throw new Error("subscribe failed"); };
          await assert.rejects(
            () => requestFromIPC(failingSubscribe, "any", "ping", [], sentinelTimeout),
            /subscribe failed/,
          );
          assert.strictEqual(activeTimers.size, 0, "requestFromIPC leaked a timer after async subscribe failure");

          await assert.rejects(
            () => subscribeWithTimeout(failingSubscribe, "any", sentinelTimeout),
            /subscribe failed/,
          );
          assert.strictEqual(activeTimers.size, 0, "subscribeWithTimeout leaked a timer after async subscribe failure");

          const syncFailingSubscribe = Object.create(presence);
          syncFailingSubscribe.subscribe = () => { throw new Error("sync subscribe failed"); };
          await assert.rejects(
            () => requestFromIPC(syncFailingSubscribe, "any", "ping", [], sentinelTimeout),
            /sync subscribe failed/,
          );
          assert.strictEqual(activeTimers.size, 0, "requestFromIPC leaked a timer after sync subscribe failure");

          await assert.rejects(
            () => subscribeWithTimeout(syncFailingSubscribe, "any", sentinelTimeout),
            /sync subscribe failed/,
          );
          assert.strictEqual(activeTimers.size, 0, "subscribeWithTimeout leaked a timer after sync subscribe failure");
        });
      });

    });
  }
});