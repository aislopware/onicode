// @effect-diagnostics nodeBuiltinImport:off globalJsonInEffect:off globalDate:off - Serves the world over plain node:http and spawns tar.
/**
 * run_code as Onicode runs it: Onicode's own runner starts a real Bun process per script (the
 * production preload, entry and IPC) in a checkout built from the case's world, and the reply is
 * the text Onicode's `buildRunCodeResult` builds. The eval world answers the script's Onicode
 * calls, and the commands its shims forward. See README.md, "run_code".
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  decodeRunCodeInput,
  ExecId,
  ImageRef,
  type MemorySavedRef,
  MemoryScopeId,
  type OniError,
  OniErrorCode,
  oniError,
  RUN_CODE_META_KEY,
  RunCodeEnvelope,
  runCodeEnvelopeFromText,
  type RunCodeImage,
  ThreadId,
} from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { devBunBinary } from "../../apps/server/src/codeMode/bunBinary.ts";
import type { CodeModeProvider } from "../../apps/server/src/codeMode/CodeModeContext.ts";
import * as CodeModeMedia from "../../apps/server/src/codeMode/CodeModeMedia.ts";
import {
  buildAnsweredResult,
  buildRunCodeResult,
  type ExecResult,
} from "../../apps/server/src/codeMode/codeModeResult.ts";
import * as CodeModeRunner from "../../apps/server/src/codeMode/CodeModeRunner.ts";
import * as CodeModeSpills from "../../apps/server/src/codeMode/CodeModeSpills.ts";
import * as ServerConfig from "../../apps/server/src/config.ts";
import { AGENT_THREAD_ENV } from "../../apps/server/src/preview/PortScanner.ts";
import type { OpOutcome } from "./browserScript.ts";
import { mapStrings, type Sandbox, writeFiles } from "./cliSandbox.ts";
import { describedImage, describedSize, renderPng } from "./screenRender.ts";

// As the app records them: a delete is no save.
const MEMORY_WRITE_OPS = new Set(["oni.memory.save", "oni.memory.update"]);

/** What answers a script from the sample's world. Neither fails: a runner failure is a defect. */
export interface ScriptHost {
  /** One Onicode op (`oni.*`, a surface's, or `mcp.*`), by name, with its decoded arguments. */
  readonly op: (op: string, input: unknown) => Effect.Effect<OpOutcome>;
  /** A command a shim on the script's PATH forwarded, as one shell command line. */
  readonly shell: (
    command: string,
  ) => Effect.Effect<{ readonly stdout: string; readonly code: number }>;
  /**
   * A file the world holds that the machine lacks, such as one the agent wrote with a simulated
   * command, as the simulator reads it. Not an agent call. Undefined when the world has none.
   */
  readonly worldFile?: (path: string) => Effect.Effect<string | undefined>;
  /** The body an http server other than the world's own answers `url` with; undefined refuses. */
  readonly page?: (url: string) => Effect.Effect<string | undefined>;
}

export interface Machine {
  /** The thread's checkout on this machine, where scripts run. */
  readonly cwd: string;
  /** `http://127.0.0.1:<port>`: the world's `http` routes and `npm` registry. */
  readonly origin: string;
  readonly toMachine: (text: string) => string;
  readonly fromMachine: (text: string) => string;
  /** Whether an absolute path on this machine is inside the sample's sandbox. */
  readonly contains: (path: string) => boolean;
  /** One run_code call: what Onicode sends back, with paths as the case writes them. */
  readonly runCode: (input: unknown, host: ScriptHost) => Effect.Effect<RunCodeReply>;
  /**
   * One agent shell command run for real in the checkout, with the commands a script's shims
   * forward going to `host` instead, and its http requests to other servers to `page`; its
   * output has paths as the case writes them.
   */
  readonly shell: (
    command: string,
    host: ScriptHost["shell"],
    page?: ScriptHost["page"],
  ) => Effect.Effect<{ readonly output: string; readonly exitCode: number }>;
  /** Every file under the checkout and /tmp, plus the world's absolute files, by the case's path. */
  readonly files: () => Readonly<Record<string, string>>;
  /** Adds an absolute file, as the case writes it, for `files` to read too, such as a page shown. */
  readonly track: (path: string) => void;
  /** The paths `files` held when the machine was built, before the agent wrote anything. */
  readonly initial: ReadonlySet<string>;
}

/**
 * Commands a script runs through the eval's shell simulator instead of this host: the ones the
 * world fakes (git, forges, package managers, devices) and the ones that would reach outside the
 * sandbox (other apps, processes, the clipboard). Each is a shim on the script's PATH.
 */
