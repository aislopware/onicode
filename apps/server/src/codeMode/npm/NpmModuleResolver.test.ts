import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { OniError } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { ServerConfig } from "../../config.ts";
import * as ServerConfigModule from "../../config.ts";
import * as SafeHttpFetch from "../SafeHttpFetch.ts";
import {
  fakeRegistry,
  type FakeRegistryOptions,
  type FakeVersion,
} from "./npmRegistry.testFixtures.ts";
import * as NpmModuleResolver from "./NpmModuleResolver.ts";

const NOW = Date.parse("2026-12-05T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

const module = (text: string): FakeVersion["files"] => [
  { path: "package.json", text: JSON.stringify({ name: "x", type: "module", main: "index.js" }) },
  { path: "index.js", text },
];

const withRegistry = (
  packages: Parameters<typeof fakeRegistry>[1],
  latest?: Parameters<typeof fakeRegistry>[2],
  options?: FakeRegistryOptions,
) => {
  const registry = fakeRegistry(NOW, packages, latest, options);
  const safeLayer = Layer.succeed(
    SafeHttpFetch.SafeHttpFetch,
    SafeHttpFetch.make({
      resolve: registry.resolve,
      transport: registry.transport,
      ownPorts: () => [],
    }),
  );
  const layer = NpmModuleResolver.layer.pipe(
    Layer.provideMerge(safeLayer),
    Layer.provideMerge(
      Layer.fresh(ServerConfigModule.layerTest(process.cwd(), { prefix: "onicode-npm-test-" })),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
  return { registry, layer };
};

const resolveWith = (
  setup: ReturnType<typeof withRegistry>,
  specifiers: ReadonlyArray<string>,
  lock: ReadonlyArray<NpmModuleResolver.NpmPackage> = [],
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const resolver = yield* NpmModuleResolver.NpmModuleResolver;
    return yield* resolver.resolve({ lock, specifiers });
  }).pipe(Effect.provide(setup.layer));

const isOniError = Schema.is(OniError);

const errorOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) return undefined;
  const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  return failure?._tag === "Fail" && isOniError(failure.error) ? failure.error : undefined;
};

const reasonOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) return "success";
  const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  if (failure?._tag !== "Fail") return "defect";
  return isOniError(failure.error) ? failure.error.reason : "not_an_oni_error";
};

const versions = (name: string) => ({
  alpha: [
    { version: "1.0.0", ageMs: 3 * DAY, files: module(`export const who = "${name}@1.0.0";`) },
    { version: "1.1.0", ageMs: 2 * HOUR, files: module(`export const who = "${name}@1.1.0";`) },
  ],
});

