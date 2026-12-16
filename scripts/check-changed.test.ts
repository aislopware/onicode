// oxlint-disable effecttsgo/node-builtin-import -- runs the script with spawnSync against temp git repositories built synchronously
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect } from "vite-plus/test";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  changedInputCategories,
  compactStepOutput,
  runSteps,
  type InputCategoryDigests,
  type Step,
} from "./check-changed.ts";
import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";

describe("check:changed", () => {
  it("leaves docs, readme assets, bot/meta configs, and runner host setup inert", () => {
    const packages = readWorkspace();
    assert.deepStrictEqual(decide(["docs/user/install.md"], packages, false).affected, []);
    assert.deepStrictEqual(decide(["assets/readme/hero-dark.webp"], packages, false).affected, []);
    assert.deepStrictEqual(decide(["assets/README.md"], packages, false).affected, []);
    assert.deepStrictEqual(decide([".coderabbit.config.ts"], packages, false).affected, []);
    assert.deepStrictEqual(decide(["cubic.yaml"], packages, false).affected, []);
    assert.deepStrictEqual(
      decide([".github/codeql/codeql-config.yml"], packages, false).affected,
      [],
    );
    assert.deepStrictEqual(decide([".github/workflows/codeql.yml"], packages, false).affected, []);
    assert.deepStrictEqual(
      decide(["infra/ci-runners/office-1/runners.sh"], packages, false).affected,
      [],
    );
    assert.deepStrictEqual(
      decide([".github/scripts/codeql-changes.cjs"], packages, false).affected,
      ["@onicode/scripts"],
    );
  });

  it("supports --full-if-affected to skip inert pushes to main while keeping full runs on code changes", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "onicode-ci-changes-"));
    try {
      const script = NodePath.resolve(import.meta.dirname, "../.github/scripts/ci-changes.cjs");
      const runCli = (paths?: ReadonlyArray<string>) => {
        const args = [script, "--full-if-affected"];
        if (paths !== undefined) {
          const pathsFile = NodePath.join(dir, "paths.txt");
          NodeFS.writeFileSync(pathsFile, paths.join("\n"));
          args.push("--paths", pathsFile);
        }
        const out = NodeChildProcess.execFileSync(process.execPath, args, {
          cwd: NodePath.resolve(import.meta.dirname, ".."),
          encoding: "utf8",
        });
        return Object.fromEntries(
          out
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => {
              const eq = line.indexOf("=");
              return [line.slice(0, eq), line.slice(eq + 1)];
            }),
        );
      };

      const inert = runCli(["docs/user/install.md", "cubic.yaml", ".github/workflows/codeql.yml"]);
      assert.strictEqual(inert.build, "false");
      assert.strictEqual(inert.test, "false");
      assert.strictEqual(inert.test_web, "false");
      assert.strictEqual(inert.test_server, "false");
      assert.strictEqual(inert.rust, "false");
      assert.strictEqual(inert.mobile_native, "false");

      const code = runCli(["apps/web/src/App.tsx"]);
      assert.strictEqual(code.build, "true");
      assert.strictEqual(code.test, "true");
      assert.strictEqual(code.test_packages, "");
      assert.strictEqual(code.test_web, "true");
      assert.strictEqual(code.test_server, "true");
      assert.strictEqual(code.rust, "true");
      assert.strictEqual(code.select_tests, "false");

      const failOpen = runCli();
      assert.strictEqual(failOpen.build, "true");
      assert.strictEqual(failOpen.test_server, "true");
      assert.strictEqual(failOpen.select_tests, "false");
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps brand assets to their consuming apps and fails open on unknown asset directories", () => {
    const packages = readWorkspace();
    const brand = decide(["assets/prod/app-icon-tile.png"], packages, false);
    assert.include(brand.affected, "@onicode/desktop");
    assert.include(brand.affected, "@onicode/mobile");
    assert.include(brand.affected, "@onicode/web");
    assert.include(brand.affected, "@onicode/scripts");
    assert.notInclude(brand.affected, "onicode");
    assert.isFalse(brand.outputs.test_server);
    assert.isTrue(brand.outputs.select_tests);

    const unknown = decide(["assets/other/mystery.bin"], packages, false);
    assert.strictEqual(unknown.outputs.test_packages, "");
    assert.isTrue(unknown.outputs.test_server);
    assert.isFalse(unknown.outputs.select_tests);
  });

  it("routes native/onicode-broker and native/onicode-approver to Rust/mobile/desktop gates", () => {
    const packages = readWorkspace();
    const brokerCore = decide(
      ["native/onicode-broker/crates/oni-vault-core/src/client.rs"],
      packages,
      false,
    );
    assert.isTrue(brokerCore.outputs.rust);
    assert.isTrue(brokerCore.outputs.mobile_native);
    assert.isTrue(brokerCore.outputs.select_tests);

    const approver = decide(["native/onicode-approver/Package.swift"], packages, false);
    assert.include(approver.affected, "@onicode/desktop");
    assert.isTrue(approver.outputs.select_tests);
  });

  it.effect(
    "keeps weighted steps within the budget, in order, and serial steps one at a time",
    () =>
      Effect.gen(function* () {
        const startedAt: Record<string, number> = {};
        let active = 0;
        let maxActive = 0;
        let serialActive = 0;
        let maxSerial = 0;
        const step = (
          name: string,
          options: { weight?: number; serial?: boolean } = {},
        ): Step<never> => {
          const slots = Math.min(options.weight ?? 1, 3);
          return {
            name,
            ...options,
            run: Effect.gen(function* () {
              startedAt[name] = (yield* Clock.currentTimeMillis) / 1000;
              active += slots;
              maxActive = Math.max(maxActive, active);
              if (options.serial) maxSerial = Math.max(maxSerial, ++serialActive);
              yield* Effect.sleep("1 second");
              active -= slots;
              if (options.serial) serialActive--;
              return { ok: true, output: "" };
            }),
          };
        };
        const fiber = yield* runSteps(
          [
            step("light 1"),
            // Above the budget, so it holds every slot rather than never starting.
            step("heavy", { weight: 5 }),
            step("pair", { weight: 2 }),
            step("light 2"),
            step("test 1", { serial: true }),
            step("test 2", { serial: true }),
          ],
          { concurrency: 3, timeoutSeconds: 60 },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        const results = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          results.map((result) => result.outcome),
          ["pass", "pass", "pass", "pass", "pass", "pass"],
        );
        assert.strictEqual(maxActive, 3);
        // Lighter steps queued behind the heavy one never start ahead of it.
        assert.deepStrictEqual(startedAt, {
          "light 1": 0,
          heavy: 1,
          pair: 2,
          "light 2": 2,
          "test 1": 3,
          "test 2": 4,
        });
        assert.strictEqual(maxSerial, 1);
      }),
  );

  it("tests a manifest's own package and its dependents, and everything for the root one", () => {
    const packages = readWorkspace();
    const web = decide(["apps/web/package.json"], packages, false);
    assert.include(web.affected, "@onicode/web");
    assert.notInclude(web.affected, "onicode");
    assert.isTrue(web.outputs.select_tests);
    assert.include(
      decide(["apps/server/package.json"], packages, false).affected,
      "@onicode/desktop",
    );
    const root = decide(["package.json"], packages, false);
    assert.strictEqual(root.outputs.test_packages, "");
    assert.isFalse(root.outputs.select_tests);
    assert.isFalse(decide(["apps/web/src/main.tsx"], packages, true).outputs.select_tests);
  });

  // A test that imports another package's file by relative path depends on it without declaring
  // it, so a change there must still test the importer: through the dependency graph,
  // TEST_ONLY_DEPS or EXTRA_OWNERS in ci-changes.cjs.
  it("tests every package that imports another package's files by relative path", () => {
    const packages = readWorkspace().filter((pkg) => pkg.dir !== ".");
    const root = NodePath.resolve(import.meta.dirname, "..");
    const ownerOf = (file: string) =>
      packages
        .filter((pkg) => file.startsWith(`${pkg.dir}/`))
        .sort((a, b) => b.dir.length - a.dir.length)[0];
    const files = NodeChildProcess.execFileSync("git", ["ls-files", "-z"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    })
      .split("\0")
      .filter((file) => /\.[cm]?[jt]sx?$/.test(file) && !file.startsWith(".repos/"));
    const specifier =
      /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*|\bnew URL\s*\(\s*)["'](\.\.?\/[^"']+)["']/g;
    const missed = new Set<string>();
    for (const file of files) {
      const importer = ownerOf(file);
      if (!importer || !NodeFS.existsSync(NodePath.join(root, file))) continue;
      const source = NodeFS.readFileSync(NodePath.join(root, file), "utf8");
      for (const [, relative] of source.matchAll(specifier)) {
        const target = NodePath.posix.normalize(
          NodePath.posix.join(NodePath.posix.dirname(file), relative!),
        );
        if (target.startsWith("../") || ownerOf(target) === importer) continue;
        if (!decide([target], packages, false).affected.includes(importer.name)) {
          missed.add(`${file} -> ${target}`);
        }
      }
    }
    assert.deepStrictEqual([...missed], []);
  });
});

