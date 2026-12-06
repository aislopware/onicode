// @effect-diagnostics nodeBuiltinImport:off - resolves the tsrs platform package's binary by path.
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { oniError, type OniError } from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as CodeModeDocs from "./CodeModeDocs.ts";
import { wrapScript } from "./CodeModeManifestAnalyser.ts";

export interface TypeCheckInput {
  /** The raw script, wrapped here as the analyser wraps it, unless `wrapped`. */
  readonly code: string;
  /** Written beside `script.ts`; entries under `node_modules/` resolve as packages, others are listed. */
  readonly extraDts: ReadonlyArray<{ readonly path: string; readonly text: string }>;
  /** 3b: `code` is already wrapped; positions map back through `sourceMap`. */
  readonly wrapped?: true;
  /** `code` line (index + 1) → the user's line, 0 for generated text. */
  readonly sourceMap?: ReadonlyArray<number>;
}

export interface TypeDiagnostic {
  /** Absent for a position in generated text, such as a generated import. */
  readonly line?: number;
  readonly column?: number;
  readonly message: string;
}

const CHECK_BUDGET = "20 seconds";
const DIAGNOSTICS_MAX = 20;

const TSRS_PLATFORM_PACKAGES: Readonly<Record<string, string>> = {
  "darwin-arm64": "@tsrs/darwin-arm64",
  "linux-x64": "@tsrs/linux-x64-gnu",
  "win32-x64": "@tsrs/win32-x64",
};

const requireTsrs = NodeModule.createRequire(import.meta.url);
const unpacked = (path: string) => path.replace(/\.asar([\\/])/, ".asar.unpacked$1");

/**
 * The `tsrs` binary, as tsrs's own `getExePath.js` finds it, without loading its JS: `TSRS_BINARY`,
 * else the platform package beside this module, else beside the `tsrs` package (pnpm nests it).
 */
export const resolveTsrsBinary = (input: {
  readonly override: string | undefined;
  readonly platform: string;
  readonly arch: string;
}): string | undefined => {
  if (input.override !== undefined && input.override.length > 0) return input.override;
  const pkg = TSRS_PLATFORM_PACKAGES[`${input.platform}-${input.arch}`];
  if (pkg === undefined) return undefined;
  const exe = input.platform === "win32" ? "tsrs.exe" : "tsrs";
  const attempts = [
    () => requireTsrs.resolve(`${pkg}/package.json`),
    () =>
      NodeModule.createRequire(requireTsrs.resolve("tsrs/package.json")).resolve(
        `${pkg}/package.json`,
      ),
  ];
  for (const attempt of attempts) {
    try {
      return unpacked(NodePath.join(NodePath.dirname(attempt()), exe));
    } catch {
      // Try the next location.
    }
  }
  return undefined;
};

/** `<file>(<line>,<col>): error TS<code>: <message>`, the `--pretty false` form. */
const DIAGNOSTIC_LINE = /^(.+?)\((\d+),(\d+)\): error TS\d+: (.*)$/;

/** The script's diagnostics, in the user's lines: through `lineMap`, else past the wrap's header. */
const parseDiagnostics = (
  output: string,
  scriptFile: string,
  headerLines: number,
  lineMap: ReadonlyArray<number> | undefined,
): ReadonlyArray<TypeDiagnostic> =>
  output
    .split(/\r?\n/)
    .flatMap((line) => {
      const match = DIAGNOSTIC_LINE.exec(line);
      if (match === null || match[1]!.replace(/\\/g, "/") !== scriptFile) return [];
      const message = match[4]!;
      if (lineMap === undefined) {
        return [
          {
            line: Math.max(1, Number(match[2]) - headerLines),
            column: Number(match[3]),
            message,
          },
        ];
      }
      const mapped = lineMap[Number(match[2]) - 1] ?? 0;
      return [mapped === 0 ? { message } : { line: mapped, column: Number(match[3]), message }];
    })
    .slice(0, DIAGNOSTICS_MAX);