describe("NpmModuleResolver.resolve", () => {
  it.effect("takes the newest version at least a day old, and an exact pin at any age", () =>
    Effect.gen(function* () {
      const setup = withRegistry(versions("alpha"));
      const bare = yield* resolveWith(setup, ["alpha"]);
      expect(bare.packages.map((entry) => entry.version)).toEqual(["1.0.0"]);
      const range = yield* resolveWith(setup, ["alpha@^1"]);
      expect(range.packages.map((entry) => entry.version)).toEqual(["1.0.0"]);
      const exact = yield* resolveWith(setup, ["alpha@1.1.0"]);
      expect(exact.packages.map((entry) => entry.version)).toEqual(["1.1.0"]);
      expect(exact.imports[0]).toMatchObject({
        specifier: "alpha@1.1.0",
        name: "alpha",
        subpath: "",
      });
    }),
  );

  it.effect(
    "keeps the thread's lock while it satisfies the import, and moves for a new range",
    () =>
      Effect.gen(function* () {
        const setup = withRegistry({
          alpha: [
            { version: "1.0.0", ageMs: 30 * DAY, files: module("export const v = 1;") },
            { version: "1.2.0", ageMs: 10 * DAY, files: module("export const v = 2;") },
          ],
        });
        const first = yield* resolveWith(setup, ["alpha@1.0.0"]);
        const locked = yield* resolveWith(setup, ["alpha"], first.packages);
        expect(locked.packages).toEqual(first.packages);
        const moved = yield* resolveWith(setup, ["alpha@^1.2"], first.packages);
        expect(moved.packages.map((entry) => entry.version)).toEqual(["1.2.0"]);
      }),
  );

  it.effect("resolves the closure but lists only imported packages as top level", () =>
    Effect.gen(function* () {
      const setup = withRegistry({
        beta: [
          {
            version: "2.0.0",
            ageMs: 5 * DAY,
            dependencies: { gamma: "^3.0.0" },
            files: module('export { g } from "gamma";'),
          },
        ],
        gamma: [
          { version: "3.0.0", ageMs: 9 * DAY, files: module("export const g = 3;") },
          { version: "3.1.0", ageMs: 4 * DAY, files: module("export const g = 31;") },
          { version: "4.0.0", ageMs: 4 * DAY, files: module("export const g = 4;") },
        ],
      });
      const resolution = yield* resolveWith(setup, ["beta"]);
      expect(resolution.packages.map((entry) => `${entry.name}@${entry.version}`)).toEqual([
        "beta@2.0.0",
        "gamma@3.1.0",
      ]);
      expect(resolution.topLevel.map((entry) => entry.name)).toEqual(["beta"]);
    }),
  );

  it.effect.each([
    ["fs", "package_needs_node"],
    ["node:fs", "package_needs_node"],
    ["./local.js", "manifest_rejected"],
    ["/abs/x.js", "manifest_rejected"],
    ["https://esm.sh/yaml", "manifest_rejected"],
    ["Upper", "manifest_rejected"],
  ] as const)("refuses the import %s with %s", ([specifier, reason]) =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(resolveWith(withRegistry({}), [specifier]));
      expect(reasonOf(exit)).toBe(reason);
    }),
  );

  it.effect.each([["gamma#/../../../../escaped"], ["a/../../b"], ["Gamma"], ["@x"]] as const)(
    "refuses the dependency name %s before fetching it",
    ([dependency]) =>
      Effect.gen(function* () {
        const setup = withRegistry({
          beta: [
            {
              version: "2.0.0",
              ageMs: 5 * DAY,
              dependencies: { [dependency]: "^3.0.0" },
              files: module("export {};"),
            },
          ],
          gamma: [{ version: "3.0.0", ageMs: 9 * DAY, files: module("export const g = 3;") }],
          b: [{ version: "3.0.0", ageMs: 9 * DAY, files: module("export const b = 3;") }],
        });
        const exit = yield* Effect.exit(resolveWith(setup, ["beta"]));
        expect(reasonOf(exit)).toBe("package_unavailable");
        expect(setup.registry.served).toEqual(["https://registry.npmjs.org/beta"]);
      }),
  );

  it.effect("refuses a packument that names another package", () =>
    Effect.gen(function* () {
      const setup = withRegistry(
        { alpha: [{ version: "1.0.0", ageMs: 3 * DAY, files: module("export {};") }] },
        {},
        { documentNames: { alpha: "other" } },
      );
      expect(reasonOf(yield* Effect.exit(resolveWith(setup, ["alpha"])))).toBe(
        "package_unavailable",
      );
    }),
  );

  it.effect("refuses a locked version whose integrity changed on the registry", () =>
    Effect.gen(function* () {
      const setup = withRegistry(versions("alpha"));
      const first = yield* resolveWith(setup, ["alpha"]);
      const lock = first.packages.map((entry) => ({ ...entry, integrity: "sha512-b2xk" }));
      const error = errorOf(yield* Effect.exit(resolveWith(setup, ["alpha"], lock)));
      expect([error?.reason, (error?.data as { why?: string } | undefined)?.why]).toEqual([
        "package_unavailable",
        "integrity_changed",
      ]);
    }),
  );

  it.effect("never counts a version without a readable publish time as a day old", () =>
    Effect.gen(function* () {
      const setup = withRegistry({
        alpha: [
          { version: "1.0.0", ageMs: 3 * DAY, published: "soon", files: module("export {};") },
        ],
      });
      expect(reasonOf(yield* Effect.exit(resolveWith(setup, ["alpha"])))).toBe(
        "package_unavailable",
      );
    }),
  );

  it.effect("names both ranges when an exact pin and a dependency's range disagree", () =>
    Effect.gen(function* () {
      const setup = withRegistry({
        beta: [
          {
            version: "2.0.0",
            ageMs: 5 * DAY,
            dependencies: { gamma: "^3.0.0" },
            files: module("export {};"),
          },
        ],
        gamma: [
          { version: "3.0.0", ageMs: 9 * DAY, files: module("export const g = 3;") },
          { version: "4.0.0", ageMs: 9 * DAY, files: module("export const g = 4;") },
        ],
      });
      const error = errorOf(yield* Effect.exit(resolveWith(setup, ["beta", "gamma@4.0.0"])));
      expect(error?.message).toContain("no single release satisfies (4.0.0, ^3.0.0)");
    }),
  );

  it.effect("stops reading a registry answer once it passes its cap", () =>
    Effect.gen(function* () {
      const setup = withRegistry(versions("alpha"), {}, { endless: ["alpha"] });
      expect(reasonOf(yield* Effect.exit(resolveWith(setup, ["alpha"])))).toBe("package_too_large");
    }),
  );

  it.effect("fails package_unavailable when no version is old enough", () =>
    Effect.gen(function* () {
      const setup = withRegistry({
        fresh: [{ version: "0.1.0", ageMs: HOUR, files: module("export {};") }],
      });
      expect(reasonOf(yield* Effect.exit(resolveWith(setup, ["fresh"])))).toBe(
        "package_unavailable",
      );
    }),
  );
});

