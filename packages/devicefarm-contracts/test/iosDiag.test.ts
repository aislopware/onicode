import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  clampIosDiagDurationSecs,
  iosDiagContentType,
  IosDiagOp,
  isBinaryIosDiagOp,
  isMutatingIosDiagOp,
  validateIosBundleId,
  validateIosProfileId,
  validateIosRelPath,
} from "../src/iosDiag.ts";

const decodeOp = Schema.decodeUnknownSync(IosDiagOp);

describe("iosDiag contracts", () => {
  it("validates relative paths, bundle ids, and condition profile ids", () => {
    assert.isUndefined(validateIosRelPath("App-2026-12-15.ips"));
    assert.isUndefined(validateIosRelPath("Library/Preferences/com.onicode.dev.plist"));
    assert.isDefined(validateIosRelPath(""));
    assert.isDefined(validateIosRelPath("/etc/passwd"));
    assert.isDefined(validateIosRelPath("-rf"));
    assert.isDefined(validateIosRelPath("../secret"));
    assert.isDefined(validateIosRelPath("a/../b"));
    assert.isDefined(validateIosRelPath("a//b"));
    assert.isDefined(validateIosRelPath("a/./b"));
    assert.isDefined(validateIosRelPath("a\\b"));
    assert.isDefined(validateIosRelPath("a\0b"));

    assert.isUndefined(validateIosBundleId("com.onicode.dev"));
    assert.isDefined(validateIosBundleId("-com.onicode.dev"));
    assert.isDefined(validateIosBundleId("com.onicode..dev"));
    assert.isDefined(validateIosBundleId("com.onicode dev"));

    assert.isUndefined(validateIosProfileId("SlowNetworkVeryBadNetwork"));
    assert.isDefined(validateIosProfileId("--help"));
    assert.isDefined(validateIosProfileId("profile;rm"));
  });

  it("decodes valid IosDiagOp variants and rejects invalid targets or bounds", () => {
    assert.deepStrictEqual(decodeOp({ op: "fps", duration_secs: 10 }), {
      op: "fps",
      duration_secs: 10,
    });
    assert.deepStrictEqual(decodeOp({ op: "memgraph", bundle_id: "com.onicode.dev" }), {
      op: "memgraph",
      bundle_id: "com.onicode.dev",
    });
    assert.deepStrictEqual(decodeOp({ op: "memory_warning", pid: 42 }), {
      op: "memory_warning",
      pid: 42,
    });

    assert.throws(() => decodeOp({ op: "memgraph" }));
    assert.throws(() => decodeOp({ op: "dyld_metrics" }));
    assert.throws(() => decodeOp({ op: "vm_regions", pid: 0 }));
    assert.throws(() => decodeOp({ op: "fps", duration_secs: 0 }));
    assert.throws(() => decodeOp({ op: "fps", duration_secs: 61 }));
    assert.throws(() => decodeOp({ op: "crash_pull", path: "../etc/passwd" }));
    assert.throws(() => decodeOp({ op: "container_pull", bundle_id: "-bad", path: "a" }));
    assert.throws(() => decodeOp({ op: "condition_set", profile_id: "-bad" }));
  });

  it("classifies content types, binary ops, mutating ops, and clamps duration", () => {
    assert.strictEqual(iosDiagContentType({ op: "crash_list" }), "application/json; charset=utf-8");
    assert.strictEqual(iosDiagContentType({ op: "fps" }), "application/x-ndjson; charset=utf-8");
    assert.strictEqual(iosDiagContentType({ op: "memgraph", pid: 1 }), "application/octet-stream");
    assert.isTrue(isBinaryIosDiagOp({ op: "crash_pull", path: "a.ips" }));
    assert.isTrue(isBinaryIosDiagOp({ op: "container_pull", bundle_id: "a.b", path: "c" }));
    assert.isTrue(isBinaryIosDiagOp({ op: "memgraph", pid: 1 }));
    assert.isFalse(isBinaryIosDiagOp({ op: "sysmon" }));

    assert.isTrue(
      isMutatingIosDiagOp({ op: "condition_set", profile_id: "SlowNetwork100PctLoss" }),
    );
    assert.isTrue(isMutatingIosDiagOp({ op: "condition_clear" }));
    assert.isTrue(isMutatingIosDiagOp({ op: "memory_warning", pid: 1 }));
    assert.isFalse(isMutatingIosDiagOp({ op: "fps" }));

    assert.strictEqual(clampIosDiagDurationSecs(undefined), 5);
    assert.strictEqual(clampIosDiagDurationSecs(0), 1);
    assert.strictEqual(clampIosDiagDurationSecs(999), 60);
    assert.strictEqual(clampIosDiagDurationSecs(12.9), 12);
  });
});
