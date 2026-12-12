// @effect-diagnostics nodeBuiltinImport:off - Vite config reads src/icons/index.ts synchronously.
import * as NodeFS from "node:fs";
import { vite as gtCompiler } from "@generaltranslation/compiler";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { playwright } from "vite-plus/test/browser-playwright";
import {
  configDefaults,
  defineProject,
  type TestProjectInlineConfiguration,
} from "vite-plus/test/config";
import "vite-plus/test/config";
import { defineConfig, type Plugin } from "vite-plus";
import * as Hash from "effect/Hash";
import pkg from "./package.json" with { type: "json" };
import pdfjsPkg from "pdfjs-dist/package.json" with { type: "json" };

import { cliTestFiles } from "../../scripts/lib/cli-test-files";
import { loadRepoEnv } from "../../scripts/lib/public-config";
import { thirdPartyLicensesPlugin } from "../../scripts/lib/third-party-licenses";
import { FrozenBrowserWatchdog } from "./test/frozenBrowserWatchdog";
import { WeightedShardSequencer } from "./test/weightedShardSequencer";
import { bootSplashMarkPlugin } from "./vite/bootSplashMark";
import { desktopFrontendPlugin } from "./vite/desktopFrontend";
import { warmBundledDevPlugin } from "./vite/warmBundledDev";

const repoEnv = loadRepoEnv();
// Browser test pages whose primary button a test pressed and has not released.
const heldPointers = new WeakSet<object>();
Object.assign(process.env, repoEnv);

const port = Number(process.env.PORT ?? 5733);
const DEV_HOST = "127.0.0.1";
const configuredReleaseChannel = process.env.VITE_RELEASE_CHANNEL?.trim() || "";
const configuredAppVersion = process.env.APP_VERSION?.trim() || pkg.version;
const configuredDesktopUpdateRepository =
  process.env.ONICODE_DESKTOP_UPDATE_REPOSITORY?.trim() ||
  process.env.GITHUB_REPOSITORY?.trim() ||
  "";
const sourcemapEnv = process.env.ONICODE_WEB_SOURCEMAP?.trim().toLowerCase();

const bundledDevEnv = process.env.ONICODE_BUNDLED_DEV?.trim().toLowerCase();
const bundledDev = bundledDevEnv === "1" || bundledDevEnv === "true";

// Bundled dev and `build --watch` pass Rolldown `exclude` but not Vite's default `ignored`, so
// they watch node_modules. Those files are pnpm-store hardlinks shared by every worktree, so each
// `vp i` or worktree removal elsewhere rebuilds every long-running server and leaks native memory.
const rolldownWatchExclude = [/[\\/]node_modules[\\/]/];

const buildSourcemap: boolean | "hidden" =
  sourcemapEnv === "0" || sourcemapEnv === "false"
    ? false
    : sourcemapEnv === "hidden"
      ? "hidden"
      : true;

const unitTestProject = {
  extends: true,
  test: {
    name: "unit",
    include: ["src/**/*.test.{ts,tsx}", "test/**/*.test.ts"],
    exclude: ["**/*.browser.test.{ts,tsx}"],
    hookTimeout: 15_000,
    testTimeout: 15_000,
    setupFiles: [
      "../../packages/shared/src/testing/longTempDir.ts",
      "../../packages/shared/src/testing/providerEnv.ts",
      "../../packages/shared/src/testing/gitEnv.ts",
    ],
  },
} satisfies TestProjectInlineConfiguration;

// Starting the browser project costs several seconds; skip whichever project
// a run of named test files does not need.
const namedTestFiles = await cliTestFiles();
const namesBrowserTest = namedTestFiles?.some((file) => /\.browser\.test\.tsx?$/.test(file));
const namesUnitTest = namedTestFiles?.some((file) => !/\.browser\.test\.tsx?$/.test(file));

// Hash checkout paths to ports 20000-23999; Vitest's fixed port collides under inherited strictPort.
// Stay below ephemeral ranges: Windows reserves Hyper-V/WSL blocks there and EACCES is not skipped.
const browserTestApiPort = 20_000 + ((Hash.string(import.meta.dirname) >>> 0) % 4_000);

