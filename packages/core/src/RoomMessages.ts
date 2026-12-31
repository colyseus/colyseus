import { decode, type Iterator } from '@colyseus/schema';
import { unpack } from 'msgpackr';

import { CloseCode, ErrorCode, Protocol, ResponseStatus, type MessageContext } from '@colyseus/shared-types';
import { getMessageBytes } from './Protocol.ts';
import { createNanoEvents } from './utils/nanoevents.ts';
import { standardValidate, ValidationError, type StandardSchemaV1 } from './utils/StandardSchema.ts';
import { isDevMode } from './utils/DevMode.ts';
import { debugMessage, debugAndPrintError, debugError } from './Debug.ts';
import { logger } from './Logger.ts';
import { OnMessageException } from './errors/RoomExceptions.ts';
import { ClientState, type Client, type ClientPrivate } from './Transport.ts';
import type { Room } from './Room.ts';

/** Normalize a thrown value into the `{ name, message, code? }` shape echoed in a
 *  ROOM_RESPONSE error reply. */
function toResponseError(e: any): { name: string; message: string; code?: any } {
  if (e instanceof Error) {
    const code = (e as any).code;
    return (code !== undefined)
      ? { name: e.name, message: e.message, code }
      : { name: e.name, message: e.message };
  }
  return { name: "Error", message: String(e) };
}

// The handler's terminal action — NOT the wire ResponseStatus: `none` and
// `resolved` both reply OK (plain return value vs `ctx.resolve(value)`), a
// distinction a single OK can't carry; ERROR is never a handler decision
// (thrown/no-handler). Projected onto ResponseStatus once, in onRequest's reply.
const OUTCOME_NONE = 0, OUTCOME_REJECTED = 1, OUTCOME_RESOLVED = 2;

/**
 * Runtime {@link MessageContext} for a {@link Protocol.ROOM_REQUEST} dispatch.
 * `reject`/`resolve` record the decision on the ctx; `onRequest` reads it after the
 * handler returns, so a bare side-effecting call works as well as `return
 * ctx.reject(r)` (the branded return is compile-time only — the runtime return is
 * unused).
 */
class DispatchContext implements MessageContext {
  readonly id: number | undefined;
  _outcome = OUTCOME_NONE;
  _reason: any = undefined;
  _value: any = undefined;

  constructor(id: number | undefined) {
    this.id = id;
  }

  reject(reason?: any): any {
    this._outcome = OUTCOME_REJECTED;
    this._reason = reason;
    return undefined;
  }

  resolve(value?: any): any {
    this._outcome = OUTCOME_RESOLVED;
    this._value = value;
    return undefined;
  }
}

/** Shared no-op context for fire-and-forget `ROOM_DATA` (no reply channel, so
 *  `reject`/`resolve` go nowhere). `id` is `undefined`; zero per-message allocation. */
const SEND_CONTEXT: MessageContext = Object.freeze({
  id: undefined,
  reject: () => undefined as any,
  resolve: () => undefined as any,
});

/**
 * Per-room message-routing layer, owned by {@link Room}. Owns the user-message
 * handler registry (`onMessage`/`onMessageBytes` + per-type validators) and
 * decodes/dispatches the user-message wire frames (ROOM_DATA / ROOM_REQUEST /
 * ROOM_DATA_BYTES). Room's `_onMessage` keeps the protocol/lifecycle frames
 * (JOIN/PING/LEAVE/input) and calls one of these per frame, preserving the
 * original dispatch order. Reads back into its Room only for `onUncaughtException`
 * (handler wrapping), `onUnhandledMessage` and `roomId`/`roomName` (logging).
 *
 * @internal
 */
export class RoomMessages {
  private room: Room<any>;

  /** Handler registry (nanoevents). Public so Room can re-expose it as
   *  `onMessageEvents` for @colyseus/playground introspection and
   *  @colyseus/testing handler-swapping. */
  events = createNanoEvents();

  /** Per-type StandardSchema validators. Public for the same reason as
   *  {@link events} (`onMessageValidators`). */
  // null-prototype: keyed by client-supplied message type (colyseus/colyseus#951)
  validators: { [type: string]: StandardSchemaV1 } = Object.create(null);