// Hooks export GIT_DIR and GIT_INDEX_FILE, and user config or the default
// ~/.config/git/ignore can ignore or sign fixture files.
// Git for Windows rejects the null device as a config path, so use an empty file.
const emptyConfigDir = NodeFS.mkdtempSync(
  NodePath.join(NodeOS.tmpdir(), "oni-check-changed-config-"),
);
const emptyConfig = NodePath.join(emptyConfigDir, "empty.gitconfig");
NodeFS.writeFileSync(emptyConfig, "");
afterAll(() => NodeFS.rmSync(emptyConfigDir, { recursive: true, force: true }));
const fixtureConfig = {
  "core.excludesFile": emptyConfig,
  "user.name": "Fixture",
  "user.email": "fixture@example.invalid",
};
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: String(Object.keys(fixtureConfig).length),
  ...Object.fromEntries(
    Object.entries(fixtureConfig).flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ),
};

// History A -> B -> C, with HEAD at C. Each remote's main points at A or B.

function launcherFixture() {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "onicode checks & (fixture) ")),
  );
  const write = (file: string, content: string) => {
    const path = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, content);
  };
  for (const file of [
    "scripts/check-changed.ts",
    "scripts/check-changed-command.ts",
    ".github/scripts/ci-changes.cjs",
  ]) {
    write(file, NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8"));
  }
  write(".gitignore", "node_modules/\nrecords/\n");
  write(
    "pnpm-workspace.yaml",
    "packages:\n  - packages/*\nstrictPeerDependencies: true # strict\n",
  );
  write("package.json", JSON.stringify({ type: "module" }));
  write("packages/example/package.json", JSON.stringify({ name: "example" }));
  write("packages/web/package.json", JSON.stringify({ name: "@onicode/web" }));
  const source = "packages/example/space & (draft) %PATH% ! 研究.ts";
  write(source, "export const value = 1;\n");
  write(
    "node_modules/vite-plus/package.json",
    JSON.stringify({ type: "module", exports: { "./bin": "./cli.js" } }),
  );
  write(
    "node_modules/vite-plus/cli.js",
    `
    import fs from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    const workspace = args[0] === 'install' ? { workspace: fs.readFileSync('pnpm-workspace.yaml', 'utf8') } : {};
    fs.writeFileSync(path.join(process.env.RECORDS, process.pid + '.json'), JSON.stringify({ args, cwd: process.cwd(), ...workspace }));
    if (process.env.FORMAT_ADD_FILE && args[0] === 'fmt' && !args.includes('--check')) {
      const dest = path.join(process.cwd(), process.env.FORMAT_ADD_FILE);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, 'export const concurrent = 1;\\n');
    }
    if (process.env.FORMAT_REWRITE && args[0] === 'fmt' && !args.includes('--check')) {
      const target = args.at(-1);
      fs.writeFileSync(path.join(process.cwd(), target), fs.readFileSync(path.join(process.cwd(), target), 'utf8') + '// formatted\\n');
    }
    if (process.env.MUTATE_STEP === args[0] && process.env.MUTATE_FILE) {
      const dest = path.join(process.cwd(), process.env.MUTATE_FILE);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, 'export declare const generated: number;\\n');
    }
    if (process.env.NOISY_STEP === args[0]) {
      for (let i = 1; i <= 50; i += 1) console.log('✓ ok line ' + i);
      console.log('FAIL packages/example/foo.test.ts');
      console.error('AssertionError: expected 1 to be 2');
    } else {
      console.log('fixture stdout: ' + args[0]);
      console.error('fixture stderr: ' + args[0]);
    }
    process.exit(args[0] === process.env.FAIL_STEP ? 23 : 0);
  `,
  );
  // Select the Windows launcher without changing the Effect runtime's host platform.
  write(
    "scripts/check-changed.ts",
    NodeFS.readFileSync(NodePath.join(import.meta.dirname, "check-changed.ts"), "utf8").replace(
      "vitePlusCommand(args, platform)",
      'vitePlusCommand(args, "win32")',
    ),
  );
  for (const name of ["effect", "@effect/platform-node", "@onicode/shared"]) {
    const dest = NodePath.join(root, "node_modules", name);
    NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
    NodeFS.symlinkSync(
      NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules", name)),
      dest,
      "junction",
    );
  }
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, stdio: "pipe", env });
  git("init");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=",
    "commit",
    "-m",
    "fixture",
  );
  const records = NodePath.join(root, "records");
  NodeFS.mkdirSync(records);
  return {
    root,
    source,
    write,
    run(
      failStep = "",
      extraArgs: ReadonlyArray<string> = [],
      extraEnv: Record<string, string> = {},
    ) {
      return NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/check-changed.ts", ...extraArgs, "HEAD"],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...env,
            TEMP: NodeOS.tmpdir(),
            RECORDS: records,
            FAIL_STEP: failStep,
            ...extraEnv,
          },
        },
      );
    },
    calls: (): Array<{ args: Array<string>; cwd: string; workspace?: string }> =>
      NodeFS.readdirSync(records).map((file) =>
        JSON.parse(NodeFS.readFileSync(NodePath.join(records, file), "utf8")),
      ),
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