// The file previews import these lazily, mostly inside workers the dependency scan does not
// follow. Found late, each one re-optimizes and reloads the page, in dev and mid test run.
const lazyPreviewDependencies = [
  "saxes",
  "@noble/ciphers/aes.js",
  "@noble/hashes/hmac.js",
  "@noble/hashes/legacy.js",
  "@noble/hashes/pbkdf2.js",
  "@noble/hashes/sha2.js",
  "@noble/hashes/utils.js",
  "@betteroffice/docx/editor",
  "@betteroffice/docx/layout",
  "@betteroffice/docx/layout/render",
  "@betteroffice/docx/yrs",
  "@betteroffice/fonts",
  "@betteroffice/pptx",
  "@betteroffice/xlsx",
  "@betteroffice/xlsx/headless",
  "fast-xml-parser",
  "parse5",
  "entities",
  "dompurify",
  "fflate",
  "pdfjs-dist",
  "sql.js",
  "tiff",
];

// CI caches apps/web/node_modules/.vite across PRs. Keeping icon subpaths in optimizeDeps.include
// ties Vite's prebundle hash to src/icons/index.ts so new icons never reload mid-browser-test.
const iconSubpathDependencies = Array.from(
  NodeFS.readFileSync(new URL("./src/icons/index.ts", import.meta.url), "utf8").matchAll(
    /from\s+"(@hugeicons\/core-free-icons\/[^"]+)"/g,
  ),
).flatMap((match) => (match[1] ? [match[1]] : []));

const browserTestProject = {
  extends: true,
  optimizeDeps: {
    include: [
      "vite-plus/test/browser",
      "@base-ui/react/autocomplete",
      "@effect/vitest",
      "@onicode/shared > mdast-util-directive",
      "@onicode/shared > micromark-extension-directive",
      "@onicode/shared > micromark-util-character",
      "@pierre/diffs/ssr",
      "effect/testing",
      ...iconSubpathDependencies,
      ...lazyPreviewDependencies,
    ],
  },
  test: {
    name: "browser",
    include: ["src/**/*.browser.test.{ts,tsx}"],
    hookTimeout: 15_000,
    testTimeout: 15_000,
    setupFiles: ["./test/browserSetup.ts"],
    api: { port: browserTestApiPort, strictPort: false },
    browser: {
      enabled: true,
      headless: true,
      // The host's locale would leak into number and date formatting; CI runs en-US.
      provider: playwright({ contextOptions: { locale: "en-US" } }),
      instances: [{ browser: "chromium" }],
      screenshotFailures: false,
      commands: {
        // Playwright's mouse outlives each test, so whatever mounts under its last
        // position starts hovered. test/browserSetup.ts parks it off the page before each test.
        resetPointer: async ({ page }) => {
          await page.mouse.move(-1, -1);
        },
        // userEvent.click moves the mouse first; this presses wherever it already is.
        pressPointer: async ({ page }) => {
          await page.mouse.down();
          await page.mouse.up();
        },
        // A press held across a render: userEvent only offers whole clicks.
        pointerDown: async ({ page }) => {
          heldPointers.add(page);
          await page.mouse.down();
        },
        pointerUp: async ({ page }) => {
          heldPointers.delete(page);
          await page.mouse.up();
        },
        // A timed-out test leaves its held button pressed for the next one.
        resetPage: async ({ page }) => {
          if (heldPointers.delete(page)) await page.mouse.up();
          await page.mouse.move(-1, -1);
        },
      },
    },
  },
} satisfies TestProjectInlineConfiguration;

// A static import cycle between chunks can run a chunk before the values it imports exist,
// which blanks the app at boot. Fail the build instead of shipping it.
function chunkCycleGuardPlugin(): Plugin {
  return {
    name: "onicode:chunk-cycle-guard",
    apply: "build",
    generateBundle(_options, bundle) {
      const done = new Set<string>();
      const visit = (fileName: string, path: string[]) => {
        if (done.has(fileName)) return;
        const start = path.indexOf(fileName);
        if (start !== -1) {
          this.error(`Chunk import cycle: ${[...path.slice(start), fileName].join(" -> ")}`);
        }
        const chunk = bundle[fileName];
        if (chunk?.type !== "chunk") return;
        for (const imported of chunk.imports) visit(imported, [...path, fileName]);
        done.add(fileName);
      };
      for (const fileName of Object.keys(bundle)) visit(fileName, []);
    },
  };
}