  constructor(room: Room<any>) {
    this.room = room;
  }

  /**
   * Register a handler (body of {@link Room.onMessage}). Wraps the callback via
   * the room's `onUncaughtException` when set, stores the validator, and returns
   * the unbind closure.
   */
  on(
    _messageType: '*' | string | number,
    _validationSchema: StandardSchemaV1 | ((...args: any[]) => void),
    _callback?: (...args: any[]) => void,
  ): () => void {
    const messageType = _messageType.toString();

    const validationSchema = (typeof _callback === 'function')
      ? _validationSchema as StandardSchemaV1
      : undefined;

    const callback = (validationSchema === undefined)
      ? _validationSchema as (...args: any[]) => void
      : _callback;

    const removeListener = this.events.on(messageType, (this.room.onUncaughtException !== undefined)
      ? this.#wrapMessageHandler(callback, _messageType)
      : callback);

    if (validationSchema !== undefined) {
      this.validators[messageType] = validationSchema;
    }

    // returns a method to unbind the callback
    return () => {
      removeListener();
      if (this.events.events[messageType].length === 0) {
        delete this.validators[messageType];
      }
    };
  }

  /**
   * Wrap a user message handler so a sync throw or async rejection is reported to
   * `room.onUncaughtException` as an {@link OnMessageException} carrying the correct
   * `client` / `payload` / `type`. The handler is invoked with a different argument
   * shape per dispatch path, so those fields are normalized here rather than relying
   * on positional forwarding (which silently mis-mapped `type` once a context arg was
   * added — see ROOM_DATA/ROOM_REQUEST passing `SEND_CONTEXT`/`ctx`):
   *
   *   - typed handler (DATA / REQUEST / BYTES): `(client, payload, ctx?)` → `type` is
   *     the registered `_messageType`.
   *   - wildcard `'*'` handler:                 `(client, type, payload)` → `type` is
   *     the received message type.
   *
   * The error is swallowed (never rethrown) so a faulty handler can't break dispatch;
   * the handler's return value (or promise) is passed through for the REQUEST path.
   */
  #wrapMessageHandler(callback: (...args: any[]) => any, registeredType: '*' | string | number) {
    const onError = this.room.onUncaughtException!.bind(this.room);
    const isWildcard = (registeredType === '*');