it("checks changed source paths through the Windows launcher", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const calls = project.calls();
  expect(calls.find(({ args }) => args[0] === "exec")).toEqual({
    args: [
      "exec",
      "effect-tsgo",
      "vp",
      "check",
      "--no-fmt",
      "--no-error-on-unmatched-pattern",
      "packages/example",
    ],
    cwd: project.root,
  });
  expect(calls.some(({ args }) => args[0] === "fmt" && args.includes(project.source))).toBe(true);
  expect(calls.some(({ args }) => args[0] === "install")).toBe(false);
  expect(result.stdout).toContain("fixture stdout: exec");
  expect(result.stdout).toContain("fixture stderr: exec");
});

it.each(["install", "exec"])("reports a failing %s step with its output", (step) => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  project.write(
    "packages/example/package.json",
    JSON.stringify({ name: "example", version: "1.0.1" }),
  );
  const result = project.run(step);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  const install = project.calls().find(({ args }) => args[0] === "install");
  expect(install?.args, result.stdout + result.stderr).toEqual([
    "install",
    "--lockfile-only",
    "--ignore-scripts",
  ]);
  expect(install?.cwd).not.toBe(project.root);
  // Registry drift in peers must not fail a check that is only about patches.
  expect(install?.workspace).toContain("strictPeerDependencies: false");
  expect(install?.workspace).not.toContain("strictPeerDependencies: true");
  expect(result.stdout + result.stderr).toContain(`fixture stdout: ${step}`);
  expect(result.stdout + result.stderr).toContain(`fixture stderr: ${step}`);
  expect(result.stdout).toContain(step === "install" ? "FAIL  unused patches" : "FAIL  check");
  if (step === "exec") expect(result.stdout).toContain("pass  unused patches");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

it("extracts the first diagnostic line in compactStepOutput and handles non-diagnostic walls", () => {
  const short = "line 1\nline 2\n";
  expect(compactStepOutput(short, 10)).toBe("line 1\nline 2");

  const withAnsiDiag = [
    "stderr | passing test logged Error: expected transient",
    ...Array.from({ length: 12 }, (_, i) => `✓ pass ${i + 1}`),
    "\u001b[31mFAIL\u001b[0m packages/example/foo.test.ts",
    "AssertionError: expected true to be false",
    ...Array.from({ length: 10 }, (_, i) => `detail ${i + 1}`),
  ].join("\n");
  const focused = compactStepOutput(withAnsiDiag, 6);
  expect(focused).toContain("earlier lines omitted");
  expect(focused).toContain("FAIL");
  expect(focused).toContain("AssertionError: expected true to be false");
  expect(focused).toContain("more lines omitted; rerun without --compact for full output");

  const plain = Array.from({ length: 20 }, (_, i) => `output ${i + 1}`).join("\n");
  const split = compactStepOutput(plain, 6);
  expect(split).toContain("output 1");
  expect(split).toContain("output 20");
  expect(split).toContain("14 lines omitted");
});

it("names changed cache categories", () => {
  const base: InputCategoryDigests = {
    tracked: "a",
    untracked: "a",
    generated: "a",
    declarations: "a",
    env: "a",
    install: "a",
  };
  expect(changedInputCategories(base, { ...base, declarations: "b", generated: "b" })).toEqual([
    "generated files",
    "declarations",
  ]);
});

it("--compact omits passing step output, shows failing diagnostics, preserves exit code, and reports cache status", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");

  const failed = project.run("exec", ["--compact"], { NOISY_STEP: "exec" });
  expect(failed.status, failed.stdout + failed.stderr).toBe(1);
  expect(failed.stdout).not.toContain("fixture stdout: fmt");
  expect(failed.stdout).not.toContain("> vp format");
  expect(failed.stdout).toContain("> vp check  FAIL");
  expect(failed.stdout).toContain("FAIL packages/example/foo.test.ts");
  expect(failed.stdout).toContain("AssertionError: expected 1 to be 2");
  expect(failed.stdout).toContain("earlier lines omitted");
  expect(failed.stdout).toContain("pass  format");
  expect(failed.stdout).toContain("FAIL  check");

  const passed = project.run("", ["--compact"]);
  expect(passed.status, passed.stdout + passed.stderr).toBe(0);
  expect(passed.stdout).not.toContain("fixture stdout:");
  expect(passed.stdout).toContain("check:changed summary");
  expect(passed.stdout).toContain("  cache: updated");

  const cached = project.run("", ["--compact"]);
  expect(cached.status, cached.stdout + cached.stderr).toBe(0);
  expect(cached.stdout).toContain("Nothing changed since the last passing run.");
  expect(cached.stdout).toContain("  cache: hit");
});