// Vite emits every `new URL("x.wasm", import.meta.url)` it sees before tree-shaking, so engines we
// never call (Office "lean" and preflight WASM) still ship in every server archive. A hashed name can
// only be loaded by output that spells it; unhashed ones (PDF.js decoders) are looked up by name.
function dropUnreferencedAssetsPlugin(): Plugin {
  return {
    name: "onicode:drop-unreferenced-assets",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      const files = Object.values(bundle);
      const candidates = files
        .filter(
          (file) =>
            file.type === "asset" &&
            /\.(?:wasm|m?js)$/.test(file.fileName) &&
            !file.names.some((name) => file.fileName.endsWith(`/${name}`)),
        )
        .map(({ fileName }) => ({
          fileName,
          name: fileName.slice(fileName.lastIndexOf("/") + 1),
          referencedBy: new Set<string>(),
        }));
      if (candidates.length === 0) return;

      // A suffix lookup lets us check each extension occurrence without rescanning the bundle per asset.
      const suffixLength = candidates.reduce(
        (length, { name }) => Math.min(length, name.length),
        12,
      );
      const candidatesBySuffix = new Map<string, typeof candidates>();
      for (const candidate of candidates) {
        const suffix = candidate.name.slice(-suffixLength);
        const matches = candidatesBySuffix.get(suffix);
        if (matches) matches.push(candidate);
        else candidatesBySuffix.set(suffix, [candidate]);
      }

      const decoder = new TextDecoder();
      for (const file of files) {
        const content = file.type === "chunk" ? file.code : file.source;
        if (
          typeof content !== "string" &&
          !/\.(?:m?js|css|html|json|webmanifest)$/.test(file.fileName)
        )
          continue;

        const source = typeof content === "string" ? content : decoder.decode(content);
        for (const match of source.matchAll(/\.(?:wasm|m?js)/g)) {
          const end = match.index + match[0].length;
          const matches = candidatesBySuffix.get(source.substring(end - suffixLength, end));
          for (const candidate of matches ?? []) {
            if (candidate.fileName !== file.fileName && source.endsWith(candidate.name, end)) {
              candidate.referencedBy.add(file.fileName);
            }
          }
        }
      }

      let removed = true;
      while (removed) {
        removed = false;
        for (const candidate of candidates) {
          const referenced = Array.from(candidate.referencedBy).some(
            (fileName) => fileName in bundle,
          );
          if (referenced || !(candidate.fileName in bundle)) continue;
          delete bundle[candidate.fileName];
          delete bundle[`${candidate.fileName}.map`];
          removed = true;
        }
      }
    },
  };
}

