/**
 * How the packages find each other once installed. The rest of the suite can't
 * tell: the monorepo links every package to the same copy of the others.
 */
import assert from "assert";
import { spawnSync } from "child_process";
import { readFileSync } from "fs";
import { isBuiltin } from "module";
import path from "path";
import glob from "fast-glob";
import * as auth from "@colyseus/auth";
import { dynamicImport } from "@colyseus/core";
import * as wsTransport from "@colyseus/ws-transport";

const root = path.join(import.meta.dirname, "../../..");

/** stderr of a script that runs in core's build folder */
const runInCore = (script: string) => spawnSync(process.execPath, ["-e", script],
  { cwd: path.join(root, "packages/core/build"), encoding: "utf8" }).stderr;

/** the manifest and folder of every package we publish */
const published = glob.sync("{bundles/*,packages/*,packages/*/*}/package.json", { cwd: root, absolute: true, ignore: ["**/better-call/**"] })
  .map((file) => ({ dir: path.dirname(file), pkg: JSON.parse(readFileSync(file, "utf8")) }))
  .filter(({ pkg }) => !pkg.private && pkg.exports);

describe("Packaging", () => {
  it("packages should declare every package they import", () => {
    // pnpm's `hoist: false` and Yarn PnP can't find the ones that aren't
    for (const { dir, pkg } of published) {
      const declared = { ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies, [pkg.name]: "" };
      for (const file of glob.sync("build/**/*.mjs", { cwd: dir, absolute: true })) {
        for (const [, name] of readFileSync(file, "utf8").matchAll(/^(?:import|export|\}).*? from "((?:@[^/"]+\/)?[^/".][^/"]*)/gm)) {
          assert.ok(name in declared || isBuiltin(name) || name === "bun", `${pkg.name} doesn't declare ${name}`);
        }
      }
    }
  });

  it("require() and import should get the same core on Bun", () => {
    // It doesn't know `module-sync`. Only core: with a `bun` entry of their own, the
    // others would load the ESM build of an older core next to its CommonJS one.
    for (const { pkg } of published) {
      for (const target of Object.values<any>(pkg.exports)) {
        if (target.require) { assert.strictEqual(target.bun, pkg.name === "@colyseus/core" ? target.import : undefined, pkg.name); }
      }
    }
  });

  it("packages should not depend on each other in a cycle", () => {
    const manifests = glob.sync("{bundles/*,packages/*,packages/*/*,packages/better-call/packages/*}/package.json", { cwd: root, absolute: true })
      .map((file) => JSON.parse(readFileSync(file, "utf8")));

    // pnpm also takes a name that is only in `peerDependenciesMeta` for a peer
    const needs = new Map<string, string[]>(manifests.map((pkg) =>
      [pkg.name, Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.peerDependenciesMeta })]));
    assert.ok(needs.has("@colyseus/core") && needs.has("@colyseus/ws-transport"));

    const visit = (name: string, trail: string[] = []) => {
      assert.ok(!trail.includes(name), [...trail, name].join(" -> "));
      needs.get(name)?.forEach((next) => visit(next, [...trail, name]));
    };
    needs.forEach((_, name) => visit(name));
  });

  it("core should get its default transport and auth from the packages themselves", async () => {
    assert.strictEqual(await dynamicImport("@colyseus/ws-transport"), wsTransport);
    assert.strictEqual(await dynamicImport("@colyseus/auth"), auth);
  });

  it("CommonJS build of the Vite plugin should use the CommonJS transport", () => {
    // import() always picks the ESM build, whose core has another matchmaker
    const build = readFileSync(path.join(root, "bundles/colyseus/build/vite.cjs"), "utf8");
    assert.match(build, /require\("@colyseus\/ws-transport"\)/);
    assert.doesNotMatch(build, /import\("@colyseus\//);
  });

  it("should warn when core is loaded twice, even from the same file", () => {
    const stderr = runInCore(`
      require("./index.cjs");
      for (const file in require.cache) { delete require.cache[file]; }
      require("./index.cjs");
    `);

    // from the very start of the output: the first load has to stay silent
    assert.match(stderr, /^\S+ +@colyseus\/core is loaded twice.*\n.*core\/build\/index\.cjs\n.*core\/build\/index\.cjs\n/);
  });

  for (const [name, dir, start] of [
    ["@colyseus/ws-transport", "transport/ws-transport", "new Server({})"],
    ["@colyseus/auth", "auth", "new Server({ auth: {}, transport: {} }).listen(0)"],
  ]) {
    it(`should not start with ${name} from another copy of core`, () => {
      const stderr = runInCore(`
        const other = require("../../${dir}/build/index.cjs");
        for (const file in require.cache) { delete require.cache[file]; }
        const { Server } = require("./index.cjs");
        require("./internal.cjs").provideModule("${name}", other);
        ${start};
      `);

      assert.ok(stderr.includes(`${name} was loaded with another copy of @colyseus/core`), stderr);
    });
  }
});
