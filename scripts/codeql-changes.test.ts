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
    // Production injected page scripts must stay scanned by CodeQL.
    expect(affectsJavaScript("packages/obu-core/src/page-js/inject.js")).toBe(true);
    expect(affectsJavaScript("packages/obu-core/src/pageScripts.generated.ts")).toBe(true);
    expect(affectsActions(".github/workflows/release.yml")).toBe(true);
    expect(affectsActions(".github/scripts/ci-changes.cjs")).toBe(false);
  });
});
