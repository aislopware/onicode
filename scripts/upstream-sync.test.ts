// oxlint-disable effecttsgo/node-builtin-import -- reads the real migration registry
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";

import {
  inRemovedFolder,
  mergeCatalog,
  mergeManifest,
  renumberMigrations,
  translatePath,
  translateText,
} from "./upstream-sync.ts";

describe("upstream-sync translation", () => {
  it.each([
    ['import { x } from "@t3tools/contracts";', 'import { x } from "@onicode/contracts";'],
    ["process.env.T3CODE_HOME ?? T3_PORT", "process.env.ONICODE_HOME ?? ONICODE_PORT"],
    ["T3 Code keeps a t3code checkpoint", "Onicode keeps a onicode checkpoint"],
    ["new T3ConnectClient()", "new T3ConnectClient()"],
    [
      "see https://github.com/pingdotgg/t3code/pull/42, pingdotgg/t3code#7 and https://github.com/pingdotgg/t3code/commit/1bc8e2d",
      "see https://github.com/pingdotgg/t3code/pull/42, pingdotgg/t3code#7 and https://github.com/pingdotgg/t3code/commit/1bc8e2d",
    ],
    [
      "https://github.com/PingDotGG/T3Code/pull/42 and pingdotgg/t3code/commit/ABC1234",
      "https://github.com/PingDotGG/T3Code/pull/42 and pingdotgg/t3code/commit/ABC1234",
    ],
    [
      "git clone https://github.com/pingdotgg/t3code",
      "git clone https://github.com/aislopware/onicode",
    ],
    [
      "https://github.com/pingdotgg/t3code/issues/new?template=bug.yml",
      "https://github.com/aislopware/onicode/issues/new?template=bug.yml",
    ],
    [
      "curl -fsSL https://t3.codes/install.sh | sh",
      "curl -fsSL https://raw.githubusercontent.com/aislopware/onicode/main/scripts/install.sh | sh",
    ],
    ["react-native-screens-5.0.0-t3.48.tgz", "react-native-screens-5.0.0-t3.48.tgz"],
    // A tab escape before a digit is not the t3 brand.
    ['"Apples green\\t3\\t\\nAfter"', '"Apples green\\t3\\t\\nAfter"'],
    ['"row\\t3A"', '"row\\t3A"'],
    // An escaped backslash before it leaves the brand.
    ['"C:\\\\t3\\\\bin"', '"C:\\\\onicode\\\\bin"'],
    ['"C:\\\\t3-cli"', '"C:\\\\oni-cli"'],
    [
      "runInNewContext(`${source}\\nt3McpExtension(pi)`)",
      "runInNewContext(`${source}\\noniMcpExtension(pi)`)",
    ],
    [
      'import { x } from "./_helpers.ts";\\nT3.workflow("demo")',
      'import { x } from "./_helpers.ts";\\nOnicode.workflow("demo")',
    ],
    [
      'T3.workflow("demo") && \\tT3.workflow("two")',
      'Onicode.workflow("demo") && \\tOnicode.workflow("two")',
    ],
    ['"\\\\\\nT3.workflow(\\"demo\\")"', '"\\\\\\nOnicode.workflow(\\"demo\\")"'],
    ['"C:\\\\nT3" && fooT3Bar && fooT3', '"C:\\\\nOni" && fooOniBar && fooOni'],
    [
      "PI_T3_MCP_EXTENSION_SOURCE ?? __T3_SETUP_DONE__",
      "PI_ONI_MCP_EXTENSION_SOURCE ?? __ONI_SETUP_DONE__",
    ],
    [
      "globalThis.__t3Recorder ?? msg_t3_turn_ ?? _t3/empty",
      "globalThis.__oniRecorder ?? msg_oni_turn_ ?? _oni/empty",
    ],
    ['first_t3="$(command -v t3)"', 'first_onicode="$(command -v onicode)"'],
    ["mcp__t3_code__delegate_task", "mcp__onicode__delegate_task"],
    // Onicode has no T3 Chat theme, so its names stay upstream's and a port that uses them fails.
    [
      'T3_CHAT_THEME.id === "t3-chat" && host === "t3.chat"',
      'T3_CHAT_THEME.id === "t3-chat" && host === "t3.chat"',
    ],
    ["com.t3tools.t3code.widgets", "dev.aislopware.onicode.widgets"],
    ["java/com/t3tools/t3code/MainActivity.kt", "java/dev/aislopware/onicode/MainActivity.kt"],
  ])("%s", (upstream, onicode) => {
    expect(translateText(upstream)).toBe(onicode);
  });

  it.each([
    "packages/shared/src/paletteSearch.test.ts",
    ".github/scripts/stage-preview-bundle.test.py",
  ])("translates upstream references in %s with the repository name beside them", (path) => {
    expect(
      translateText(
        'repository: "pingdotgg/t3code", url: "https://github.com/pingdotgg/t3code/pull/42"',
        path,
      ),
    ).toBe(
      'repository: "aislopware/onicode", url: "https://github.com/aislopware/onicode/pull/42"',
    );
  });

  it("renames t3 paths the way the rebrand did", () => {
    expect(translatePath("apps/mobile/modules/t3-terminal/ios/T3TerminalView.swift")).toBe(
      "apps/mobile/modules/oni-terminal/ios/OniTerminalView.swift",
    );
    expect(translatePath("packages/shared/src/git.ts")).toBe("packages/shared/src/git.ts");
  });
});

