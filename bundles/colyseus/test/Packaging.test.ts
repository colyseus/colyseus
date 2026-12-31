/**
 * How the packages find each other once installed. The rest of the suite can't
 * tell: the monorepo links every package to the same copy of the others.
 */
import assert from "assert";
import { spawnSync } from "child_process";
import { readFileSync } from "fs";
import path from "path";
import glob from "fast-glob";
import * as auth from "@colyseus/auth";
import { dynamicImport } from "@colyseus/core";
import * as wsTransport from "@colyseus/ws-transport";

const root = path.join(import.meta.dirname, "../../..");

describe("Packaging", () => {
  it("packages should not depend on each other in a cycle", () => {
    const manifests = glob.sync("{bundles/*,packages/*,packages/*/*}/package.json", { cwd: root, absolute: true })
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
    const { stderr } = spawnSync(process.execPath, ["-e", `
      require("./index.cjs");
      for (const file in require.cache) { delete require.cache[file]; }
      require("./index.cjs");
    `], { cwd: path.join(root, "packages/core/build"), encoding: "utf8" });

    // from the very start of the output: the first load has to stay silent
    assert.match(stderr, /^\S+ +@colyseus\/core is loaded twice.*\n.*core\/build\/index\.cjs\n.*core\/build\/index\.cjs\n/);
  });
});
