// oxlint-disable effecttsgo/node-builtin-import -- spawns the standalone CLI script against temporary NUL-delimited path lists.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  ALL_LANGUAGES,
  affectsActions,
  affectsJavaScript,
  decide,
} from "../.github/scripts/codeql-changes.cjs";

describe("codeql-changes", () => {
  it("runs only javascript-typescript when production TS/JS sources change", () => {
    expect(decide(["apps/server/src/http.ts", "apps/server/src/http.test.ts"])).toEqual({
      languages: ["javascript-typescript"],
      hasLanguages: true,
    });
  });

  it("runs only actions when GitHub workflows or composite actions change", () => {
    expect(
      decide([".github/workflows/ci.yml", ".github/actions/setup-ci-deps/action.yml"]),
    ).toEqual({
      languages: ["actions"],
      hasLanguages: true,
    });
  });

  it("runs both languages when CodeQL config or workflow itself changes", () => {
    expect(decide([".github/codeql/codeql-config.yml"])).toEqual({
      languages: [...ALL_LANGUAGES],
      hasLanguages: true,
    });
    expect(decide([".github/workflows/codeql.yml"])).toEqual({
      languages: [...ALL_LANGUAGES],
      hasLanguages: true,
    });
  });

  it("skips CodeQL for tests, scenarios, evals, generated files, docs, and bot configs", () => {
    expect(
      decide([
        ".coderabbit.config.ts",
        "docs/README.md",
        "apps/server/package.json",
        "apps/server/src/http.test.ts",
        "apps/server/stories/RunExecution.story.ts",
        "apps/server/testkit/fixtures/sample.ts",
        "scripts/scenarios/chat/send.ts",
        "evals/mcp-tool-use/run.ts",
        "oxlint-plugin-onicode/rules/no-foo.ts",
        "packages/effect-codex-app-server/src/_generated/schema.gen.ts",
        "packages/issue-tracker-linear/schema/linear.graphql.ts",
        "apps/web/src/routeTree.gen.ts",
        "native/onicode-broker/src/main.rs",
      ]),
    ).toEqual({
      languages: [],
      hasLanguages: false,
    });
  });

  it("fails open on push, schedule, workflow_dispatch, or missing diff", () => {
    expect(decide([".github/workflows/ci.yml"], { eventName: "push" })).toEqual({
      languages: [...ALL_LANGUAGES],
      hasLanguages: true,
    });
    expect(decide([], { eventName: "schedule" })).toEqual({
      languages: [...ALL_LANGUAGES],
      hasLanguages: true,
    });
    expect(decide([], { eventName: "workflow_dispatch" })).toEqual({
      languages: [...ALL_LANGUAGES],
      hasLanguages: true,
    });
    expect(decide(null, { eventName: "pull_request" })).toEqual({
      languages: [...ALL_LANGUAGES],
      hasLanguages: true,
    });
  });

  it("classifies individual files accurately", () => {
    expect(affectsJavaScript("apps/web/src/components/ChatView.tsx")).toBe(true);
    expect(affectsJavaScript("apps/server/src/http.test.ts")).toBe(false);
    // Production injected page scripts and shipped DOM matchers must stay scanned by CodeQL.
    expect(affectsJavaScript("packages/obu-core/src/page-js/inject.js")).toBe(true);
    expect(affectsJavaScript("packages/obu-core/src/pageScripts.generated.ts")).toBe(true);
    expect(affectsJavaScript("packages/locator-engine/src/dom/vendor/playwright/ariaRole.ts")).toBe(
      true,
    );
    expect(affectsActions(".github/workflows/release.yml")).toBe(true);
    expect(affectsActions(".github/scripts/ci-changes.cjs")).toBe(false);
  });

  it("handles NUL-delimited non-ASCII paths and fails open when --paths is unreadable", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "onicode-codeql-changes-"));
    try {
      const script = NodePath.resolve(import.meta.dirname, "../.github/scripts/codeql-changes.cjs");
      const nulFile = NodePath.join(dir, "changed.nul");
      NodeFS.writeFileSync(nulFile, "apps/web/src/tệp với dấu cách.ts\0docs/README.md\0", "utf8");
      const nulOut = NodeChildProcess.execFileSync(
        process.execPath,
        [script, "--event", "pull_request", "--nul", "--paths", nulFile],
        { encoding: "utf8" },
      );
      expect(nulOut).toContain('languages=["javascript-typescript"]');
      expect(nulOut).toContain("has_languages=true");

      const missingOut = NodeChildProcess.execFileSync(
        process.execPath,
        [script, "--event", "pull_request", "--nul", "--paths", NodePath.join(dir, "missing.nul")],
        { encoding: "utf8" },
      );
      expect(missingOut).toContain('languages=["javascript-typescript","actions"]');
      expect(missingOut).toContain("has_languages=true");
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
