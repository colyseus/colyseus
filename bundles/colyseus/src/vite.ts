/**
 * Colyseus Vite Plugin
 *
 * Integrates a Colyseus game server into Vite's dev server and build pipeline.
 *
 * ## Architecture
 *
 * Colyseus packages are externalized in the runner environment so they share
 * the same module instances — and therefore the same matchMaker singleton —
 * as the plugin process. This lets user code (monitor, playground, custom
 * middleware) access the real matchMaker with actual room data.
 *
 * In dev mode, defineServer() returns a Server that never boots itself: the
 * plugin manages the matchMaker lifecycle, transport, process signals and
 * HMR directly, while user code still gets the full Server API.
 *
 * On HMR:
 * 1. Re-import user module (defineServer returns a fresh Server)
 * 2. Swap router + express handlers, re-register room definitions
 * 3. matchMaker.hotReload() — cache rooms, dispose, restore
 */
import * as matchMaker from '@colyseus/core/MatchMaker';
import {
  setDevMode,
  createNodeMatchmakingMiddleware,
  dynamicImport,
  registerRoomDefinitions,
  unregisterRoomDefinitions,
  toNodeHandler,
  applySimulatedLatency,
  parseLatencyEnv,
  Server,
  type RoomDefinitions,
  type Transport,
} from '@colyseus/core';
import * as wsTransport from '@colyseus/ws-transport';
import { getTransport, setTransport } from '@colyseus/core/Transport';
import { prepareServices } from '@colyseus/core/internal';
import { registerGracefulShutdown } from '@colyseus/core/utils/Utils';
import type { DevEnvironment, Plugin } from 'vite';
import type { ModuleRunner } from 'vite/module-runner';
import { tunnelPlugin, type TunnelSetting } from './vite-tunnel.ts';

// ─── Virtual module IDs ───────────────────────────────────────────────

const VIRTUAL_SERVER_ENTRY = 'virtual:colyseus-server-entry';
const RESOLVED_VIRTUAL_SERVER_ENTRY = '\0' + VIRTUAL_SERVER_ENTRY;

// Module scope, not plugin scope: `process` listeners outlive both the plugin
// closure (a Vite restart builds a fresh one) and any single reloaded Server.
let currentServer: Server | undefined;
let shutdownRegistered = false;

function registerDevShutdownOnce() {
  if (shutdownRegistered) { return; }
  shutdownRegistered = true;
  registerGracefulShutdown((err) => currentServer?.gracefullyShutdown(true, err));
}

// ─── Options ──────────────────────────────────────────────────────────

export interface ColyseusViteOptions {
  serverEntry: string;
  port?: number;
  quiet?: boolean;
  /**
   * Serve the built client files via express.static() in the production
   * server entry. Adds a SPA fallback that serves index.html for
   * unmatched GET requests.
   *
   * Has no effect in dev mode (Vite serves the frontend).
   */
  serveClient?: boolean;
  loadWsTransport?: () => Promise<{
    WebSocketTransport: new (options?: any) => Transport & {
      attachToServer(server: any, options?: { filter?: (req: any) => boolean }): any;
    };
  }>;
  /**
   * HTTP server to attach the WebSocket transport to.
   *
   * Required when running Vite in middleware mode (`server.middlewareMode`),
   * where the HTTP server is owned by the parent process (e.g. Express).
   * In standalone Vite dev mode this is ignored — the plugin uses Vite's
   * own HTTP server.
   */
  httpServer?: import('http').Server;
  /**
   * Share the dev server on a public URL: press `s` + enter. The first time,
   * it logs in to Colyseus Cloud through the browser; then it prints
   * `https://<name>.play.colyseus.dev` and its QR code. Players get the
   * page, HMR and the game server. Needs `@colyseus/tunnel` installed.
   *
   * `{ name }` asks for that name. Without one, the edge picks a random name,
   * kept until Vite exits. `false` leaves the shortcut out.
   *
   * Through the tunnel, players get what `vite build` would ship: `public/`,
   * your pages and what they load, from `import`s to the assets beside them.
   * Other files in the project answer 404, and so does the server entry's
   * folder, so keep server-only code there; the client may still
   * `import type` from it. A file the page fetches at runtime belongs in
   * `public/`, as it would for a build.
   */
  tunnel?: TunnelSetting;
}

// ─── Internal types ───────────────────────────────────────────────────

type ServerModule = {
  server?: Server;
  rooms?: RoomDefinitions;
  default?: {
    server?: Server;
    rooms?: RoomDefinitions;
  };
};

// ─── Helpers ──────────────────────────────────────────────────────────

