import * as internal from '@colyseus/core/internal';
import * as thisModule from './index.ts';

export { WebSocketClient } from './WebSocketClient.ts';
export { WebSocketTransport, type TransportOptions } from './WebSocketTransport.ts';

// core's default transport. `?.`: older versions of core look for this package themselves
internal.provideModule?.('@colyseus/ws-transport', thisModule);