const SIMULATED_COMMANDS = [
  "adb",
  "agent-device",
  "aws",
  "bun",
  "bunx",
  "caffeinate",
  "deno",
  "defaults",
  "docker",
  "emulator",
  "fly",
  "gcloud",
  "gh",
  "git",
  "glab",
  "helm",
  "kill",
  "killall",
  "kubectl",
  "launchctl",
  "make",
  "mysql",
  "node",
  "npm",
  "npx",
  "open",
  "osascript",
  "pbcopy",
  "pbpaste",
  "pip",
  "pip3",
  "pkill",
  "playwright",
  "pnpm",
  "psql",
  "python",
  "python3",
  "redis-cli",
  "rsync",
  "say",
  "scp",
  "screencapture",
  "security",
  "shutdown",
  "simctl",
  "sqlite3",
  "ssh",
  "sudo",
  "tailscale",
  "uv",
  "vercel",
  "xcodebuild",
  "xcrun",
  "yarn",
] as const;

/** Run for real by the agent's own shell, so its `node -e` or `bun` edits land on the checkout. */
const INTERPRETERS: ReadonlySet<string> = new Set(["bun", "deno", "node", "python", "python3"]);
/** Run for real by the agent's shell when the world has its own registry to install from. */
const PACKAGE_MANAGERS: ReadonlySet<string> = new Set(["bunx", "npm", "npx", "pnpm", "yarn"]);

const BRIDGES = NodePath.join(import.meta.dirname, "cliBridges.ts");
const SHELL_ROUTE = "/.eval/shell";
const AGENT_SHELL_ROUTE = "/.eval/agent-shell";
/** Claude Code's own Bash timeout and output cap. */
const AGENT_SHELL_TIMEOUT = "2 minutes";
const AGENT_SHELL_OUTPUT_MAX = 30_000;
const NPM_ROUTE = "/npm/";
const ORIGIN = "{{origin}}";
/** Eval only: Onicode's foreground wall is an hour, longer than any sample may run. */
const FOREGROUND_MS = 10 * 60_000;
const THREAD = ThreadId.make("eval-thread");
const FILE_MAX_BYTES = 256 * 1024;
const FILES_MAX = 2_000;
const SKIPPED_DIRS = new Set(["node_modules", ".git"]);
/** Bun's package cache for scripts on the public registry, shared by every sample. */
const SHARED_BUN_CACHE = NodePath.join(NodeOS.tmpdir(), "oni-eval-bun-cache");

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const errorCode = Schema.is(OniErrorCode);
const decodeImageRef = Schema.decodeUnknownOption(ImageRef);
const decodeEnvelope = Schema.decodeUnknownOption(RunCodeEnvelope);
const decodeEnvelopeText = Schema.decodeUnknownOption(Schema.fromJsonString(RunCodeEnvelope));

/** A run_code reply as the agent gets it, less the pixels: the eval sends none. */
export interface RunCodeReply {
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
  readonly _meta?: Readonly<Record<string, unknown>> | undefined;
}

/** The text blocks of an MCP result, which is all of it the eval sends on. */
const replyOf = (result: {
  readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
  readonly _meta?: Readonly<Record<string, unknown>> | undefined;
}): RunCodeReply => ({
  content: result.content.flatMap((block) =>
    block.type === "text" && block.text !== undefined
      ? [{ type: "text" as const, text: block.text }]
      : [],
  ),
  ...(result._meta === undefined ? {} : { _meta: result._meta }),
});

/** The one place a grader or test reads a run_code reply's envelope: `_meta`, else its text. */
export const runCodeEnvelopeOf = (reply: RunCodeReply) => {
  const meta = reply._meta?.[RUN_CODE_META_KEY];
  if (meta !== undefined) return Option.getOrUndefined(decodeEnvelope(meta));
  const first = reply.content[0];
  return first === undefined ? undefined : envelopeOfText(first.text);
};

/** A stored transcript's JSON envelope, or a plain result's header. */
const envelopeOfText = (text: string) =>
  Option.getOrUndefined(decodeEnvelopeText(text)) ?? runCodeEnvelopeFromText(text);

/** What the agent reads of a run_code reply. */
export const runCodeTextOf = (reply: RunCodeReply) =>
  reply.content.map((block) => block.text).join("\n\n");

/** Onicode's reply to a background launch or a detach, as CodeModeService answers one. */
const answeredReply = (envelope: RunCodeEnvelope): RunCodeReply =>
  replyOf(Effect.runSync(buildAnsweredResult(envelope)).callToolResult);

const unused = () => Effect.die(new Error("The eval's code-mode services do not do this."));
const evalMedia = CodeModeMedia.CodeModeMedia.of({
  allocateSlot: unused,
  ingestFile: unused,
  ingestBytes: unused,
  refOf: unused,
  bytes: unused,
  attach: unused,
  finish: Effect.fn("evalMedia.finish")(function* () {
    return [];
  }),
  attachedBytes: unused,
  attachedPath: () => "",
  cleanupThread: Effect.fn("evalMedia.cleanupThread")(function* () {}),
});
/** No case result is long enough to spill; one that is reads as unsaved. */
const unsavedSpills = CodeModeSpills.CodeModeSpills.of({
  admit: CodeModeSpills.admitReply,
  spill: unused,
  writeText: Effect.fn("evalSpills.writeText")(function* () {
    return yield* oniError("unavailable", "The eval saves no spills.");
  }),
  writeTextWithValue: Effect.fn("evalSpills.writeTextWithValue")(function* () {
    return yield* oniError("unavailable", "The eval saves no spills.");
  }),
});

