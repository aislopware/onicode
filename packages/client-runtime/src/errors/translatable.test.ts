import { GitCommandError } from "@onicode/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { mSource, msg, type M } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { squashAtomCommandFailure } from "../state/runtime.ts";
import {
  errorDisplayMessage,
  resolveMarkedString,
  thrownErrorMessage,
  type Marked,
} from "./translatable.ts";

const decodeDefect = Schema.decodeUnknownSync(Schema.Defect());

describe("error display messages", () => {
  it("show a Git failure in the active language, without the operation and cwd", () => {
    const resolve = ((message, options) => `[fr] ${mSource(message, options)}`) as M;
    const failure = (reason?: "branch_already_exists" | "push_hook_failed") =>
      new GitCommandError({
        operation: "GitVcsDriver.createRef",
        command: "git",
        cwd: "/tmp/repo",
        detail: "Commit, stash, or discard them, then switch again.",
        ...(reason ? { reason } : {}),
      });

    for (const display of [thrownErrorMessage, errorDisplayMessage]) {
      expect(display(failure("branch_already_exists"), resolve)).toBe(
        "[fr] A branch with this name already exists.",
      );
      expect(display(failure("push_hook_failed"), resolve)).toBe(
        "Commit, stash, or discard them, then switch again.",
      );
      expect(display(failure(), resolve)).toBe(
        "Commit, stash, or discard them, then switch again.",
      );
      expect(display(new Error("boom"), resolve)).toBe("boom");
    }
    // A Git failure with no reason and no detail still says something.
    const blank = new GitCommandError({ operation: "push", command: "git", cwd: "/r", detail: "" });
    expect(thrownErrorMessage(blank, resolve)).toBe(blank.message);
    expect(errorDisplayMessage(blank, resolve)).toBeNull();
  });

  it("show the text of a string defect that came back over RPC", () => {
    const defect = decodeDefect(
      "RPC contract is registered but unavailable in the control plane: projectClone.start",
    );
    const error = squashAtomCommandFailure({ cause: Cause.die(defect) });

    expect(thrownErrorMessage(error)).toBe(
      "RPC contract is registered but unavailable in the control plane: projectClone.start",
    );
  });

  it("resolve a kept-marked string, including a msg() that had no options", () => {
    const resolve = ((message, options) => `[fr] ${mSource(message, options)}`) as M;

    expect(resolveMarkedString(msg("Device stream failed."), resolve)).toBe(
      "[fr] Device stream failed.",
    );
    // Raw text inside a marked message is passed through, braces and all.
    expect(resolveMarkedString(msg`Video decoder: ${{ message: "bad {frame" }}`, resolve)).toBe(
      "[fr] Video decoder: bad {frame",
    );
    const keepMarked = ((message: Marked) => message) as unknown as M;
    expect(
      resolveMarkedString(
        msg`Device lease ended: ${{
          reason: keepMarked(msg({ context: "device lease end reason" })`ended`),
        }}`,
        resolve,
      ),
    ).toBe("[fr] Device lease ended: [fr] ended");
  });
});
