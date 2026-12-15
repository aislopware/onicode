// oxlint-disable effecttsgo/node-builtin-import -- tests the isolated CLI worker's direct filesystem behavior.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterEach, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";

import { removeWorktreeContents } from "./worktreeContentsWorker.ts";

const tempRoots: Array<string> = [];

const makeTempRoot = (prefix: string) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempRoots.push(root);
  return root;
};

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop()!;
    try {
      const makeWritable = (target: string) => {
        const stat = NodeFS.lstatSync(target);
        if (stat.isSymbolicLink()) return;
        if (stat.isDirectory()) {
          NodeFS.chmodSync(target, 0o700);
          for (const entry of NodeFS.readdirSync(target)) {
            makeWritable(NodePath.join(target, entry));
          }
        } else {
          NodeFS.chmodSync(target, 0o600);
        }
      };
      if (NodeFS.existsSync(root)) makeWritable(root);
    } catch {}
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

const listRemovingSiblings = (parentDir: string) =>
  NodeFS.readdirSync(parentDir).filter((name) => name.includes(".removing-"));

describe("removeWorktreeContents", () => {
  it("normalizes a trailing path separator so the staging folder is created beside the worktree", async () => {
    const root = makeTempRoot("oni-wt-trailing-");
    const worktreePath = NodePath.join(root, "wt");
    NodeFS.mkdirSync(NodePath.join(worktreePath, "src"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(worktreePath, "src", "index.ts"), "export {};\n");
    NodeFS.writeFileSync(NodePath.join(worktreePath, ".git"), "gitdir: /tmp/admin\n");

    await removeWorktreeContents(`${worktreePath}${NodePath.sep}`);

    expect(NodeFS.existsSync(worktreePath)).toBe(false);
    expect(listRemovingSiblings(root)).toEqual([]);
  });

  it("clears read-only bits on staging cleanup after EPERM without following symlinks", async () => {
    const root = makeTempRoot("oni-wt-readonly-");
    const outsideFile = NodePath.join(root, "outside.txt");
    NodeFS.writeFileSync(outsideFile, "untouched");
    NodeFS.chmodSync(outsideFile, 0o444);

    const worktreePath = NodePath.join(root, "wt");
    const packDir = NodePath.join(worktreePath, "objects", "pack");
    NodeFS.mkdirSync(packDir, { recursive: true });
    const packFile = NodePath.join(packDir, "pack-test.pack");
    NodeFS.writeFileSync(packFile, "packdata");
    NodeFS.chmodSync(packFile, 0o444);
    NodeFS.symlinkSync(outsideFile, NodePath.join(worktreePath, "outside-link"));
    NodeFS.writeFileSync(NodePath.join(worktreePath, ".git"), "gitdir: /tmp/admin\n");

    // Simulate Windows rm throwing EPERM until read-only bits are cleared via chmod.
    let rmCalls = 0;
    const chmodTargets: Array<string> = [];
    const wrappedFs: typeof NodeFS = {
      ...NodeFS,
      chmodSync: ((target: NodeFS.PathLike, mode: NodeFS.Mode) => {
        chmodTargets.push(String(target));
        return NodeFS.chmodSync(target, mode);
      }) as typeof NodeFS.chmodSync,
      promises: {
        ...NodeFS.promises,
        rm: (async (target: NodeFS.PathLike, options?: NodeFS.RmOptions) => {
          rmCalls += 1;
          const targetStr = String(target);
          if (rmCalls === 1) {
            const movedPack = NodePath.join(targetStr, "objects", "pack", "pack-test.pack");
            if ((NodeFS.statSync(movedPack).mode & 0o200) === 0) {
              const error = Object.assign(new Error("EPERM: operation not permitted"), {
                code: "EPERM",
              });
              throw error;
            }
          }
          return NodeFS.promises.rm(target, options);
        }) as typeof NodeFS.promises.rm,
      },
    };

    await removeWorktreeContents(worktreePath, { fs: wrappedFs });

    expect(rmCalls).toBe(2);
    expect(NodeFS.existsSync(worktreePath)).toBe(false);
    expect(listRemovingSiblings(root)).toEqual([]);
    expect(NodeFS.readFileSync(outsideFile, "utf8")).toBe("untouched");
    expect(NodeFS.statSync(outsideFile).mode & 0o777).toBe(0o444);
    expect(chmodTargets).not.toContain(outsideFile);
  });

  it("succeeds best-effort when post-move staging cleanup still fails after worktreePath is gone", async () => {
    const root = makeTempRoot("oni-wt-av-lock-");
    const worktreePath = NodePath.join(root, "wt");
    NodeFS.mkdirSync(worktreePath, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(worktreePath, "README.md"), "hello\n");
    NodeFS.writeFileSync(NodePath.join(worktreePath, ".git"), "gitdir: /tmp/admin\n");

    let rmAttempts = 0;
    const wrappedFs: typeof NodeFS = {
      ...NodeFS,
      promises: {
        ...NodeFS.promises,
        rm: (async () => {
          rmAttempts += 1;
          throw Object.assign(new Error("EPERM: antivirus lock"), { code: "EPERM" });
        }) as typeof NodeFS.promises.rm,
      },
    };

    await expect(removeWorktreeContents(worktreePath, { fs: wrappedFs })).resolves.toBeUndefined();

    expect(rmAttempts).toBe(2);
    expect(NodeFS.existsSync(worktreePath)).toBe(false);
  });

  it("rolls back moved files cleanly when cancelled mid-move via AbortSignal", async () => {
    const root = makeTempRoot("oni-wt-abort-");
    const worktreePath = NodePath.join(root, "wt");
    NodeFS.mkdirSync(NodePath.join(worktreePath, "nested"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(worktreePath, "a.txt"), "alpha");
    NodeFS.writeFileSync(NodePath.join(worktreePath, "nested", "b.txt"), "beta");
    NodeFS.writeFileSync(NodePath.join(worktreePath, "nested", "c.txt"), "gamma");
    NodeFS.writeFileSync(NodePath.join(worktreePath, ".git"), "gitdir: /tmp/admin\n");

    const controller = new AbortController();
    let renames = 0;
    const wrappedFs: typeof NodeFS = {
      ...NodeFS,
      promises: {
        ...NodeFS.promises,
        rename: (async (oldPath: NodeFS.PathLike, newPath: NodeFS.PathLike) => {
          await NodeFS.promises.rename(oldPath, newPath);
          renames += 1;
          if (renames === 2) controller.abort();
        }) as typeof NodeFS.promises.rename,
      },
    };

    await expect(
      removeWorktreeContents(worktreePath, { signal: controller.signal, fs: wrappedFs }),
    ).rejects.toThrow(/cancelled/i);

    expect(NodeFS.readFileSync(NodePath.join(worktreePath, "a.txt"), "utf8")).toBe("alpha");
    expect(NodeFS.readFileSync(NodePath.join(worktreePath, "nested", "b.txt"), "utf8")).toBe(
      "beta",
    );
    expect(NodeFS.readFileSync(NodePath.join(worktreePath, "nested", "c.txt"), "utf8")).toBe(
      "gamma",
    );
    expect(NodeFS.readFileSync(NodePath.join(worktreePath, ".git"), "utf8")).toBe(
      "gitdir: /tmp/admin\n",
    );
    expect(listRemovingSiblings(root)).toEqual([]);
  });

  it.live("rolls back moved files cleanly when the worker process receives SIGTERM mid-move", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;
      const root = makeTempRoot("oni-wt-sigterm-");
      const worktreePath = NodePath.join(root, "wt");
      const dirCount = 24;
      const filesPerDir = 50;
      for (let dir = 0; dir < dirCount; dir++) {
        const sub = NodePath.join(worktreePath, `dir-${String(dir).padStart(2, "0")}`);
        NodeFS.mkdirSync(sub, { recursive: true });
        for (let file = 0; file < filesPerDir; file++) {
          NodeFS.writeFileSync(
            NodePath.join(sub, `file-${String(file).padStart(3, "0")}.txt`),
            `payload-${dir}-${file}`,
          );
        }
      }
      NodeFS.writeFileSync(NodePath.join(worktreePath, ".git"), "gitdir: /tmp/admin\n");

      let sawStaging = false;
      const watcher = NodeFS.watch(root);
      const binPath = NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url));
      const child = NodeChildProcess.spawn(
        yield* HostProcess.ExecutablePath,
        [binPath, "__remove-worktree-contents", worktreePath],
        {
          env: { ...(yield* HostProcess.Environment), ELECTRON_RUN_AS_NODE: "1" },
          stdio: "ignore",
        },
      );

      const triggerSigterm = () => {
        if (sawStaging) return;
        if (listRemovingSiblings(root).length > 0) {
          sawStaging = true;
          child.kill("SIGTERM");
          watcher.close();
        }
      };
      watcher.on("change", () => {
        triggerSigterm();
      });
      triggerSigterm();

      const result = yield* Effect.promise(() =>
        new Promise<{
          readonly code: number | null;
          readonly signal: NodeJS.Signals | null;
        }>((resolve, reject) => {
          child.once("error", reject);
          child.once("exit", (code, signal) => resolve({ code, signal }));
        }).finally(() => {
          watcher.close();
        }),
      );

      expect(sawStaging).toBe(true);
      expect(result.code).not.toBe(0);
      expect(NodeFS.existsSync(NodePath.join(worktreePath, ".git"))).toBe(true);
      expect(listRemovingSiblings(root)).toEqual([]);
      for (let dir = 0; dir < dirCount; dir++) {
        for (let file = 0; file < filesPerDir; file++) {
          const expected = `payload-${dir}-${file}`;
          const actual = NodeFS.readFileSync(
            NodePath.join(
              worktreePath,
              `dir-${String(dir).padStart(2, "0")}`,
              `file-${String(file).padStart(3, "0")}.txt`,
            ),
            "utf8",
          );
          expect(actual).toBe(expected);
        }
      }
    }),
  );

  it("unlinks moved symlinks before rm and retries if rm silently leaves the staging folder behind", async () => {
    const root = makeTempRoot("oni-wt-dangling-link-");
    const worktreePath = NodePath.join(root, "wt");
    const targetDir = NodePath.join(worktreePath, "packages", "app");
    const linkDir = NodePath.join(worktreePath, ".next");
    NodeFS.mkdirSync(targetDir, { recursive: true });
    NodeFS.mkdirSync(linkDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(targetDir, "index.ts"), "export {};\n");
    NodeFS.symlinkSync(targetDir, NodePath.join(linkDir, "app-link"));
    NodeFS.writeFileSync(NodePath.join(worktreePath, ".git"), "gitdir: /tmp/admin\n");

    const unlinked: Array<string> = [];
    let rmCalls = 0;
    const wrappedFs: typeof NodeFS = {
      ...NodeFS,
      promises: {
        ...NodeFS.promises,
        unlink: (async (target: NodeFS.PathLike) => {
          unlinked.push(String(target));
          return NodeFS.promises.unlink(target);
        }) as typeof NodeFS.promises.unlink,
        rm: (async (target: NodeFS.PathLike, options?: NodeFS.RmOptions) => {
          rmCalls += 1;
          if (rmCalls === 1) {
            // Simulate Electron 44 on Windows returning without removing `aside`.
            return;
          }
          return NodeFS.promises.rm(target, options);
        }) as typeof NodeFS.promises.rm,
      },
    };

    await removeWorktreeContents(worktreePath, { fs: wrappedFs });

    expect(unlinked.some((entry) => entry.endsWith(NodePath.join(".next", "app-link")))).toBe(true);
    expect(rmCalls).toBe(2);
    expect(NodeFS.existsSync(worktreePath)).toBe(false);
    expect(listRemovingSiblings(root)).toEqual([]);
  });
});