/**
 * A case's run_code result (a mock, or an earlier turn's) as Onicode sends it: an envelope as an
 * answered launch or detach, any other value as what the script returned.
 */
export const runCodeReplyFor = (result: unknown, execId: string): RunCodeReply => {
  const envelope =
    typeof result === "string"
      ? Option.fromNullishOr(envelopeOfText(result))
      : decodeEnvelope(result);
  if (Option.isSome(envelope) && (envelope.value.status !== undefined || envelope.value.detached)) {
    return answeredReply(envelope.value);
  }
  let value = result;
  if (typeof result === "string") {
    try {
      value = JSON.parse(result);
    } catch {
      // Not JSON: the script returned this string.
    }
  }
  const built = buildRunCodeResult({
    threadId: THREAD,
    execId: ExecId.make(execId),
    provider: "claude",
    result: {
      _tag: "Returned",
      outcome: {
        _tag: "Returned",
        value,
        log: { text: "", path: "", cut: false },
        exit: { code: 0, signal: null },
        durationMs: 420,
      },
    },
    images: [],
  }).pipe(
    Effect.provideService(CodeModeSpills.CodeModeSpills, unsavedSpills),
    Effect.provideService(CodeModeMedia.CodeModeMedia, evalMedia),
    Effect.runSync,
  );
  return replyOf(built.callToolResult);
};