function getServerExport(mod: ServerModule): Server | undefined {
  // `Server.current` picks up an entry that built a server but didn't export it
  // under the name we look for — `const gameServer = defineServer(...)`, which
  // is how the non-Vite docs spell it.
  return mod.server || mod.default?.server || Server.current;
}

function getRoomsExport(mod: ServerModule): RoomDefinitions | undefined {
  return mod.rooms || mod.default?.rooms;
}

// ─── Virtual module generators ────────────────────────────────────────

/**
 * Production build entry — standalone server that imports the user's
 * server entry and calls `server.listen()`.
 */
export function createColyseusViteServerEntry(options: ColyseusViteOptions) {
  const port = options.port ?? 2567;

  const lines: string[] = [
    `import { Server, registerRoomDefinitions } from "colyseus";`,
  ];

  if (options.serveClient) {
    lines.push(
      `import express from "express";`,
      `import { fileURLToPath } from "url";`,
      `import { dirname, join } from "path";`,
      ``,
      `const __dirname = dirname(fileURLToPath(import.meta.url));`,
      `const clientDir = join(__dirname, "../client");`,
    );
  }

  lines.push(
    ``,
    `const entry = await import(${JSON.stringify(options.serverEntry)});`,
    `const server = entry.server ?? entry.default?.server;`,
    `const rooms = entry.rooms ?? entry.default?.rooms;`,
    ``,
    `if (server) {`,
  );

  // chained after the user's `express` callback (run by listen()), or the SPA
  // fallback would answer every GET route it registers
  if (options.serveClient) {
    lines.push(
      `  await server["_onTransportReady"];`,
      `  if (server.transport.getExpressApp) {`,
      `    const userExpress = server.options.express;`,
      `    server.options.express = async (app) => {`,
      `      await userExpress?.(app);`,
      `      app.use(express.static(clientDir));`,
      `      app.get("*all", (req, res) => res.sendFile(join(clientDir, "index.html")));`,
      `    };`,
      `  }`,
    );
  }

  lines.push(
    `  server.listen(${port});`,
    `} else if (rooms) {`,
    `  const gameServer = new Server();`,
    `  registerRoomDefinitions(rooms);`,
    `  gameServer.listen(${port});`,
    `} else {`,
    `  throw new Error('[colyseus] Server entry should export \`server = defineServer(...)\` or \`rooms\`.');`,
    `}`,
  );

  return lines.join('\n');
}

// ─── Exported helpers (for testing) ───────────────────────────────────

export async function reloadColyseusViteRooms(
  importModule: (specifier: string) => Promise<any>,
  serverEntry: string,
  currentRoomNames: string[] = [],
) {
  const mod = await importModule(serverEntry);

  unregisterRoomDefinitions(currentRoomNames);

  const server = getServerExport(mod);
  const rooms: RoomDefinitions | undefined = getRoomsExport(mod)
    || server?.['~rooms'];

  if (!rooms) {
    return {
      roomNames: [],
      hasRooms: false,
      server,
    };
  }

  return {
    roomNames: registerRoomDefinitions(rooms),
    hasRooms: true,
    server,
  };
}

// ─── Module runner ────────────────────────────────────────────────────

// Keyed by environment, not by plugin: a Vite restart rebuilds the environment
// while inline plugin objects survive it.
const fetchModuleRunners = new WeakMap<DevEnvironment, Promise<ModuleRunner>>();

/**
 * The module runner that loads the server entry from `env`.
 *
 * Only a `RunnableDevEnvironment` carries a `runner`, and a plugin that brings
 * its own environment factory (nitro, cloudflare) takes ours with it.
 * `fetchModule()` is on every `DevEnvironment`, so the fallback — a runner
 * wired straight to it — loads the entry regardless of who created the
 * environment.
 */
function getModuleRunner(env: DevEnvironment & { runner?: ModuleRunner }): Promise<ModuleRunner> {
  if (env.runner) {
    return Promise.resolve(env.runner);
  }

  let runner = fetchModuleRunners.get(env);

  if (!runner) {
    fetchModuleRunners.set(env, runner = createFetchModuleRunner(env));
  }

  return runner;
}

async function createFetchModuleRunner(env: DevEnvironment): Promise<ModuleRunner> {
  // A real import(), resolved against this plugin: vite is ESM-only and a peer
  // here, so neither a static import (this file also ships CJS) nor
  // @colyseus/core's dynamicImport() (resolves against core) would find it.
  const { ModuleRunner, ESModulesEvaluator, createNodeImportMeta } =
    await import('vite/module-runner');

  return new ModuleRunner({
    // every environment answers fetchModule/getBuiltins on its hot channel
    transport: { invoke: (payload) => env.hot.handleInvoke(payload) },
    createImportMeta: createNodeImportMeta, // vite >= 7.1
    sourcemapInterceptor: 'node', // V8 source maps, not a global Error.prepareStackTrace
    hmr: false, // the plugin re-imports the entry itself on every change
  }, new ESModulesEvaluator());
}