describe("upstream-sync migrations", () => {
  const registry = (entries: ReadonlyArray<readonly [number, string]>, long: string) =>
    `const migrationEntries = [\n${entries
      .map(
        ([id, name]) =>
          `  [${id}, "${name}", () => import("./Migrations/${String(id).padStart(3, "0")}_${name}.ts")],\n`,
      )
      .join("")}] as const;\nconst LONG_MIGRATION_IDS = new Set([\n  ${long},\n]);\n`;
  const migrations = renumberMigrations(
    registry(
      [
        [1, "Base"],
        [2, "OnicodeOnly"],
        [3, "Shared"],
      ],
      "1",
    ),
    registry(
      [
        [1, "Base"],
        [2, "Shared"],
      ],
      "1",
    ),
    registry(
      [
        [1, "Base"],
        [2, "Shared"],
        [3, "New"],
        [4, "Newer"],
      ],
      "1, 4",
    ),
  );

  it("gives new migrations the ids after Onicode's last one", () => {
    expect(migrations.after).toBe(
      registry(
        [
          [1, "Base"],
          [2, "OnicodeOnly"],
          [3, "Shared"],
          [4, "New"],
          [5, "Newer"],
        ],
        "1, 5",
      ),
    );
    expect(migrations.path("src/persistence/Migrations/003_New.test.ts")).toBe(
      "src/persistence/Migrations/004_New.test.ts",
    );
  });

  it("keeps the id Onicode already gave a migration", () => {
    expect(migrations.path("src/persistence/Migrations/002_Shared.ts")).toBe(
      "src/persistence/Migrations/003_Shared.ts",
    );
  });

  it("moves the ids tests use", () => {
    expect(
      migrations.text(
        'import New from "./003_New.ts"; run({ toMigrationInclusive: 2 }); run({ toMigrationInclusive: 3 }); [3, "New"]',
      ),
    ).toBe(
      'import New from "./004_New.ts"; run({ toMigrationInclusive: 3 }); run({ toMigrationInclusive: 4 }); [4, "New"]',
    );
  });

  it("matches the registry's real layout", () => {
    const real = NodeFS.readFileSync(
      new URL("../apps/server/src/persistence/Migrations.ts", import.meta.url),
      "utf8",
    );
    expect(renumberMigrations(real, real, real)).toMatchObject({ before: real, after: real });
  });
});

describe("upstream-sync manifests", () => {
  it("takes upstream's changes and keeps what Onicode changed or removed", () => {
    expect(
      mergeManifest(
        {
          version: "0.44.1",
          scripts: { dev: "onicode", build: "vp build" },
          dependencies: { a: "1.0.0", own: "1.0.0", shared: "workspace:*" },
        },
        {
          version: "0.1.0",
          scripts: { dev: "t3", build: "vp build" },
          dependencies: { a: "1.0.0", clerk: "1.0.0", shared: "workspace:*" },
        },
        {
          version: "0.1.1",
          scripts: { dev: "t3 --watch", build: "vp build --fast" },
          dependencies: { a: "2.0.0", b: "1.0.0", clerk: "2.0.0", shared: "workspace:*" },
        },
      ),
    ).toEqual({
      version: "0.44.1",
      scripts: { dev: "onicode", build: "vp build --fast" },
      dependencies: { a: "2.0.0", b: "1.0.0", own: "1.0.0", shared: "workspace:*" },
    });
  });
});

describe("upstream-sync translations", () => {
  it("finds upstream's translation by text when the brand changed the key", () => {
    const { merged, untranslated } = mergeCatalog({
      english: { a: "Open", onicodeKey: "Update Onicode", own: "Farm", b: "Close" },
      ours: { b: "Zu", a: "Offen", gone: "Weg" },
      before: { a: "Offen", b: "Schließen" },
      after: { a: "Öffnen", b: "Schließen!", t3Key: "Onicode aktualisieren" },
      upstreamEnglish: { a: "Open", b: "Close", t3Key: "Update Onicode" },
    });
    expect(merged).toEqual({
      a: "Öffnen",
      b: "Zu",
      onicodeKey: "Onicode aktualisieren",
      own: "Farm",
    });
    expect(untranslated).toEqual(["own"]);
  });
});

describe("upstream-sync removed folders", () => {
  const upstream = new Set(["apps", "apps/marketing", "apps/web", "apps/web/src"]);
  const ours = new Set(["apps", "apps/web", "apps/web/src"]);
  it.each([
    ["apps/marketing/new.ts", true],
    ["apps/marketing/deep/new.ts", true],
    ["apps/web/src/new.ts", false],
    ["apps/web/src/feature/new.ts", false],
    ["apps/brand-new/index.ts", false],
  ])("%s", (path, removed) => {
    expect(inRemovedFolder(path, upstream, ours)).toBe(removed);
  });
});