    return (...args: any[]): any => {
      const report = (e: Error) => onError(
        new OnMessageException(
          e, e.message,
          args[0],                                  // client
          isWildcard ? args[2] : args[1],           // payload
          isWildcard ? args[1] : registeredType,    // type
        ),
        'onMessage',
      );

      try {
        const result = callback(...args);
        return (typeof result?.catch === 'function') ? result.catch(report) : result;
      } catch (e: any) {
        report(e);
      }
    };
  }

  /** Dispatch a `ROOM_DATA` frame: decode type + msgpack payload, validate, emit. */
  onData(client: Client & ClientPrivate, buffer: Buffer, it: Iterator): void {
    const messageType = (decode.stringCheck(buffer, it))
      ? decode.string(buffer, it)
      : decode.number(buffer, it);

    let message;
    try {
      message = (buffer.byteLength > it.offset)
        ? unpack(buffer.subarray(it.offset, buffer.byteLength))
        : undefined;
      debugMessage("received: '%s' -> %j (roomId: %s)", messageType, message, this.room.roomId);

      // custom message validation
      if (this.validators[messageType] !== undefined) {
        message = standardValidate(this.validators[messageType], message);
      }

    } catch (e: any) {
      debugAndPrintError(e);
      this.#disconnect(client);
      return;
    }

    if (this.events.events[messageType]) {
      this.#dispatch(this.events.events[messageType], client, message, SEND_CONTEXT);

    } else if (this.events.events['*']) {
      this.#dispatch(this.events.events['*'], client, messageType, message);

    } else {
      this.#noHandler(client, messageType, message);
    }
  }

  /**
   * Call the handlers of a fire-and-forget frame. With no reply to carry an error
   * and nothing above this to catch one, a throw would reach the socket's event
   * listener and shut the process down, along with every other room in it. So
   * errors are logged, and the remaining handlers still run. Handlers wrapped for
   * `onUncaughtException` report their own errors and never throw here.
   */
  #dispatch(handlers: Array<(...args: any[]) => any>, ...args: any[]): void {
    for (let i = 0, length = handlers.length; i < length; i++) {
      try {
        const result = handlers[i](...args);
        if (typeof result?.catch === 'function') {
          result.catch(debugAndPrintError);
        }
      } catch (e: any) {
        debugAndPrintError(e);
      }
    }
  }

  /** Dispatch a `ROOM_REQUEST` frame: same handlers as ROOM_DATA, but the client
   *  opted into a reply, so echo the `requestId` with the outcome. The handler's
   *  reply is decided by what it returns / does to `ctx`: `ctx.reject(reason)` →
   *  `REJECTED(reason)`, `ctx.resolve(value)` → `OK(value)`, a thrown error or
   *  missing handler → `ERROR`, else `OK(return)`. */
  onRequest(client: Client & ClientPrivate, buffer: Buffer, it: Iterator): void {
    const requestId = decode.number(buffer, it);

    const messageType = (decode.stringCheck(buffer, it))
      ? decode.string(buffer, it)
      : decode.number(buffer, it);

    let message;
    try {
      message = (buffer.byteLength > it.offset)
        ? unpack(buffer.subarray(it.offset, buffer.byteLength))
        : undefined;
      debugMessage("request #%d: '%s' -> %j (roomId: %s)", requestId, messageType, message, this.room.roomId);

    } catch (e: any) {
      debugAndPrintError(e);
      this.#disconnect(client);
      return;
    }

    try {
      // custom message validation (shared with the ROOM_DATA path)
      if (this.validators[messageType] !== undefined) {
        message = standardValidate(this.validators[messageType], message);
      }

    } catch (e: any) {
      // Reply with an error so the caller's pending request resolves instead of timing out.
      (e instanceof ValidationError ? debugError : debugAndPrintError)(e); // the reply says what's invalid
      this.#replyToRequest(client, requestId, ResponseStatus.ERROR, toResponseError(e));
      return;
    }

    // Answered by the FIRST handler registered for the type (emit would discard
    // returns); wildcard handlers have no response contract, so they're ineligible.
    const handler = this.events.events[messageType as string]?.[0];

    if (handler === undefined) {
      // no warning without the hook: the client already gets an explicit error
      if (this.room.onUnhandledMessage !== undefined) {
        this.#reportUnhandled(client, messageType, message);
      }
      this.#replyToRequest(client, requestId, ResponseStatus.ERROR, {
        name: "no_handler",
        message: `room "${this.room.roomName}" has no onMessage("${messageType}") handler to answer this request.`,
      });
      return;
    }

    const ctx = new DispatchContext(requestId);

    // Sync handlers reply in this tick with no promise machinery; only a thenable
    // return defers to the microtask queue. A sync throw (unwrapped handler) and an
    // async rejection both fall to the ERROR reply. With onUncaughtException set the
    // handler is wrapped (swallows its own errors), so it never throws / its promise
    // resolves undefined, and the error reports there.
    let response: any;
    try {
      response = handler(client, message, ctx);
      if (response !== null && typeof response === 'object' && typeof response.then === 'function') {
        response.then(
          (resolved: any) => this.#finalizeRequest(client, requestId, ctx, resolved),
          (e: any) => {
            debugAndPrintError(e);
            this.#replyToRequest(client, requestId, ResponseStatus.ERROR, toResponseError(e));
          },
        );
        return;
      }
    } catch (e: any) {
      debugAndPrintError(e);
      this.#replyToRequest(client, requestId, ResponseStatus.ERROR, toResponseError(e));
      return;
    }

    this.#finalizeRequest(client, requestId, ctx, response);
  }

  /** Finalize a request: project the handler's outcome onto a ROOM_RESPONSE reply —
   *  `ctx.reject` → REJECTED(reason), `ctx.resolve(value)` → OK(value), else OK(return). */
  #finalizeRequest(client: Client, requestId: number, ctx: DispatchContext, response: any): void {
    if (ctx._outcome === OUTCOME_REJECTED) {
      this.#replyToRequest(client, requestId, ResponseStatus.REJECTED, ctx._reason);
    } else if (ctx._outcome === OUTCOME_RESOLVED) {
      this.#replyToRequest(client, requestId, ResponseStatus.OK, ctx._value);
    } else {
      this.#replyToRequest(client, requestId, ResponseStatus.OK, response);
    }
  }

  /** Dispatch a `ROOM_DATA_BYTES` frame: raw bytes routed to `_$b`-prefixed handlers. */
  onDataBytes(client: Client & ClientPrivate, buffer: Buffer, it: Iterator): void {
    const messageType = (decode.stringCheck(buffer, it))
      ? decode.string(buffer, it)
      : decode.number(buffer, it);

    let message: any = buffer.subarray(it.offset, buffer.byteLength);
    debugMessage("received: '%s' -> %j (roomId: %s)", messageType, message, this.room.roomId);

    const bytesMessageType = `_$b${messageType}`;

    // custom message validation
    try {
      if (this.validators[bytesMessageType] !== undefined) {
        message = standardValidate(this.validators[bytesMessageType], message);
      }
    } catch (e: any) {
      debugAndPrintError(e);
      this.#disconnect(client);
      return;
    }

    if (this.events.events[bytesMessageType]) {
      this.#dispatch(this.events.events[bytesMessageType], client, message);

    } else if (this.events.events['*']) {
      this.#dispatch(this.events.events['*'], client, messageType, message);

    } else {
      this.#noHandler(client, messageType, message);
    }
  }

  /** Emit a ROOM_RESPONSE reply immediately. */
  #replyToRequest(client: Client, requestId: number, status: ResponseStatus, payload?: any): void {
    debugMessage("response #%d: status=%d -> %j (roomId: %s)", requestId, status, payload, this.room.roomId);
    client.enqueueRaw(getMessageBytes[Protocol.ROOM_RESPONSE](requestId, status, payload));
  }

  /** No handler for the type: error the client in dev, drop it in production. */
  #noHandler(client: Client, messageType: string | number, message: unknown): void {
    const errorMessage = `room onMessage for "${messageType}" not registered.`;

    if (this.room.onUnhandledMessage !== undefined) {
      this.#reportUnhandled(client, messageType, message);

    } else {
      logger.warn(`room "${this.room.roomName}" (roomId: ${this.room.roomId}): client '${client.sessionId}' sent "${messageType}", which has no onMessage() handler. ${(isDevMode)
        ? "Replied with an INVALID_PAYLOAD error (outside devMode, the client is disconnected)."
        : "Disconnecting the client."}`);
    }

    if (isDevMode) {
      client.error(ErrorCode.INVALID_PAYLOAD, errorMessage);
    } else {
      this.#disconnect(client, errorMessage);
    }
  }

  /** Disconnect a client because of a message it sent. */
  #disconnect(client: Client, reason?: string): void {
    // frames already received still arrive after leave(); Room#_onMessage skips them
    client.state = ClientState.LEAVING;
    client.leave(CloseCode.WITH_ERROR, reason);
  }

  /** Call `room.onUnhandledMessage`. A throw or rejection goes to
   *  `onUncaughtException` when set, or is logged; it never stops the default. */
  #reportUnhandled(client: Client, messageType: string | number, message: unknown): void {
    const report = (e: any) => {
      if (this.room.onUncaughtException !== undefined) {
        this.room.onUncaughtException(new OnMessageException<Room<any>, any>(e, e?.message, client, message, messageType), 'onMessage');
      } else {
        debugAndPrintError(e);
      }
    };

    try {
      const result = this.room.onUnhandledMessage!(client, messageType, message) as any;
      if (typeof result?.catch === 'function') {
        result.catch(report);
      }
    } catch (e: any) {
      report(e);
    }
  }
}