const loadWith = (setup: ReturnType<typeof withRegistry>, specifiers: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const resolver = yield* NpmModuleResolver.NpmModuleResolver;
    const resolution = yield* resolver.resolve({ lock: [], specifiers });
    return yield* resolver.load(resolution);
  });

describe("NpmModuleResolver.load", () => {
  it.effect("bundles the closure into one ESM per import and caches it", () =>
    Effect.gen(function* () {
      const setup = withRegistry({
        beta: [
          {
            version: "2.0.0",
            ageMs: 5 * DAY,
            dependencies: { gamma: "^3.0.0" },
            files: [
              ...module('import { g } from "gamma"; export const twice = () => g * 2;'),
              { path: "index.d.ts", text: "export declare const twice: () => number;" },
            ],
          },
        ],
        gamma: [{ version: "3.0.0", ageMs: 9 * DAY, files: module("export const g = 21;") }],
      });
      yield* Effect.gen(function* () {
        const loaded = yield* loadWith(setup, ["beta"]);
        const code = loaded.modules.beta!;
        expect(code).not.toMatch(/from\s+["']gamma["']/);
        const imported = yield* Effect.promise(
          () =>
            import(`data:text/javascript,${encodeURIComponent(code)}`) as Promise<{
              twice: () => number;
            }>,
        );
        expect(imported.twice()).toBe(42);
        expect(loaded.dtsFiles.map((file) => file.path)).toEqual([
          "node_modules/beta/package.json",
          "node_modules/beta/index.d.ts",
        ]);
        expect(loaded.untyped).toEqual([]);
        const servedBefore = setup.registry.served.length;
        const again = yield* loadWith(setup, ["beta"]);
        expect(again.modules).toEqual(loaded.modules);
        // Only the packuments are fetched again (metadata cache) — no tarball.
        expect(
          setup.registry.served.slice(servedBefore).filter((url) => url.endsWith(".tgz")),
        ).toEqual([]);
      }).pipe(Effect.provide(setup.layer));
    }),
  );

  it.effect("keeps a build in progress through another load's eviction", () =>
    Effect.gen(function* () {
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const setup = withRegistry(
        {
          one: [{ version: "1.0.0", ageMs: 5 * DAY, files: module("export const one = 1;") }],
          two: [
            {
              version: "1.0.0",
              ageMs: 5 * DAY,
              dependencies: { one: "^1.0.0" },
              files: module('import { one } from "one"; export const two = one + 1;'),
            },
          ],
          solo: [{ version: "1.0.0", ageMs: 5 * DAY, files: module("export const s = 1;") }],
        },
        {},
        {
          hold: (url) => {
            if (!url.endsWith("/two-1.0.0.tgz")) return undefined;
            reached.resolve();
            return release.promise;
          },
        },
      );
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig;
        // "one" is unpacked into the build folder; "two" waits on its tarball.
        const building = yield* Effect.forkChild(loadWith(setup, ["two"]));
        yield* Effect.promise(() => reached.promise);
        // An older cache entry puts the cache over its 512 MiB, without the disk space.
        const old = path.join(config.providerStatusCacheDir, "code-mode-npm", "old");
        yield* fs.makeDirectory(old, { recursive: true });
        yield* fs.writeFileString(path.join(old, "manifest.json"), "{}");
        yield* fs.writeFileString(path.join(old, "big"), "");
        yield* fs.truncate(path.join(old, "big"), 600 * 1024 * 1024);

        yield* loadWith(setup, ["solo"]);
        release.resolve();
        const loaded = yield* Fiber.join(building);

        expect(Object.keys(loaded.modules)).toEqual(["two"]);
        expect(yield* fs.exists(old)).toBe(false);
      }).pipe(Effect.provide(setup.layer));
    }),
  );

  it.effect("lists a package without declarations as untyped", () =>
    Effect.gen(function* () {
      const setup = withRegistry({
        plain: [{ version: "1.0.0", ageMs: 5 * DAY, files: module("export const p = 1;") }],
      });
      const loaded = yield* loadWith(setup, ["plain"]).pipe(Effect.provide(setup.layer));
      expect(loaded.untyped).toEqual(["plain"]);
      expect(loaded.dtsFiles).toEqual([]);
    }),
  );

  it.effect.each([
    [
      "an SRI mismatch",
      { version: "1.0.0", ageMs: 5 * DAY, tamper: true, files: module("export {};") },
      "package_unavailable",
    ],
    [
      "a native addon",
      {
        version: "1.0.0",
        ageMs: 5 * DAY,
        files: [...module("export {};"), { path: "build/Release/addon.node", text: "\0" }],
      },
      "package_needs_node",
    ],
    [
      "binding.gyp",
      {
        version: "1.0.0",
        ageMs: 5 * DAY,
        files: [...module("export {};"), { path: "binding.gyp", text: "{}" }],
      },
      "package_needs_node",
    ],
    [
      "a builtin import",
      {
        version: "1.0.0",
        ageMs: 5 * DAY,
        files: module('import fs from "fs"; export const f = fs;'),
      },
      "package_needs_node",
    ],
    [
      "a symlink",
      {
        version: "1.0.0",
        ageMs: 5 * DAY,
        files: [
          ...module("export {};"),
          { path: "link.js", type: "symlink", target: "/etc/passwd" },
        ],
      },
      "package_unavailable",
    ],
    [
      "a bundle over 4 MiB",
      {
        version: "1.0.0",
        ageMs: 5 * DAY,
        files: module(`export const big = "${"x".repeat(4 * 1024 * 1024 + 10)}";`),
      },
      "package_too_large",
    ],
    [
      "more than 2,000 files",
      {
        version: "1.0.0",
        ageMs: 5 * DAY,
        files: [
          ...module("export {};"),
          ...Array.from({ length: 2_000 }, (_, index) => ({ path: `f/${index}.js`, text: "" })),
        ],
      },
      "package_too_large",
    ],
  ] as const)("refuses %s", ([, version, reason]) =>
    Effect.gen(function* () {
      const setup = withRegistry({ bad: [version] });
      yield* Effect.gen(function* () {
        const exit = yield* Effect.exit(loadWith(setup, ["bad"]));
        expect(reasonOf(exit)).toBe(reason);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig;
        const cached = yield* fs
          .readDirectory(path.join(config.providerStatusCacheDir, "code-mode-npm"))
          .pipe(Effect.orElseSucceed(() => []));
        expect(cached).toEqual([]);
      }).pipe(Effect.provide(setup.layer));
    }),
  );
});

describe("parseNpmSpecifier", () => {
  it("splits names, ranges and subpaths", () => {
    expect(NpmModuleResolver.parseNpmSpecifier("yaml")).toEqual({
      specifier: "yaml",
      name: "yaml",
      range: undefined,
      subpath: "",
    });
    expect(NpmModuleResolver.parseNpmSpecifier("@scope/pkg@^2.1/sub/path")).toEqual({
      specifier: "@scope/pkg@^2.1/sub/path",
      name: "@scope/pkg",
      range: "^2.1",
      subpath: "/sub/path",
    });
    assert.notProperty(NpmModuleResolver.parseNpmSpecifier("pkg/../x"), "subpath");
    assert.notProperty(NpmModuleResolver.parseNpmSpecifier("pkg@not a range"), "subpath");
  });
});
