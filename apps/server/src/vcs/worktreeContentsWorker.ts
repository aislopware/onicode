// oxlint-disable effecttsgo/node-builtin-import -- isolated CLI worker; no server runtime is loaded here.
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface RemoveWorktreeContentsOptions {
  readonly signal?: AbortSignal;
  readonly fs?: typeof NodeFS;
}

/**
 * Moves a worktree's contents into a sibling staging folder before deletion, rolling back on
 * failure or cancellation so partial deletes never strand an intact checkout.
 */
export async function removeWorktreeContents(
  worktreePath: string,
  options?: RemoveWorktreeContentsOptions,
) {
  // Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
  const fs =
    options?.fs ??
    (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
    process.getBuiltinModule("node:fs");
  const fsp = fs.promises;
  // Normalize before building the sibling path so a trailing separator cannot place `aside` inside.
  const targetPath = NodePath.resolve(worktreePath);

  let cancelled: string | undefined = options?.signal?.aborted ? "abort" : undefined;
  const cancel = (reason: string) => {
    cancelled ??= reason;
  };
  const onSigterm = () => cancel("SIGTERM");
  const onSigint = () => cancel("SIGINT");
  const onAbort = () => cancel("abort");
  process.on("SIGTERM", onSigterm);
  process.on("SIGINT", onSigint);
  options?.signal?.addEventListener("abort", onAbort, { once: true });

  const throwIfCancelled = () => {
    if (cancelled !== undefined) {
      throw new Error(`worktree removal cancelled (${cancelled})`);
    }
  };

  // Async moves yield to the event loop so SIGTERM/SIGINT can interrupt and roll back cleanly.
  // Links move as links, so nothing outside the tree is followed. `from` goes only once empty.
  const movedLinks: string[] = [];
  const moveTree = async (from: string, to: string) => {
    throwIfCancelled();
    const { mode } = await fsp.stat(from);
    const created = (await fsp.mkdir(to, { recursive: true })) !== undefined;
    const entries = await fsp.readdir(from, { withFileTypes: true });
    // `.git` moves last, so a worktree whose move was killed is still one.
    entries.sort((a, b) => Number(a.name === ".git") - Number(b.name === ".git"));
    for (const entry of entries) {
      throwIfCancelled();
      const source = NodePath.join(from, entry.name);
      const target = NodePath.join(to, entry.name);
      if (entry.isDirectory()) await moveTree(source, target);
      else {
        await fsp.rename(source, target);
        if (entry.isSymbolicLink()) movedLinks.push(target);
      }
    }
    throwIfCancelled();
    if (created) await fsp.chmod(to, mode);
    await fsp.rmdir(from);
  };

  // Rollback runs synchronously so it finishes within the SIGTERM -> SIGKILL grace window.
  const restoreTree = (from: string, to: string) => {
    const { mode } = fs.statSync(from);
    // Moving back, a directory that was never removed is already there and keeps its mode.
    const created = fs.mkdirSync(to, { recursive: true }) !== undefined;
    const entries = fs.readdirSync(from, { withFileTypes: true });
    for (const entry of entries) {
      const source = NodePath.join(from, entry.name);
      const target = NodePath.join(to, entry.name);
      if (entry.isDirectory()) restoreTree(source, target);
      else fs.renameSync(source, target);
    }
    if (created) fs.chmodSync(to, mode);
    fs.rmdirSync(from);
  };

  // Clears read-only bits (e.g., Windows `.git/objects/` packfiles) without following symlinks.
  const makeTreeWritable = (target: string) => {
    let stat: NodeFS.Stats;
    try {
      stat = fs.lstatSync(target);
    } catch {
      return;
    }
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      try {
        fs.chmodSync(target, stat.mode | 0o700);
      } catch {}
      let entries: Array<NodeFS.Dirent>;
      try {
        entries = fs.readdirSync(target, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        makeTreeWritable(NodePath.join(target, entry.name));
      }
    } else {
      try {
        fs.chmodSync(target, stat.mode | 0o600);
      } catch {}
    }
  };

  try {
    throwIfCancelled();
    await fsp.stat(targetPath);
    throwIfCancelled();
    // Beside the worktree, so the moves stay on its filesystem.
    const aside = fs.mkdtempSync(`${targetPath}.removing-`);
    try {
      await moveTree(targetPath, aside);
      throwIfCancelled();
    } catch (cause) {
      try {
        restoreTree(aside, targetPath);
      } catch (restoreCause) {
        // oxlint-disable-next-line eslint/preserve-caught-error -- the AggregateError below carries both this error and the original
        throw new Error(`could not put back the files moved to '${aside}'`, {
          cause: new AggregateError([cause, restoreCause]),
        });
      }
      throw cause;
    }
    // `targetPath` is already gone, so release signal traps before best-effort staging cleanup
    // so cancellation during deletion exits immediately instead of waiting on the rollback window.
    process.off("SIGTERM", onSigterm);
    process.off("SIGINT", onSigint);
    // A link into the worktree, such as a junction Next.js keeps in `.next`, now points nowhere.
    // Electron 44's rm on Windows returns without deleting anything from a tree that holds one.
    const unlinkMovedLinks = async () => {
      for (const link of movedLinks) {
        try {
          await fsp.unlink(link);
        } catch (error) {
          if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw error;
        }
      }
    };
    const removeAside = async () => {
      await unlinkMovedLinks();
      await fsp.rm(aside, { recursive: true, force: true, maxRetries: 3 });
      if (fs.existsSync(aside)) throw new Error(`'${aside}' is still there after deleting it`);
    };
    // Clear read-only bits on failure and treat a still-locked staging folder (e.g., transient
    // Windows AV lock) as best-effort so Git metadata still cleans up.
    try {
      await removeAside();
    } catch {
      makeTreeWritable(aside);
      try {
        await removeAside();
      } catch (cleanupError) {
        process.stderr.write(
          `warning: failed to remove staging folder '${aside}': ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}\n`,
        );
      }
    }
  } finally {
    process.off("SIGTERM", onSigterm);
    process.off("SIGINT", onSigint);
    options?.signal?.removeEventListener("abort", onAbort);
  }
}