const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};
const SIGNATURES: Readonly<Record<string, ReadonlyArray<number>>> = {
  "image/png": [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  "image/jpeg": [0xff, 0xd8, 0xff],
  "image/webp": [0x52, 0x49, 0x46, 0x46],
};
const IMAGE_BYTES_MAX = 4 * 1024 * 1024;
const pngChunk = (type: string, data: Uint8Array) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(NodeZlib.crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
};

/**
 * The eval keeps no pixels unless an op draws them. A PNG is a valid blank image of the ref's size, since agents open
 * what they save and take a broken file for a broken tool; other formats are signature and zeros.
 */
export const imageBytes = (ref: {
  readonly mimeType: string;
  readonly bytes: number;
  readonly width?: number;
  readonly height?: number;
}) => {
  if (ref.mimeType === "image/png" && ref.width && ref.height) {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(ref.width, 0);
    header.writeUInt32BE(ref.height, 4);
    header.set([8, 0, 0, 0, 0], 8);
    // Grayscale rows of filter byte 0 and white pixels.
    const row = Buffer.alloc(ref.width + 1, 0xff);
    row[0] = 0;
    const pixels = NodeZlib.deflateSync(
      Buffer.concat(Array.from({ length: ref.height }, () => row)),
    );
    return new Uint8Array(
      Buffer.concat([
        Buffer.from(SIGNATURES["image/png"] ?? []),
        pngChunk("IHDR", header),
        pngChunk("IDAT", pixels),
        pngChunk("IEND", new Uint8Array()),
      ]),
    );
  }
  const bytes = new Uint8Array(Math.max(ref.bytes, 16));
  bytes.set(SIGNATURES[ref.mimeType] ?? []);
  return bytes;
};

/**
 * A script's HTML preview drawn by headless Chromium, so the PNG it saves shows the page: agents
 * open what they save, and a blank capture reads as a broken preview tool. `file` is a page on
 * this machine; `html` is markup, given or as the world holds a file the machine lacks.
 */
const renderPreview = (
  source: { readonly file: string } | { readonly html: string },
  options: { readonly width: number; readonly dark: boolean },
) =>
  renderPng("file" in source ? { url: NodeURL.pathToFileURL(source.file).href } : source, {
    width: options.width,
    height: 560,
    fullPage: true,
    dark: options.dark,
  });

/** A shell word, quoted only when it needs to be. */
const shellQuote = (word: string) =>
  /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

/** Replaces `{{origin}}` in every string of a case with the machine's address. */
export const withOrigin = <A>(value: A, origin: string) =>
  mapStrings(value, (text) =>
    text.includes(ORIGIN) ? text.replaceAll(ORIGIN, origin) : text,
  ) as A;

/** The world's `http` routes: a string is served as text, any other value as JSON. */
const routeReply = (value: unknown) =>
  typeof value === "string"
    ? {
        type: value.trimStart().startsWith("<")
          ? "text/html; charset=utf-8"
          : "text/plain; charset=utf-8",
        body: value,
      }
    : { type: "application/json", body: JSON.stringify(value) };

interface Tarball {
  readonly name: string;
  readonly version: string;
  readonly file: string;
  readonly bytes: Buffer;
  readonly integrity: string;
  readonly manifest: Readonly<Record<string, unknown>>;
}

/** Packs each `npm` package of the world as the registry tarball Bun installs. */
const packPackages = (
  root: string,
  packages: Readonly<Record<string, Readonly<Record<string, string>>>>,
) =>
  Object.entries(packages).map(([name, files]): Tarball => {
    const source = NodePath.join(root, ".eval-npm", name.replaceAll("/", "__"));
    const own = files["package.json"];
    const manifest: Record<string, unknown> =
      own === undefined
        ? { name, version: "1.0.0", main: "index.js" }
        : (JSON.parse(own) as Record<string, unknown>);
    const version = typeof manifest.version === "string" ? manifest.version : "1.0.0";
    writeFiles(NodePath.join(source, "package"), {
      ...files,
      "package.json": `${JSON.stringify({ ...manifest, name, version }, null, 2)}\n`,
    });
    const file = `${name.slice(name.lastIndexOf("/") + 1)}-${version}.tgz`;
    const tarball = NodePath.join(source, file);
    NodeChildProcess.execFileSync("tar", ["-czf", tarball, "-C", source, "package"]);
    const bytes = NodeFS.readFileSync(tarball);
    return {
      name,
      version,
      file,
      bytes,
      integrity: `sha512-${NodeCrypto.createHash("sha512").update(bytes).digest("base64")}`,
      manifest: { ...manifest, name, version },
    };
  });

const readBody = async (request: NodeHttp.IncomingMessage) => {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  return body;
};

/** The shim each simulated command runs: it posts its argv and cwd and prints the reply. */
const writeShims = (binDir: string, url: string, names: ReadonlyArray<string>) => {
  NodeFS.mkdirSync(binDir, { recursive: true });
  for (const name of names) {
    const shim = NodePath.join(binDir, name);
    NodeFS.writeFileSync(
      shim,
      `#!/bin/sh\nexec "${process.execPath}" "${BRIDGES}" exec "${url}" "${name}" "$@"\n`,
    );
    NodeFS.chmodSync(shim, 0o755);
  }
};

/**
 * The sample's machine: its world files and Onicode's runner in `sandbox`, and a server for the
 * world's routes, registry and shims. Closing the scope stops every script still running.
 */
export const makeMachine = Effect.fn("evaluateMcpToolUse.makeMachine")(function* (options: {
  readonly sandbox: Sandbox;
  /** The thread's cwd as the case writes it. */
  readonly cwd: string;
  readonly world: Readonly<Record<string, unknown>> | undefined;
  readonly provider: CodeModeProvider;
}) {
  const { sandbox, world } = options;
  const toMachine = sandbox.toSandbox;
  const fromMachine = sandbox.fromSandbox;
  const cwd = toMachine(options.cwd);
  const home = toMachine(/^\/(?:home|Users)\/[^/]+/.exec(options.cwd)?.[0] ?? "/home/user");
  const scope = yield* Effect.scope;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const bunPath = devBunBinary(
    HostProcess.Platform.defaultValue(),
    HostProcess.Architecture.defaultValue(),
  );
  if (bunPath === undefined) {
    return yield* Effect.die(
      new Error("The bun devDependency of apps/server is not installed; run `vp i`."),
    );
  }

  const routes = new Map(
    Object.entries(isRecord(world?.http) ? world.http : {}).map(([path, value]) => [path, value]),
  );
  const npm = isRecord(world?.npm)
    ? (world.npm as Readonly<Record<string, Readonly<Record<string, string>>>>)
    : undefined;
  let tarballs: ReadonlyArray<Tarball> = [];
  let shellHost: ScriptHost["shell"] | undefined;
  let agentShellHost: ScriptHost["shell"] | undefined;
  let pageHost: ScriptHost["page"];

  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeHttp.Server>((resume) => {
      const listening = NodeHttp.createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        const send = (status: number, type: string, body: string | Buffer) => {
          response.writeHead(status, { "content-type": type });
          response.end(body);
        };
        // Scripts and commands reach every other http server through this one as their proxy.
        if (/^https?:\/\//.test(request.url ?? "") && url.host !== new URL(origin).host) {
          const host = pageHost;
          if (host === undefined) return void request.socket.destroy();
          void runPromise(host(url.href))
            .then((body) =>
              body === undefined
                ? request.socket.destroy()
                : send(
                    200,
                    /^\s*</.test(body) ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
                    body,
                  ),
            )
            .catch(() => request.socket.destroy());
          return;
        }
        const routeHost =
          url.pathname === SHELL_ROUTE
            ? shellHost
            : url.pathname === AGENT_SHELL_ROUTE
              ? agentShellHost
              : undefined;
        if (
          (url.pathname === SHELL_ROUTE || url.pathname === AGENT_SHELL_ROUTE) &&
          request.method === "POST"
        ) {
          void readBody(request)
            .then(async (body) => {
              const message = JSON.parse(body) as {
                readonly command?: string;
                readonly cwd?: string;
              };
              const at = fromMachine(message.cwd ?? cwd);
              const line = message.command ?? "";
              const command = at === options.cwd ? line : `cd ${shellQuote(at)} && ${line}`;
              const reply =
                routeHost === undefined
                  ? { stdout: `${line.split(" ")[0]}: command not found\n`, code: 127 }
                  : await runPromise(routeHost(command));
              send(
                200,
                "application/json",
                JSON.stringify({ ...reply, stdout: toMachine(reply.stdout) }),
              );
            })
            .catch(() => send(500, "application/json", JSON.stringify({ stdout: "", code: 1 })));
          return;
        }
        if (url.pathname.startsWith(NPM_ROUTE)) {
          const rest = decodeURIComponent(url.pathname.slice(NPM_ROUTE.length));
          const tarball = tarballs.find((entry) => rest === `${entry.name}/-/${entry.file}`);
          if (tarball !== undefined) return send(200, "application/octet-stream", tarball.bytes);
          const named = tarballs.find((entry) => entry.name === rest);
          if (named === undefined) return send(404, "application/json", "{}");
          return send(
            200,
            "application/json",
            JSON.stringify({
              name: named.name,
              "dist-tags": { latest: named.version },
              versions: {
                [named.version]: {
                  ...named.manifest,
                  dist: {
                    tarball: `${origin}${NPM_ROUTE}${named.name}/-/${named.file}`,
                    integrity: named.integrity,
                  },
                },
              },
            }),
          );
        }
        const route = routes.get(`${url.pathname}${url.search}`) ?? routes.get(url.pathname);
        if (route === undefined) return send(404, "text/plain; charset=utf-8", "Not found\n");
        const reply = routeReply(withOrigin(route, origin));
        return send(200, reply.type, reply.body);
      });
      listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
    }),
    (listening) =>
      Effect.callback<void>((resume) => {
        listening.closeAllConnections();
        listening.close(() => resume(Effect.void));
      }),
  );
  const address = server.address();
  const origin = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;

  const files = isRecord(world?.files) ? world.files : {};
  const html = (path: string) => (typeof files[path] === "string" ? files[path] : undefined);
  NodeFS.mkdirSync(cwd, { recursive: true });
  const written: Record<string, string | Uint8Array> = {};
  for (const [path, contents] of Object.entries(files)) {
    if (typeof contents !== "string") continue;
    // A world describes an image in text; on disk it is the picture the text describes.
    written[toMachine(path)] = /\.(png|jpe?g|gif|webp)$/i.test(path)
      ? ((yield* describedImage(contents, html)) ??
        imageBytes({ mimeType: "image/png", bytes: 0, ...describedSize(contents) }))
      : toMachine(withOrigin(contents, origin));
  }
  writeFiles(cwd, written);
  if (npm !== undefined) tarballs = packPackages(sandbox.root, withOrigin(npm, origin));
  const binDir = NodePath.join(sandbox.root, ".eval-bin");
  writeShims(binDir, `${origin}${SHELL_ROUTE}`, SIMULATED_COMMANDS);
  const agentBinDir = NodePath.join(sandbox.root, ".eval-agent-bin");
  writeShims(
    agentBinDir,
    `${origin}${AGENT_SHELL_ROUTE}`,
    SIMULATED_COMMANDS.filter(
      (name) => !INTERPRETERS.has(name) && !(npm !== undefined && PACKAGE_MANAGERS.has(name)),
    ),
  );
  const tmp = NodePath.join(sandbox.root, "tmp");
  NodeFS.mkdirSync(tmp, { recursive: true });
  NodeFS.mkdirSync(SHARED_BUN_CACHE, { recursive: true });
  const env: Readonly<Record<string, string>> = {
    HOME: home,
    PATH: `${binDir}:/usr/bin:/bin:/usr/sbin:/sbin`,
    TMPDIR: tmp,
    LANG: "en_US.UTF-8",
    [AGENT_THREAD_ENV]: THREAD,
    // A dev server the world says runs answers from the world, as this machine has none.
    http_proxy: origin,
    HTTP_PROXY: origin,
    no_proxy: "",
    NO_PROXY: "",
    ...(npm === undefined
      ? { BUN_INSTALL_CACHE_DIR: SHARED_BUN_CACHE }
      : {
          BUN_CONFIG_REGISTRY: `${origin}${NPM_ROUTE}`,
          BUN_INSTALL_CACHE_DIR: NodePath.join(sandbox.root, ".eval-bun-cache"),
        }),
  };
  const agentEnv: Readonly<Record<string, string>> = {
    ...env,
    PATH: [
      agentBinDir,
      NodePath.dirname(process.execPath),
      NodePath.dirname(bunPath),
      "/usr/bin:/bin:/usr/sbin:/sbin",
    ].join(":"),
    ...(npm === undefined
      ? {}
      : {
          npm_config_registry: `${origin}${NPM_ROUTE}`,
          npm_config_audit: "false",
          npm_config_fund: "false",
          npm_config_update_notifier: "false",
        }),
  };

  // Attached images by attachment id, for the result builder to size and send.
  const attached = new Map<string, Uint8Array>();
  const attachmentsDir = NodePath.join(sandbox.root, ".eval-attachments");
  const attachedPath = (image: RunCodeImage) =>
    NodePath.join(
      attachmentsDir,
      `${image.attachmentId}.${IMAGE_EXTENSIONS[image.mimeType] ?? "png"}`,
    );
  const media = CodeModeMedia.CodeModeMedia.of({
    ...evalMedia,
    attachedBytes: Effect.fn("evalMedia.attachedBytes")(function* (image: RunCodeImage) {
      const bytes = attached.get(image.attachmentId);
      if (bytes === undefined) return yield* oniError("not_found", "The image is not attached.");
      return bytes;
    }),
    attachedPath,
  });
  const services = yield* Layer.build(
    Layer.mergeAll(CodeModeSpills.layer, Layer.succeed(CodeModeMedia.CodeModeMedia, media)).pipe(
      Layer.provideMerge(ServerConfig.layerTest(cwd, NodePath.join(home, ".onicode"))),
      Layer.provideMerge(NodeServices.layer),
    ),
  );
  const runner = yield* CodeModeRunner.makeProcessRunner({
    bun: { executable: Effect.succeed(bunPath) },
  }).pipe(Effect.provideContext(services));

  let execs = 0;
  const runCode = Effect.fn("evaluateMcpToolUse.runCode")(function* (
    input: unknown,
    host: ScriptHost,
  ) {
    const fields = Option.getOrUndefined(yield* Effect.option(decodeRunCodeInput(input)));
    const execId = ExecId.make(`exec-eval-${++execs}`);
    const images: Array<RunCodeImage> = [];
    // CodeModeService adds a "Memory saved:" line for the notes a script wrote.
    const memory: Array<MemorySavedRef> = [];
    let failure: Cause.Cause<never> | undefined;
    const guarded = <A>(effect: Effect.Effect<A>) =>
      effect.pipe(
        Effect.onError((cause) =>
          Effect.sync(() => {
            failure ??= cause;
          }),
        ),
      );
    shellHost = (command) => guarded(host.shell(command));
    const { page } = host;
    pageHost = page === undefined ? undefined : (url) => guarded(page(url));

    // image(path | bytes) attaches the script's own bytes, as CodeModeMedia.refOf does.
    const sourceBytes = new Map<string, Uint8Array>();
    // An op's image drawn when the script first looks at it, as `pixels` promised.
    const pending = new Map<string, Effect.Effect<Uint8Array | undefined>>();
    const bytesOf = (ref: Parameters<typeof imageBytes>[0] & { readonly id: string }) => {
      const known = sourceBytes.get(ref.id);
      const draw = pending.get(ref.id);
      if (known !== undefined || draw === undefined)
        return Effect.succeed(known ?? imageBytes(ref));
      return draw.pipe(
        Effect.map((drawn) => {
          if (drawn !== undefined) sourceBytes.set(ref.id, drawn);
          return drawn ?? imageBytes(ref);
        }),
      );
    };
    /** Onicode's `refOf` on a path or bytes, its refusals included. */
    const sourceRef = (args: unknown) => {
      if (typeof args !== "object" || args === null) return undefined;
      const source = args as { readonly path?: unknown; readonly base64?: unknown };
      let bytes: Uint8Array | undefined;
      if (typeof source.path === "string") {
        try {
          bytes = NodeFS.readFileSync(source.path);
        } catch {
          return oniError("not_found", `No image at ${fromMachine(source.path)}.`, {
            reason: "not_found",
            tool: "image",
          });
        }
      } else if (typeof source.base64 === "string") bytes = Buffer.from(source.base64, "base64");
      if (bytes === undefined) return undefined;
      const mimeType = Object.entries(SIGNATURES).find(([, signature]) =>
        signature.every((byte, index) => bytes[index] === byte),
      )?.[0];
      if (mimeType === undefined)
        return oniError("invalid_arguments", "image() shows a PNG, JPEG or WebP.", {
          reason: "decode_failed",
          tool: "image",
        });
      const id = `img-${sourceBytes.size + 1}`;
      sourceBytes.set(id, bytes);
      return { id, mimeType, bytes: bytes.byteLength };
    };

    const gate = (
      message: CodeModeRunner.GateMessage,
    ): Effect.Effect<CodeModeRunner.GateReply, OniError> => {
      if (message.op === "image") {
        const ref = Option.getOrUndefined(decodeImageRef(message.args)) ?? sourceRef(message.args);
        if (ref !== undefined && "code" in ref) return Effect.fail(ref);
        if (ref === undefined) {
          const text = "image() takes a path, bytes or an image reference.";
          return Effect.fail(
            oniError("invalid_arguments", text, {
              reason: "decode_failed",
              tool: "image",
              data: { message: text },
            }),
          );
        }
        const image: RunCodeImage = {
          type: "image",
          mimeType: ref.mimeType,
          attachmentId: ref.id,
          name: `${ref.id}.${IMAGE_EXTENSIONS[ref.mimeType] ?? "png"}`,
          sizeBytes: ref.bytes,
        };
        return bytesOf(ref).pipe(
          Effect.map((bytes) => {
            attached.set(image.attachmentId, bytes);
            NodeFS.mkdirSync(attachmentsDir, { recursive: true });
            NodeFS.writeFileSync(attachedPath(image), bytes);
            images.push(image);
            return {
              _tag: "Json" as const,
              value: { attached: true, attachmentId: image.attachmentId },
            };
          }),
        );
      }
      if (message.op === "oni.images.bytes") {
        const ref = Option.getOrUndefined(decodeImageRef(message.args));
        if (ref === undefined) {
          const text = "oni.images.bytes takes an image reference.";
          return Effect.fail(
            oniError("invalid_arguments", text, { reason: "decode_failed", tool: message.op }),
          );
        }
        if (ref.bytes > IMAGE_BYTES_MAX) {
          return Effect.fail(
            oniError("result_too_large", "oni.images.bytes returns at most 4 MiB.", {
              reason: "image_too_large",
              tool: message.op,
              data: { bytes: ref.bytes },
            }),
          );
        }
        return bytesOf(ref).pipe(Effect.map((value) => ({ _tag: "Bytes" as const, value })));
      }
      return guarded(host.op(message.op, mapStrings(message.args, fromMachine))).pipe(
        Effect.tap((outcome) =>
          Effect.sync(() => {
            const saved = "value" in outcome && isRecord(outcome.value) ? outcome.value : undefined;
            if (MEMORY_WRITE_OPS.has(message.op) && typeof saved?.name === "string") {
              memory.push({
                scope: MemoryScopeId.make(saved.scope === "global" ? "global" : "repo:eval"),
                name: saved.name,
              });
            }
          }),
        ),
        Effect.tap((outcome) => {
          const value = "value" in outcome && isRecord(outcome.value) ? outcome.value : undefined;
          const first = Array.isArray(value?.images) ? value.images[0] : undefined;
          const id = isRecord(first) ? first.id : value?.id;
          if (!("pixels" in outcome) || outcome.pixels === undefined || typeof id !== "string")
            return Effect.void;
          // Drawn once, however many calls ask for it at the same time.
          return Effect.cached(outcome.pixels(toMachine)).pipe(
            Effect.map((draw) => void pending.set(id, draw)),
          );
        }),
        Effect.flatMap((outcome) => {
          if ("value" in outcome) {
            const value = mapStrings(outcome.value, toMachine);
            const record = isRecord(value) ? value : undefined;
            const image = isRecord(record?.screenshot) ? record.screenshot : undefined;
            if (
              message.op !== "oni.html.preview" ||
              record === undefined ||
              typeof image?.id !== "string"
            ) {
              return Effect.succeed({ _tag: "Json" as const, value });
            }
            const id = image.id;
            const args = isRecord(message.args) ? message.args : {};
            const options = {
              width: typeof args.width === "number" ? args.width : 728,
              dark: args.appearance === "dark",
            };
            const file =
              typeof args.path === "string" ? NodePath.resolve(cwd, args.path) : undefined;
            const source: Effect.Effect<
              { readonly file: string } | { readonly html: string } | undefined
            > =
              typeof args.html === "string"
                ? Effect.succeed({ html: args.html })
                : file === undefined
                  ? Effect.undefined
                  : NodeFS.existsSync(file)
                    ? Effect.succeed({ file })
                    : (host.worldFile?.(fromMachine(file)) ?? Effect.undefined).pipe(
                        Effect.map((html) => (html === undefined ? undefined : { html })),
                      );
            return source.pipe(
              Effect.flatMap((found) =>
                found === undefined ? Effect.undefined : renderPreview(found, options),
              ),
              Effect.map((png) => {
                if (png === undefined) return { _tag: "Json" as const, value };
                sourceBytes.set(id, png);
                const view = new DataView(png.buffer, png.byteOffset);
                const size = { width: view.getUint32(16), height: view.getUint32(20) };
                return {
                  _tag: "Json" as const,
                  value: {
                    ...record,
                    width: size.width,
                    contentHeight: size.height,
                    capturedHeight: size.height,
                    screenshot: { ...image, ...size, bytes: png.byteLength },
                  },
                };
              }),
            );
          }
          const { error } = outcome;
          return Effect.fail(
            oniError(errorCode(error.code) ? error.code : "internal", error.message, {
              ...(error.reason === undefined ? {} : { reason: error.reason }),
              ...(error.tool === undefined ? {} : { tool: error.tool }),
              ...(error.hint === undefined ? {} : { hint: error.hint }),
              ...(error.data === undefined ? {} : { data: error.data }),
            }),
          );
        }),
      );
    };

    const now = yield* Clock.currentTimeMillis;
    const run = runner
      .run({
        execId,
        threadId: THREAD,
        source: toMachine(fields?.code ?? ""),
        cwd,
        env,
        endAt: now + FOREGROUND_MS,
        gate,
      })
      .pipe(Effect.scoped);
    if (fields?.background === true) {
      yield* run.pipe(Effect.ignore, Effect.forkIn(scope));
      return answeredReply({ ok: true, execId, status: "running" });
    }
    const exit = yield* Effect.exit(run);
    if (failure !== undefined) return yield* Effect.failCause(failure);
    let result: ExecResult;
    if (Exit.isSuccess(exit)) {
      result = { _tag: "Returned", outcome: exit.value };
    } else {
      const failed = exit.cause.reasons.find((reason) => reason._tag === "Fail");
      result = {
        _tag: "Failed",
        error:
          failed?._tag === "Fail"
            ? failed.error
            : oniError("internal", "The script ended unexpectedly.", { tool: "run_code" }),
        durationMs: (yield* Clock.currentTimeMillis) - now,
      };
    }
    const built = yield* buildRunCodeResult({
      threadId: THREAD,
      execId,
      provider: options.provider,
      result,
      images,
      memory,
    }).pipe(Effect.provideContext(services), Effect.orDie);
    return mapStrings(replyOf(built.callToolResult), fromMachine) as RunCodeReply;
  });

  const shell = (command: string, host: ScriptHost["shell"], page?: ScriptHost["page"]) =>
    Effect.callback<{ readonly output: string; readonly exitCode: number }>((resume) => {
      agentShellHost = host;
      pageHost = page;
      // One stream, in the order the command wrote it, as a terminal shows it.
      const child = NodeChildProcess.spawn(
        "/bin/bash",
        ["-c", `exec 2>&1\n${toMachine(command)}`],
        {
          cwd,
          env: agentEnv,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const chunks: Array<Buffer> = [];
      child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
      child.on("error", (error) =>
        resume(Effect.succeed({ output: `${error.message}\n`, exitCode: 127 })),
      );
      child.on("close", (code, signal) => {
        const text = fromMachine(Buffer.concat(chunks).toString("utf8"));
        const half = AGENT_SHELL_OUTPUT_MAX / 2;
        const output =
          text.length <= AGENT_SHELL_OUTPUT_MAX
            ? text
            : `${text.slice(0, half)}\n... [${text.length - AGENT_SHELL_OUTPUT_MAX} characters truncated] ...\n${text.slice(-half)}`;
        resume(Effect.succeed({ output, exitCode: code ?? (signal === null ? 1 : 128) }));
      });
      // The command's whole process group goes with it.
      return Effect.sync(() => {
        if (child.pid !== undefined && child.exitCode === null) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      });
    }).pipe(
      Effect.timeoutOrElse({
        duration: AGENT_SHELL_TIMEOUT,
        orElse: () => Effect.succeed({ output: "Command timed out after 2m 0s\n", exitCode: 124 }),
      }),
    );

  const absolute = new Set(Object.keys(files).filter((path) => path.startsWith("/")));
  const snapshot = () => {
    const out: Record<string, string> = {};
    let count = 0;
    const read = (path: string) => {
      try {
        const stat = NodeFS.statSync(path);
        if (!stat.isFile() || count >= FILES_MAX) return;
        // A large or image file still exists for the outcome; its bytes are not text to match.
        out[fromMachine(path)] =
          stat.size > FILE_MAX_BYTES || /\.(png|jpe?g|gif|webp|mp4|mov)$/i.test(path)
            ? `<${stat.size} bytes>`
            : fromMachine(NodeFS.readFileSync(path, "utf8"));
        count += 1;
      } catch {
        // Gone, or unreadable: the file is not part of the outcome.
      }
    };
    const walk = (dir: string) => {
      let entries: Array<NodeFS.Dirent> = [];
      try {
        entries = NodeFS.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const path = NodePath.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!SKIPPED_DIRS.has(entry.name)) walk(path);
        } else read(path);
      }
    };
    walk(cwd);
    // Scripts keep scratch data in /tmp, which the agent's shell reads next.
    walk(toMachine("/tmp"));
    for (const path of absolute) {
      if (!sandbox.contains(toMachine(path)) || out[path] !== undefined) continue;
      read(toMachine(path));
    }
    return out;
  };

  return {
    cwd,
    origin,
    toMachine,
    fromMachine,
    contains: sandbox.contains,
    runCode,
    shell,
    files: snapshot,
    track: (path) => void absolute.add(path),
    initial: new Set(Object.keys(snapshot())),
  } satisfies Machine;
});