const tsconfig = (files: ReadonlyArray<string>, extra: ReadonlyArray<string>) =>
  JSON.stringify(
    {
      compilerOptions: {
        target: "es2024",
        module: "esnext",
        moduleResolution: "bundler",
        moduleDetection: "force",
        lib: ["es2026", "esnext.disposable"],
        types: [],
        noEmit: true,
        skipLibCheck: true,
        strict: true,
        noImplicitAny: false,
        strictNullChecks: false,
        useUnknownInCatchVariables: false,
      },
      files: [...files.map((file) => `../${file}`), ...extra, "script.ts"],
    },
    null,
    2,
  );

export class CodeModeTypeCheck extends Context.Service<
  CodeModeTypeCheck,
  {
    /** Fails `invalid_arguments { type_error }` on the script's own diagnostics; never on its own trouble. */
    readonly check: (input: TypeCheckInput) => Effect.Effect<void, OniError>;
  }
>()("onicode/codeMode/CodeModeTypeCheck") {}

const make = Effect.gen(function* () {
  const docs = yield* CodeModeDocs.CodeModeDocs;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const override = yield* Config.String("TSRS_BINARY").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );
  const binary = resolveTsrsBinary({
    override,
    platform: yield* HostProcess.Platform,
    arch: yield* HostProcess.Architecture,
  });
  if (binary === undefined) {
    yield* Effect.logWarning("code mode type-check is off: no tsrs binary for this platform");
  }

  const run = Effect.fnUntraced(function* (cwd: string, execDir: string) {
    const child = yield* spawner.spawn(
      ChildProcess.make(binary!, ["-p", `${execDir}/tsconfig.json`, "--pretty", "false"], {
        cwd,
        shell: false,
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const [stdout, stderr] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    return `${stdout}\n${stderr}`;
  }, Effect.scoped);

  const check = Effect.fn("CodeMode.typeCheck")(function* (input: TypeCheckInput) {
    if (binary === undefined) return;
    let source = input.code;
    let headerLines = 0;
    if (input.wrapped !== true) {
      const wrapped = wrapScript(input.code);
      // The analyser reports a script that does not parse; nothing to add here.
      if ("error" in wrapped) return;
      source = wrapped.wrapped;
      headerLines = 1;
    }
    const outcome = yield* Effect.gen(function* () {
      const copy = yield* docs.ensureTypeCheckCopy();
      const execDir = `exec-${NodeCrypto.randomUUID()}`;
      const root = path.join(copy.dir, execDir);
      yield* Effect.acquireRelease(fs.makeDirectory(root, { recursive: true }), () =>
        fs.remove(root, { recursive: true, force: true }).pipe(Effect.ignore),
      );
      const listed: Array<string> = [];
      for (const entry of input.extraDts) {
        const target = path.join(root, entry.path);
        const relative = path.relative(root, target);
        if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
          yield* Effect.logWarning("code mode type-check skipped a file outside its folder", {
            path: entry.path,
          });
          continue;
        }
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        yield* fs.writeFileString(target, entry.text);
        if (!entry.path.startsWith("node_modules/")) listed.push(entry.path);
      }
      yield* fs.writeFileString(path.join(root, "script.ts"), source);
      yield* fs.writeFileString(path.join(root, "tsconfig.json"), tsconfig(copy.files, listed));
      const output = yield* run(copy.dir, execDir).pipe(Effect.timeoutOption(CHECK_BUDGET));
      return Option.map(output, (text) =>
        parseDiagnostics(text, `${execDir}/script.ts`, headerLines, input.sourceMap),
      );
    }).pipe(Effect.scoped, Effect.result);

    if (outcome._tag === "Failure") {
      yield* Effect.logWarning("code mode type-check skipped", { error: String(outcome.failure) });
      return;
    }
    if (Option.isNone(outcome.success)) {
      yield* Effect.logWarning("code mode type-check skipped: over its 20 s budget");
      return;
    }
    const diagnostics = outcome.success.value;
    if (diagnostics.length === 0) return;
    return yield* oniError(
      "invalid_arguments",
      `The script does not type-check: ${diagnostics
        .slice(0, 3)
        .map((entry) =>
          entry.line === undefined ? entry.message : `line ${entry.line}: ${entry.message}`,
        )
        .join("; ")}`,
      { reason: "type_error", tool: "run_code", data: { diagnostics } },
    );
  });

  return CodeModeTypeCheck.of({ check });
});

export const layer = Layer.effect(CodeModeTypeCheck, make);