// ─── Plugin ───────────────────────────────────────────────────────────

export function colyseus(options: ColyseusViteOptions): Plugin[] {
  let viteServer: any;
  let currentRoomNames: string[] = [];
  let currentAppHandler: ((req: any, res: any, next: any) => void) | null = null;
  let isStarted = false;

  // Loads run one at a time: overlapping ones would set up the matchMaker
  // twice, or run two hotReload()s over the same rooms.
  let loading: Promise<void> = Promise.resolve();
  let queued: Promise<void> | null = null;

  // A burst of changes shares the one load still waiting to start: it
  // re-imports everything, so each change would only repeat it.
  function queueLoad(httpServer?: import('http').Server) {
    return queued ??= loading = loading.then(() => {
      queued = null;
      return loadServerModule(httpServer);
    });
  }

  // Vite listens before the entry has loaded, and a reload cycles the rooms,
  // so matchmaking waits for every queued load.
  async function whenLoaded() {
    let current: Promise<void>;
    do {
      current = loading;
      await current;
    } while (current !== loading);
  }

  return [
    {
      name: 'colyseus:config',
      config() {
        return {
          builder: {},
          build: { outDir: 'dist/client' },
          environments: {
            colyseus: {
              consumer: 'server' as const,
              resolve: {
                // Externalize all dependencies so they share the same module
                // instances (and matchMaker singleton) with the plugin process.
                // Without this, Vite re-evaluates workspace/linked packages in
                // the runner, creating isolated singletons — breaking monitor, etc.
                external: true,
              },
              build: {
                outDir: 'dist/server',
                ssr: true,
                rollupOptions: {
                  // named-object form on purpose: a bare string entry makes
                  // nitro adopt this environment as one of its own services
                  // and redirect the build into its output directory.
                  input: { server: VIRTUAL_SERVER_ENTRY },
                  output: { entryFileNames: 'server.mjs' },
                },
              },
            },
          },
        };
      },
      resolveId(id: string) {
        if (id === VIRTUAL_SERVER_ENTRY) { return RESOLVED_VIRTUAL_SERVER_ENTRY; }
      },
      load(id: string) {
        if (id === RESOLVED_VIRTUAL_SERVER_ENTRY) {
          return createColyseusViteServerEntry(options);
        }
      },
    },

    {
      name: 'colyseus:dev-server',
      configureServer(server: any) {
        viteServer = server;

        const matchmake = createNodeMatchmakingMiddleware();
        server.middlewares.use((req: any, res: any, next: any) => {
          if (!req.url?.startsWith(`/${matchMaker.controller.matchmakeRoute}/`)) { return next(); }
          whenLoaded().then(() => matchmake(req, res, next));
        });

        // Dynamic application middleware — handler is swapped on each HMR reload.
        server.middlewares.use((req: any, res: any, next: any) => {
          if (!currentAppHandler) { return next(); }
          currentAppHandler(req, res, next);
        });

        return async () => {
          const httpServer = options.httpServer ?? server.httpServer;
          if (!httpServer) {
            throw new Error(
              '[colyseus] No HTTP server available. When running Vite in ' +
              'middlewareMode, pass `httpServer` to the colyseus() plugin.'
            );
          }
          await queueLoad(httpServer);
          console.log("[colyseus] Server ready on " + (options.httpServer ? 'user-provided' : "Vite's") + ' HTTP server');
        };
      },
    },

    {
      name: 'colyseus:hmr',
      hotUpdate({ file, modules }) {
        if (this.environment?.name === 'colyseus' && modules.length > 0) {
          queueLoad().then(() => {
            if (!options.quiet) {
              console.log(`[colyseus] Server code reloaded (${file})`);
            }
          }).catch((e) => {
            console.error('[colyseus] Failed to reload server module:', e);
          });
        }
      },
    },

    ...tunnelPlugin(options.tunnel, options.serverEntry),
  ];

  /**
   * Import (or re-import) the user's server entry and configure the
   * matchMaker, transport, rooms, and middleware.
   *
   * On initial load: sets up matchMaker, creates transport, registers rooms.
   * On HMR reload: re-imports user code, swaps rooms, router and express
   * app, hot-reloads running rooms (cache → dispose → restore).
   */
  async function loadServerModule(httpServer?: import('http').Server) {
    const env = viteServer.environments.colyseus;
    if (!env) {
      console.error('[colyseus] Environment not found');
      return;
    }

    try {
      const runner = await getModuleRunner(env);

      // Clear the runner's evaluated module cache so re-import picks up
      // fresh user code. External packages (@colyseus/*) are cached by
      // Node's module system — they keep their singleton state.
      if (isStarted) {
        runner.evaluatedModules.clear();
      }

      // ── Set up matchMaker + transport (initial load only) ──
      if (!isStarted) {
        setDevMode(true);
        await matchMaker.setup();

        // not import(): from the CommonJS build, it'd load the ESM transport with its own core
        const wsModule = options.loadWsTransport ? await options.loadWsTransport() : wsTransport;

        const transport = new wsModule.WebSocketTransport({ noServer: true });

        if (typeof (transport as any).attachToServer !== 'function') {
          throw new Error('[colyseus] Vite dev mode requires a transport with attachToServer().');
        }

        (transport as any).attachToServer(httpServer ?? viteServer.httpServer, {
          filter(req: any) {
            return /^\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\/?$/.test(
              new URL(req.url || '', 'http://localhost').pathname,
            );
          },
        });
        setTransport(transport);

        // dev-mode servers don't register this themselves — the user module
        // re-evaluates on every reload, and each one would add a listener
        registerDevShutdownOnce();
      }

      // ── Import user module ──
      // isDevMode is set, so defineServer() hands back an unbooted Server.
      const previousDatabase = currentServer?.options?.database;
      const mod = await runner.import(options.serverEntry);

      currentServer = getServerExport(mod);
      const rooms: RoomDefinitions | undefined = getRoomsExport(mod)
        || currentServer?.['~rooms'];

      // ── Boot the services user code declared ──
      // `beforeListen`, `database.boot()` and the endpoints they contribute —
      // normally listen()'s job, which we never call. The router comes back
      // from here so the extension can't be read before it is applied.
      const router = currentServer
        ? await prepareServices(currentServer, !isStarted)
        : undefined;

      // ── Build application middleware (router + express) ──
      // A new express app per import: its routes close over this evaluation's
      // state, database included, and the previous database is shut down below.
      let expressApp: any;
      if (currentServer?.options?.express) {
        // CJS resolves a missing module to undefined rather than rejecting
        const expressModule = await dynamicImport<any>('express').catch(() => undefined);
        if (!expressModule) {
          console.warn('[colyseus] Express not available. Install express to use the express option.');
        } else {
          expressApp = (expressModule.default ?? expressModule)();
          await currentServer.options.express(expressApp);
        }
      }

      if (router || expressApp) {
        const routerHandler = router ? toNodeHandler(router.handler) : null;
        currentAppHandler = (req: any, res: any, next: any) => {
          if (router?.findRoute(req.method, req.url?.split('?')[0]) !== undefined) {
            routerHandler!(req, res);
          } else if (expressApp) {
            expressApp(req, res, next);
          } else {
            next();
          }
        };
      } else {
        currentAppHandler = null;
      }

      // ── Register room definitions ──
      // Must happen BEFORE hotReload() because reloadFromCache() needs
      // the new handlers to recreate room instances.
      unregisterRoomDefinitions(currentRoomNames);
      if (rooms) {
        currentRoomNames = registerRoomDefinitions(rooms);
      } else {
        currentRoomNames = [];
        console.warn(
          '[colyseus] Server entry should export `server = defineServer(...)` or `rooms`.',
        );
      }

      // ── Accept connections or hot-reload rooms ──
      if (!isStarted) {
        await matchMaker.accept();
        isStarted = true;
      } else {
        await matchMaker.hotReload();
      }

      // A reload re-evaluates the user's module graph, so the database it
      // built is a new instance — close the connections the old one opened.
      // After hotReload(), so disposing rooms still reach the one they used.
      const database = currentServer?.options?.database;
      if (previousDatabase && previousDatabase !== database) {
        await previousDatabase.shutdown?.();
      }

      // Re-applied after every import so the env var keeps winning over
      // top-level simulateLatency() calls the reload just re-ran.
      const envLatency = parseLatencyEnv();
      if (envLatency !== undefined) {
        applySimulatedLatency(getTransport(), envLatency);
      }

      if (!options.quiet) {
        for (const roomName of currentRoomNames) {
          console.log(`[colyseus] Room defined: "${roomName}"`);
        }
      }

    } catch (e) {
      console.error('[colyseus] Failed to load server module:', e);
    }
  }
}