it("--format formats changed files before running checks and caches the post-format state", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");

  const formatted = project.run("", ["--format"], { FORMAT_REWRITE: "1" });
  expect(formatted.status, formatted.stdout + formatted.stderr).toBe(0);
  const fmtCalls = project.calls().filter(({ args }) => args[0] === "fmt");
  expect(fmtCalls.map(({ args }) => args)).toContainEqual([
    "fmt",
    "--no-error-on-unmatched-pattern",
    project.source,
  ]);
  expect(fmtCalls.map(({ args }) => args)).toContainEqual([
    "fmt",
    "--check",
    "--no-error-on-unmatched-pattern",
    project.source,
  ]);
  expect(formatted.stdout).toContain("pass  format");
  expect(formatted.stdout).toContain("  cache: updated");
  expect(formatted.stdout).not.toContain("pass not cached");
  expect(NodeFS.readFileSync(NodePath.join(project.root, project.source), "utf8")).toContain(
    "// formatted",
  );

  // Subsequent run hits the cache written for the formatted file.
  const second = project.run("", ["--format"]);
  expect(second.status, second.stdout + second.stderr).toBe(0);
  expect(second.stdout).toContain("  cache: hit");
});

it("--format rebuilds the check plan after formatting so concurrent edits are checked before caching", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const added = "packages/example/added-during-format.ts";

  const result = project.run("", ["--format", "--compact"], { FORMAT_ADD_FILE: added });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const checkFmtCall = project
    .calls()
    .find(({ args }) => args[0] === "fmt" && args.includes("--check"));
  expect(checkFmtCall?.args).toContain(added);
});

it("reports which input category changed when files mutate during a passing run", () => {
  using project = launcherFixture();
  project.write(".gitignore", "node_modules/\nrecords/\ndist/\n");
  project.write(project.source, "export const value = 2;\n");

  const mutated = project.run("", ["--compact"], {
    MUTATE_STEP: "exec",
    MUTATE_FILE: "dist/generated.d.ts",
  });
  expect(mutated.status, mutated.stdout + mutated.stderr).toBe(0);
  expect(mutated.stdout).toContain("pass not cached: declarations changed during the run");
  expect(mutated.stdout).not.toContain("  cache: updated");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});