// @betteroffice/fonts-cjk lists each CJK face twice: whole (`<Face>.otf.zst`) and as progressive
// slices (`<Face>/...`), 27 MB each. Our Office previews hand the engines whole faces through
// `loadBundledFontBytes` and never a sliced provider, so only the whole files are ever fetched.
const CJK_SLICE_ENTRY = /^[ \t]*"[^"\n/]+\/[^"\n]*": \(\) => new URL\([^\n]*\),?[ \t]*$/gm;
function wholeCjkFontsOnlyPlugin(): Plugin {
  return {
    name: "onicode:whole-cjk-fonts-only",
    transform(code, id) {
      if (!/[/\\]@betteroffice[/\\]fonts-cjk[/\\]dist[/\\]index\.js$/.test(id)) return;
      const stripped = code.replace(CJK_SLICE_ENTRY, "");
      if (stripped === code) this.warn("found no CJK font slice entries to drop");
      return { code: stripped, map: null };
    },
  };
}

// Bundled dev never evicts emitted files from memory (vitejs/vite#23781), so hashed names keep
// a copy of every changed chunk from every rebuild. Fixed names overwrite the previous copy.
function bundledDevStableNamesPlugin(): Plugin {
  return {
    name: "onicode:bundled-dev-stable-names",
    apply: "serve",
    outputOptions: (options) => ({
      ...options,
      chunkFileNames: "assets/[name].js",
      assetFileNames: "assets/[name][extname]",
    }),
  };
}

export default defineConfig(() => {
  return {
    run: {
      tasks: {
        // A local tsbuildinfo is leftover build state, not a typecheck input.
        typecheck: {
          command: "effect-tsgo tsrs --noEmit",
          cache: { input: [{ auto: true }, "!*.tsbuildinfo"] },
        },
      },
    },
    assetsInclude: ["**/*.wasm"],
    plugins: [
      desktopFrontendPlugin(),
      chunkCycleGuardPlugin(),
      dropUnreferencedAssetsPlugin(),
      wholeCjkFontsOnlyPlugin(),
      bootSplashMarkPlugin(),
      thirdPartyLicensesPlugin({
        bundleName: "web",
        configFile: new URL("../../third-party-licenses.config.json", import.meta.url),
        packageManifests: [
          { bundle: "web", path: new URL("./package.json", import.meta.url) },
          { bundle: "server", path: new URL("../server/package.json", import.meta.url) },
          { bundle: "desktop", path: new URL("../desktop/package.json", import.meta.url) },
        ],
      }),
      tanstackRouter({ autoCodeSplitting: true }),
      // Hashes each <T> and message template before React Compiler reads the file. Builds only until generaltranslation/gt#3093: it doubles dev start, and the runtime computes the same hashes.
      { ...gtCompiler(), apply: "build" },
      react({ compiler: true }),
      tailwindcss(),
      warmBundledDevPlugin(),
      bundledDev ? bundledDevStableNamesPlugin() : undefined,
    ],
    optimizeDeps: {
      include: [
        "@pierre/diffs",
        "@pierre/diffs/edit",
        "@pierre/diffs/react",
        "@pierre/diffs/worker/worker.js",
        "@onicode/client-runtime > @zip.js/zip.js/index-native.cjs",
        "@onicode/shared > mdast-util-directive",
        "@onicode/shared > micromark-extension-directive",
        "@onicode/shared > micromark-util-character",
        "effect/Array",
        "effect/Order",
        "react-dom/client",
        ...iconSubpathDependencies,
        ...lazyPreviewDependencies,
      ],
    },
    define: {
      "import.meta.env.ONICODE_DESKTOP_UPDATE_REPOSITORY": JSON.stringify(
        configuredDesktopUpdateRepository,
      ),
      "import.meta.env.VITE_RELEASE_CHANNEL": JSON.stringify(configuredReleaseChannel),
      "import.meta.env.APP_VERSION": JSON.stringify(configuredAppVersion),
      // Builds without a Sentry project drop the renderer's reporting chunk entirely.
      "import.meta.env.ONICODE_SENTRY_BUILD": JSON.stringify(
        (repoEnv.ONICODE_SENTRY_DESKTOP_DSN?.trim() ?? "") !== "",
      ),
    },
    resolve: {
      tsconfigPaths: true,
      dedupe: ["react", "react-dom"],
    },
    // Dev transforms default to esnext, so Safari gets `using` it cannot parse.
    // Mirror the build's baseline-widely-available list; Oxc lowers `using` for
    // chrome111 (its compat data has no Safari entry, so safari16.4 alone won't).
    oxc: {
      target: ["chrome111", "edge111", "firefox114", "safari16.4", "ios16.4"],
    },
    experimental: {
      bundledDev,
    },
    server: {
      // Only the desktop renderer loads this, through its onicode-dev:// proxy to loopback.
      host: DEV_HOST,
      port,
      strictPort: true,
      // Bundled dev ignores this; warmBundledDevPlugin handles it there.
      warmup: {
        clientFiles: ["./src/main.tsx"],
      },
      watch: { exclude: rolldownWatchExclude },
      hmr: { protocol: "ws", host: DEV_HOST, clientPort: port },
    },
    // Tailwind needs devSourcemap to avoid Rolldown SOURCEMAP_BROKEN on sourcemapped builds.
    css: {
      devSourcemap: buildSourcemap !== false,
    },
    build: {
      outDir: "dist",
      emptyOutDir: true,
      manifest: true,
      sourcemap: buildSourcemap,
      rolldownOptions: {
        output: {
          // PDF.js resolves decoder modules and ICC data relative to wasmUrl.
          assetFileNames: (asset) =>
            asset.originalFileNames.some((path) => /[/\\]pdfjs-dist[/\\]wasm[/\\]/.test(path))
              ? `assets/pdfjs-${pdfjsPkg.version}/[name][extname]`
              : "assets/[name]-[hash][extname]",
        },
      },
    },
    worker: { format: "es", plugins: () => [wholeCjkFontsOnlyPlugin()] },
    test: {
      projects: [
        ...(namesUnitTest === false ? [] : [defineProject(unitTestProject)]),
        ...(namesBrowserTest === false ? [] : [defineProject(browserTestProject)]),
      ],
      sequence: {
        sequencer: WeightedShardSequencer,
      },
      reporters: [...configDefaults.reporters, new FrozenBrowserWatchdog()],
    },
  };
});
