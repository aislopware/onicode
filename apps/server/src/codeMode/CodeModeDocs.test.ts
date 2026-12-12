import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";

import * as ServerConfig from "../config.ts";
import { BUN_VERSION } from "./bunBinary.ts";
import { CODE_MODE_OP_CATALOGUE } from "./codeModeCatalogue.ts";
import * as CodeModeDocs from "./CodeModeDocs.ts";

const layer = CodeModeDocs.layer.pipe(
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "code-mode-docs" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
);

/** A namespace's typings: its file and, when split, its per-function files. */
const namespaceText = (files: Readonly<Record<string, string>>, title: string) =>
  Object.entries(files)
    .filter(([file]) => file === `${title}.d.ts` || file.startsWith(`${title}/`))
    .map(([, text]) => text)
    .join("\n");

describe("CodeModeDocs", () => {
  it("emits one file per oni namespace; splits show neither their fixed keys nor the other split", () => {
    const { files } = CodeModeDocs.buildDocFiles();
    assert.includeMembers(Object.keys(files), [
      "index.d.ts",
      "core.d.ts",
      "oni.threads.d.ts",
      "oni.exec.d.ts",
      "browser.d.ts",
      "computer.d.ts",
      "ui.d.ts",
    ]);
    for (const gone of ["oni.fs.d.ts", "oni.fetch.d.ts", "oni.vars.d.ts"]) {
      assert.notProperty(files, gone);
    }
    const threads = namespaceText(files, "oni.threads");
    assert.include(threads, "declare namespace oni.threads.organize {");
    // A large namespace's file lists its functions; each function's file declares it and its
    // own shapes, and names the file of a shape an earlier function declared.
    assert.match(
      files["oni.threads.d.ts"]!,
      /^\/\/ read\(args: ReadInput\): ReadResult → oni\.threads\/read\.d\.ts Read any thread by id\.$/m,
    );
    assert.match(
      files["oni.threads/read.d.ts"]!,
      /interface ReadInput \{[\s\S]*function read\(args: ReadInput/,
    );
    assert.include(files["oni.threads/readAndAcknowledge.d.ts"]!, "ReadInput, ReadResult");
    assert.include(files["oni.threads/readAndAcknowledge.d.ts"]!, ": oni.threads/read.d.ts\n");
    assert.notProperty(files, "oni.memory/read.d.ts");
    const pin = /function pin\(args\??: (\w+)/.exec(threads)?.[1];
    assert.isDefined(pin);
    const pinInput = new RegExp(`interface ${pin} \\{([^}]*)\\}`).exec(threads)?.[1] ?? "";
    assert.notInclude(pinInput, "action");
    const preview = namespaceText(files, "oni.preview");
    const snapshot = /function snapshot\(args\??: (\w+)/.exec(preview)?.[1];
    const snapshotInput =
      new RegExp(`interface ${snapshot} \\{([^}]*)\\}`).exec(preview)?.[1] ?? "";
    assert.notInclude(snapshotInput, "save");
    assert.include(preview, "screenshot: ImageRef | { mimeType");
    assert.notMatch(preview, /\bdata\??: string/);
    // MCP names in docs are rewritten to code paths, except direct tools, which have no op.
    assert.notInclude(threads, "oni_thread_wait");
    const directOnly = CODE_MODE_OP_CATALOGUE.filter((op) => op.directOnly);
    assert.isNotEmpty(directOnly);
    for (const [file, text] of Object.entries(files)) {
      for (const op of directOnly) {
        // `oni.environment.link` is a prefix of the real `oni.environment.links`.
        const named = new RegExp(`${op.op.replaceAll(".", "\\.")}(?![\\w])`);
        assert.notMatch(text, named, `${file} names ${op.op}`);
      }
    }
    assert.include(namespaceText(files, "oni.mcpServers"), "request_secret");
    // A split says what it does, and a split tool in prose names the op that prose means.
    const tasks = namespaceText(files, "oni.tasks");
    assert.notInclude(tasks, "Reading it marks it delivered");
    assert.include(tasks, "`oni.tasks.acknowledge` marks it delivered");
    assert.notInclude(threads, "`action:'rename'`");
    assert.notInclude(preview, "`save=true`");
    const schedules = namespaceText(files, "oni.schedules");
    assert.notInclude(schedules, "With `scheduledTaskId`, update that task");
    assert.include(schedules, "Pass a `scheduledTaskId` to `oni.schedules.update`");
    assert.include(namespaceText(files, "oni.skills"), "A thread: `oni.threads.configure`.");
  });

  it("keeps the index within 4,000 characters, with one line per namespace, for a long state path", () => {
    const { files } = CodeModeDocs.buildDocFiles();
    const stateDir = `/${"long-home/".repeat(15)}`.slice(0, 150);
    const index = CodeModeDocs.buildIndex(`${stateDir}/code-mode-docs/0123456789abcdef`, files);
    // A cut index ends in "…" and loses its last lines.
    assert.isBelow(index.length, CodeModeDocs.CODE_MODE_INDEX_MAX_CHARS);
    assert.notStrictEqual(index.at(-1), "…");
    assert.include(index, "`oni.threads`:");
    assert.include(index, "organize.*");
    assert.include(index, "- `browser`: page, newPage, tabs, info, obu\n");
    assert.include(index, "- `device`:");
    assert.include(index, "- `computer`:");
    assert.include(index, `${stateDir}/code-mode-docs/0123456789abcdef`);
    assert.include(index, "(`task_status` for a result: `oni.tasks.acknowledge`)");
    assert.include(index, "a direct tool such as `request_secret` has no op");
    assert.notInclude(index, "code-mode-mcp-docs");
    assert.strictEqual(
      CodeModeDocs.buildIndex(`${stateDir}/code-mode-docs/0123456789abcdef`, files),
      index,
    );
  });

  it("states the Bun runtime's facts and no coaching or sandbox rules", () => {
    const { files } = CodeModeDocs.buildDocFiles();
    const index = CodeModeDocs.buildIndex("/state/code-mode-docs/0123456789abcdef", files);
    for (const fact of [
      `Bun ${BUN_VERSION} in a new process`,
      "the thread's checkout",
      "`pkg@1.2.3` pins a version",
      "every process it started, ends",
      "Nothing in memory carries over to the next call; files do.",
      'import { oni, image } from "onicode"',
      "`Object.keys(oni.ci)`",
      "The result is plain text: `[<status> · <seconds> s · <execId>]`",
      "trailing expression (a string as is, else JSON)",
      "Bun's stack trace at script line numbers",
      "`Images:`, `Memory saved:` and, after a failure, the last Onicode calls",
      "Long output is cut to head and tail",
      "`image(pathOrBytesOrImageRef)`",
      "`background: true` answers `[running · <execId> · background]` at once",
      "within 6 hours",
      "59.5 minutes (45 seconds on providers other than Claude and Antigravity)",
      "`[running · <execId> · detached]`, with its calls so far",
      "approves a script as a whole, like a shell command",
    ]) {
      assert.include(index, fact);
    }
    for (const gone of [
      "sandbox",
      "oni.fs",
      "oni.fetch",
      "oni.vars",
      "Keep scripts short",
      "parallel batch",
      "End the script",
      "End your turn",
      "Branch on",
      "`detached: true`",
    ]) {
      assert.notInclude(index, gone);
    }
  });

  it("declares a return type for every op, globals and the onicode module, and no hand-made Bun globals", () => {
    const { files } = CodeModeDocs.buildDocFiles();
    for (const [file, text] of Object.entries(files)) {
      assert.notMatch(text, /Promise<any>|: any\b/, file);
      const split = Object.keys(files).some((name) =>
        name.startsWith(file.replace(/\.d\.ts$/, "/")),
      );
      if (file.startsWith("oni.") && !split) {
        const functions = text.split("\n").filter((line) => /^\s*(export )?function /.test(line));
        assert.isNotEmpty(functions, file);
        for (const line of functions) assert.match(line, /\): Promise<.+>;$/, `${file}: ${line}`);
      }
    }
    assert.notInclude(files["device.d.ts"]!, "Promise<unknown>");
    const computer = files["computer.d.ts"]!;
    assert.notInclude(computer, "JSON Schema");
    assert.notInclude(computer, "Promise<unknown>");
    assert.match(computer, /\bclick\(args\?: CuaClickArgs\): Promise<CuaResult>;/);
    assert.match(computer, /^interface CuaClickArgs \{$/m);
    const core = files["core.d.ts"]!;
    for (const gone of [
      "console",
      "setTimeout",
      "AbortController",
      "class AbortSignal",
      "oni.fs",
    ]) {
      assert.notInclude(core, gone);
    }
    assert.include(core, "declare const mcp: McpServers;");
    assert.include(
      core,
      "declare function image(source: ImageRef | string | Uint8Array | ArrayBuffer)",
    );
    const index = files["index.d.ts"]!;
    for (const file of Object.keys(files).filter((name) => name !== "index.d.ts")) {
      assert.include(index, `/// <reference path="./${file}" />`);
    }
    assert.include(index, 'declare module "onicode" {');
    for (const name of [
      "oni",
      "browser",
      "device",
      "computer",
      "expect",
      "mcp",
      "image",
      "OniError",
    ]) {
      assert.include(index, `  export const ${name}: OnicodeGlobals["${name}"];`);
    }
  });

  it("lists every script op once under its namespace, with two-tier signatures, literal types, and required keys", () => {
    const signatures = CodeModeDocs.buildSignatures();
    const listed: Array<string> = [];
    const withResult = new Set<string>();
    let namespace = "";
    for (const line of signatures.split("\n")) {
      if (!line.startsWith(" ")) {
        namespace = line.slice(0, -1).replace(/ \(environmentId\?\)$/, "");
      } else if (namespace.startsWith("oni.")) {
        const op = `${namespace}.${/^\s+([\w.]+)\(/.exec(line)?.[1]}`;
        listed.push(op);
        if (line.includes(" → ")) withResult.add(op);
      }
    }
    const scriptOps = CODE_MODE_OP_CATALOGUE.filter(
      (op) => op.op.startsWith("oni.") && !op.directOnly,
    ).map((op) => op.op);
    assert.lengthOf(listed, scriptOps.length);
    assert.sameMembers(listed, scriptOps);
    for (const op of CodeModeDocs.FULL_SIGNATURE_OPS) {
      assert.include(scriptOps, op, `FULL_SIGNATURE_OPS entry ${op} missing from catalogue`);
    }
    assert.sameMembers([...withResult], [...CodeModeDocs.FULL_SIGNATURE_OPS]);
    assert.include(
      CodeModeDocs.buildCoreSignatureSection("/state/code-mode-docs/0123456789abcdef"),
      "A line without `→` has its return type in the typings folder.",
    );
    assert.include(signatures, "\noni.pullRequests (environmentId?):\n");
    assert.include(signatures, "\noni.threads:\n");
    assert.include(signatures, "environmentId?");
    assert.notInclude(signatures, "\noni.memory (environmentId?):");
    assert.include(
      signatures,
      '  update({ name, scope?: "project" | "global", type?: "user" | "feedback" | "project" | "reference", title?, description?, body? }) → {scope, name, created, revisionId?, updatedAt?}',
    );
    assert.include(
      signatures,
      '\noni.memory:\n  read({ names: string[], scope?: "project" | "global" }) → {notes: {scope, name, type, title, description, writer, originThreadId?, updatedAt?, body}[], missing, foundInOtherScope?: {name, scope}[]}',
    );
    assert.notInclude(signatures, "clientRequestId");
    assert.include(signatures, "\n  unlink({ environmentId })\n");
    assert.match(
      signatures,
      /\nbrowser: for browser work, in place of starting a browser of your own/,
    );
    assert.match(signatures, /\ndevice: [^\n]+\n  list\(\): Promise</);
    // Each surface's lines name only what it takes.
    assert.match(
      signatures,
      /\nLocator \(every surface, as in Playwright\): (?:(?!contentFrame)[^\n])*; browser also contentFrame, evaluate\n/,
    );
    assert.match(signatures, /\n  Command: [^\n]+\n/);
    assert.include(
      signatures,
      "\n  Screen: screenshot, snapshot, getByRole, getByText, getByLabel, getByPlaceholder, getByTestId\n",
    );
  });

  it("filters withheld preview ops and disabled UI surfaces when capabilities are provided", () => {
    const browserCaps = new Set(["code-mode", "browser-use", "preview-driver"]);
    const filtered = CodeModeDocs.buildSignatures(browserCaps);
    assert.match(filtered, /\nbrowser: for browser work/);
    assert.notMatch(filtered, /\ndevice:/);
    assert.notMatch(filtered, /\ncomputer:/);
    assert.include(filtered, "\nLocator (every surface, as in Playwright):");
    assert.include(filtered, "\nexpect(locator):");
    const previewBlock = /\noni\.preview:\n([\s\S]*?)(?:\n[^\s]|$)/.exec(filtered)?.[1] ?? "";
    assert.isNotEmpty(previewBlock);
    for (const kept of ["  list(", "  close(", "  status(", "  open("]) {
      assert.include(previewBlock, kept);
    }
    for (const withheld of [
      "  navigate(",
      "  snapshot(",
      "  saveSnapshot(",
      "  act(",
      "  evaluate(",
      "  waitFor(",
    ]) {
      assert.notInclude(previewBlock, withheld);
    }

    const noUi = CodeModeDocs.buildSignatures(new Set(["code-mode"]));
    assert.notMatch(noUi, /\nbrowser:/);
    assert.notMatch(noUi, /\ndevice:/);
    assert.notMatch(noUi, /\ncomputer:/);
    assert.notInclude(noUi, "Locator (every surface, as in Playwright):");
    assert.notInclude(noUi, "expect(locator):");
    assert.include(noUi, "  navigate(");
    assert.include(noUi, "  snapshot(");
  });

  it("separates build-static core signatures from capability-dependent UI surfaces", () => {
    const core = CodeModeDocs.buildCoreSignatures();
    assert.include(core, "oni.threads:");
    assert.include(core, "oni.preview:");
    assert.include(core, "  navigate(");
    assert.notMatch(core, /\nbrowser:/);
    assert.notMatch(core, /\ndevice:/);
    assert.notMatch(core, /\ncomputer:/);

    assert.strictEqual(CodeModeDocs.buildSurfaceSignatures(new Set(["code-mode"])), "");
    const browserSurfaces = CodeModeDocs.buildSurfaceSignatures(
      new Set(["code-mode", "browser-use", "preview-driver"]),
    );
    assert.include(browserSurfaces, "browser: for browser work");
    assert.include(browserSurfaces, "Locator (every surface, as in Playwright):");
    assert.include(browserSurfaces, "use `browser.*` (`browser.page()`, `browser.obu`)");
    assert.notInclude(browserSurfaces, "device:");
  });

  it.effect(
    "writes read-only typings once per build, retains recent builds for snapshotted resumes, and sweeps >30d builds and >1h stagings",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const docs = yield* CodeModeDocs.CodeModeDocs;
        const now = 1_800_000_000_000;
        yield* TestClock.setTime(now);
        const docsRoot = `${config.stateDir}/code-mode-docs`;
        const { buildHash } = CodeModeDocs.buildDocFiles();
        const expiredBuild = `${docsRoot}/0000000000000000`;
        const recentBuild = `${docsRoot}/aaaaaaaaaaaaaaaa`;
        const expiredStaging = `${docsRoot}/${buildHash}.staging-999999`;
        const freshStaging = `${docsRoot}/${buildHash}.staging-999998`;
        const recentDate = DateTime.toDateUtc(DateTime.makeUnsafe(now - 60_000));
        for (const dir of [expiredBuild, recentBuild, expiredStaging, freshStaging]) {
          yield* fs.makeDirectory(`${dir}/oni.threads`, { recursive: true });
          yield* fs.writeFileString(`${dir}/core.d.ts`, "");
          yield* fs.writeFileString(`${dir}/oni.threads/read.d.ts`, "");
          yield* fs.chmod(`${dir}/core.d.ts`, 0o444);
          yield* fs.chmod(`${dir}/oni.threads/read.d.ts`, 0o444);
          yield* fs.utimes(dir, recentDate, recentDate);
        }
        // Nested 0555 subdirectory exercises recursive makeTreeWritable on Unix and Windows alike.
        yield* fs.chmod(`${expiredBuild}/oni.threads`, 0o555);
        yield* fs.chmod(expiredBuild, 0o555);
        yield* fs.writeFileString(`${docsRoot}/.DS_Store`, "");
        const expiredBuildDate = DateTime.toDateUtc(
          DateTime.makeUnsafe(now - CodeModeDocs.STALE_DOCS_MAX_AGE_MS - 60_000),
        );
        const expiredStagingDate = DateTime.toDateUtc(
          DateTime.makeUnsafe(now - CodeModeDocs.STALE_STAGING_MAX_AGE_MS - 60_000),
        );
        yield* fs.utimes(expiredBuild, expiredBuildDate, expiredBuildDate);
        yield* fs.utimes(expiredStaging, expiredStagingDate, expiredStagingDate);

        const first = yield* docs.ensure();
        assert.isFalse(yield* fs.exists(expiredBuild));
        assert.isFalse(yield* fs.exists(expiredStaging));
        // Recent builds, fresh stagings, and stray non-dir files stay intact.
        assert.isTrue(yield* fs.exists(recentBuild));
        assert.isTrue(yield* fs.exists(freshStaging));
        assert.isTrue(yield* fs.exists(`${docsRoot}/.DS_Store`));

        const again = yield* docs.ensure();
        assert.strictEqual(first.dir, again.dir);
        assert.strictEqual(first.signatures, again.signatures);
        assert.strictEqual(first.coreSignatures, again.coreSignatures);
        const filteredA = yield* docs.ensure(
          new Set(["browser-use", "preview-driver", "code-mode"]),
        );
        const filteredB = yield* docs.ensure(
          new Set(["code-mode", "preview-driver", "browser-use"]),
        );
        assert.strictEqual(filteredA.signatures, filteredB.signatures);
        assert.strictEqual(filteredA.coreSignatures, first.coreSignatures);
        assert.notStrictEqual(filteredA.signatures, first.signatures);
        assert.strictEqual(
          CodeModeDocs.cachedSurfaceSignatures(new Set(["device", "computer", "code-mode"])),
          CodeModeDocs.buildSurfaceSignatures(new Set(["device", "computer", "code-mode"])),
        );
        assert.include(
          CodeModeDocs.cachedSurfaceSignatures(new Set(["device", "computer", "code-mode"])),
          "device:",
        );
        assert.include(
          CodeModeDocs.cachedSurfaceSignatures(new Set(["device", "computer", "code-mode"])),
          "computer:",
        );
        const stat = yield* fs.stat(`${first.dir}/core.d.ts`);
        assert.strictEqual(stat.mode & 0o777, 0o444);
        assert.isTrue(yield* fs.exists(`${first.dir}/index.d.ts`));
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("caps retained recent build directories at STALE_DOCS_KEEP_MAX", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      const docs = yield* CodeModeDocs.CodeModeDocs;
      const docsRoot = `${config.stateDir}/code-mode-docs`;
      const now = 1_800_000_000_000;
      yield* TestClock.setTime(now);
      const totalExtra = CodeModeDocs.STALE_DOCS_KEEP_MAX + 3;
      const dirs: Array<string> = [];
      for (let i = 0; i < totalExtra; i++) {
        const dir = `${docsRoot}/${String(i).padStart(16, "0")}`;
        dirs.push(dir);
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* fs.writeFileString(`${dir}/core.d.ts`, "");
        yield* fs.chmod(`${dir}/core.d.ts`, 0o444);
        // Increasing mtime so lower indices are older and pruned first.
        const stamp = DateTime.toDateUtc(DateTime.makeUnsafe(now - (totalExtra - i) * 60_000));
        yield* fs.utimes(dir, stamp, stamp);
      }
      const ensured = yield* docs.ensure();
      assert.isTrue(yield* fs.exists(ensured.dir));
      const remaining = yield* fs.readDirectory(docsRoot);
      assert.strictEqual(remaining.length, CodeModeDocs.STALE_DOCS_KEEP_MAX);
      // Oldest 4 extra dirs were pruned (19 newest extra + 1 current = 20).
      for (const pruned of dirs.slice(0, 4)) {
        assert.isFalse(yield* fs.exists(pruned));
      }
      for (const kept of dirs.slice(4)) {
        assert.isTrue(yield* fs.exists(kept));
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it("rewrites flat tool names in runtime errors without escaping */ sequences", () => {
    assert.strictEqual(
      CodeModeDocs.rewriteFlatToolNames("Call preview_open for src/**/*.ts (cron */5 * * * *)"),
      "Call oni.preview.open for src/**/*.ts (cron */5 * * * *)",
    );
  });
});
