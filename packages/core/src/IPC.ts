import { debugAndPrintError } from './Debug.ts';
import { ServerError } from './errors/ServerError.ts';
import { type Presence } from './presence/Presence.ts';
import { IpcProtocol } from './Protocol.ts';
import { generateId, REMOTE_ROOM_SHORT_TIMEOUT } from './utils/Utils.ts';

function safeToString(value: unknown): string {
  try {
    return String(value);
  } catch {
    return '[Unserializable error]';
  }
}

function safeLogError(e: any) {
  try {
    debugAndPrintError(e);
  } catch {}
}

function callSafely(fn: () => unknown) {
  try {
    Promise.resolve(fn()).catch(safeLogError);
  } catch (e: any) {
    safeLogError(e);
  }
}

function isValidErrorCode(code: unknown): boolean {
  return code != null && (typeof code !== 'number' || Number.isFinite(code));
}

function serializeIpcError(e: any): any {
  try {
    if (e !== null && typeof e === 'object') {
      const code = e.code;
      if (isValidErrorCode(code)) {
        try {
          return JSON.stringify({ code, message: e.message });
        } catch {
          return JSON.stringify({
            code: typeof code === 'number' || typeof code === 'string' ? code : safeToString(code),
            message: e.message != null ? safeToString(e.message) : undefined,
          });
        }
      }

      if (typeof e.message === 'string') {
        return JSON.stringify(e.message);
      }
    }

    if (e === undefined) {
      return undefined;
    }

    try {
      const serialized = JSON.stringify(e);
      return serialized !== undefined ? serialized : JSON.stringify(safeToString(e));
    } catch {
      return JSON.stringify(safeToString(e));
    }
  } catch {
    return JSON.stringify(safeToString(e));
  }
}

export async function requestFromIPC<T>(
  presence: Presence,
  publishToChannel: string,
  method: string | undefined,
  args: any[],
  rejectionTimeout: number = REMOTE_ROOM_SHORT_TIMEOUT,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let unsubscribeTimeout: NodeJS.Timeout | undefined;
    let settled = false;

    const requestId = generateId();
    const channel = `ipc:${requestId}`;

    const unsubscribe = () => {
      if (unsubscribeTimeout !== undefined) {
        clearTimeout(unsubscribeTimeout);
        unsubscribeTimeout = undefined;
      }
      callSafely(() => presence.unsubscribe(channel, onMessage));
    };

    const onError = (err: any) => {
      if (settled) { return; }
      settled = true;
      unsubscribe();
      reject(err);
    };

    const onMessage = (message: [IpcProtocol, any]) => {
      if (settled) { return; }

      const [code, data] = message;
      if (code !== IpcProtocol.SUCCESS && code !== IpcProtocol.ERROR) { return; }

      settled = true;
      unsubscribe();

      if (code === IpcProtocol.SUCCESS) {
        resolve(data);

      } else {
        try {
          let error: any = data;

          // parse error message + code
          if (typeof data === 'string') {
            try { error = JSON.parse(data); } catch (e) {}
          }

          // turn string message or { code, message } payload into an Error instance
          if (typeof error === 'string') {
            error = new Error(error);
          } else if (error !== null && typeof error === 'object' && isValidErrorCode(error.code)) {
            const message = typeof error.message === 'string'
              ? error.message
              : (error.message != null ? safeToString(error.message) : undefined);

            error = (typeof error.code === 'number')
              ? new ServerError(error.code, message)
              : Object.assign(new Error(message ?? ''), { code: error.code });
          }

          reject(error);
        } catch (err) {
          reject(err);
        }
      }
    };

    try {
      Promise.resolve(presence.subscribe(channel, onMessage)).then(() => {
        if (settled) { return; }

        // Arm timeout before publishing so a synchronous reply (e.g. LocalPresence)
        // clears it inside `unsubscribe()` instead of leaving a dangling timer.
        unsubscribeTimeout = setTimeout(() => {
          onError(new Error("ipc_timeout"));
        }, rejectionTimeout);

        return presence.publish(publishToChannel, [method, requestId, args]);
      }).catch(onError);
    } catch (err) {
      onError(err);
    }
  });
}

export async function subscribeIPC(
  presence: Presence,
  channel: string,
  replyCallback: (method: string, args: any[]) => any,
) {
  await presence.subscribe(channel, (message) => {
    const [method, requestId, args] = message;

    const reply = (code: IpcProtocol, data: any) => {
      callSafely(() => presence.publish(`ipc:${requestId}`, [code, data]));
    };

    // reply with method result
    let response: any;
    try {
      response = replyCallback(method, args);
    } catch (e: any) {
      safeLogError(e);
      return reply(IpcProtocol.ERROR, serializeIpcError(e));
    }

    if (!(response instanceof Promise)) {
      return reply(IpcProtocol.SUCCESS, response);
    }

    response.then(
      (result) => reply(IpcProtocol.SUCCESS, result),
      (e) => reply(IpcProtocol.ERROR, serializeIpcError(e)),
    );
  });
}

/**
 * Wait for a room creation notification via presence publish/subscribe
 */
export function subscribeWithTimeout(
  presence: Presence,
  channel: string,
  timeout: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let timeoutHandle: NodeJS.Timeout | undefined;
    let resolved = false;

    const onMessage = (roomId: string) => {
      if (resolved) return;
      resolved = true;
      unsubscribe();
      resolve(roomId);
    };

    const unsubscribe = () => {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
      }
      callSafely(() => presence.unsubscribe(channel, onMessage));
    };

    const onError = (err: any) => {
      if (resolved) return;
      resolved = true;
      unsubscribe();
      reject(err);
    };

    timeoutHandle = setTimeout(() => {
      onError(new Error("timeout"));
    }, timeout);

    try {
      Promise.resolve(presence.subscribe(channel, onMessage)).catch(onError);
    } catch (err) {
      onError(err);
    }
  });
}