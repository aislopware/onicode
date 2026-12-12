// oxlint-disable effecttsgo/node-builtin-import -- Expected paths use the platform separator.
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import { SESSION_NAME_MAX, parseSessionName, pathsUnder } from "./ObuPaths.ts";

describe("parseSessionName", () => {
  it("accepts one safe path component and trims it", () => {
    assert.deepStrictEqual(parseSessionName(" oni-1a2b_3.c "), Result.succeed("oni-1a2b_3.c"));
    assert.deepStrictEqual(
      parseSessionName("a".repeat(SESSION_NAME_MAX)),
      Result.succeed("a".repeat(SESSION_NAME_MAX)),
    );
  });

  it("treats unset and blank as no session", () => {
    assert.deepStrictEqual(parseSessionName(undefined), Result.succeed(undefined));
    assert.deepStrictEqual(parseSessionName("   "), Result.succeed(undefined));
  });

  it("refuses names that are not one safe component", () => {
    for (const name of [
      "../x",
      "a/b",
      "a\\b",
      ".hidden",
      "..",
      "a b",
      "é",
      "a".repeat(SESSION_NAME_MAX + 1),
    ]) {
      const parsed = parseSessionName(name);
      assert.isTrue(Result.isFailure(parsed), name);
    }
  });
});

describe("pathsUnder", () => {
  it("lays shared state at the root and session state under agent-sessions", () => {
    const home = NodePath.resolve("obu-home");
    const paths = pathsUnder(home, "s1");
    assert.strictEqual(paths.root, home);
    assert.strictEqual(paths.sessionDir, NodePath.join(home, "agent-sessions", "s1"));
    assert.strictEqual(paths.artifacts, NodePath.join(home, "artifacts"));
    assert.strictEqual(paths.downloads, NodePath.join(home, "downloads"));
    assert.strictEqual(paths.behaviorFile, NodePath.join(home, "knowledge", "behavior.json"));
    assert.strictEqual(paths.hostLaunchFile, NodePath.join(home, "knowledge", "host_launch.json"));
    assert.strictEqual(paths.loginsFile, NodePath.join(home, "logins.json"));
    assert.strictEqual(paths.fingerprintFile, NodePath.join(home, ".fingerprint.json"));
    assert.strictEqual(paths.refs, NodePath.join(home, "refs"));
  });

  it("uses the root as the session directory without a session", () => {
    const home = NodePath.resolve("obu-home");
    assert.strictEqual(pathsUnder(home, undefined).sessionDir, home);
  });
});
