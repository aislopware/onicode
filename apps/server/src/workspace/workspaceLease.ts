import * as HostProcess from "@onicode/shared/HostProcess";
import { isWindowsAbsolutePath, isWslSharePath } from "@onicode/shared/path";
import * as Quiescence from "@onicode/shared/Quiescence";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

const EXCLUSIVE = Number.MAX_SAFE_INTEGER;

const makeKeyedLease = () => {
  const leases = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();
  return <A, E, R>(
    key: string,
    use: (semaphore: Semaphore.Semaphore) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const lease = leases.get(key) ?? { semaphore: Semaphore.makeUnsafe(EXCLUSIVE), users: 0 };
      leases.set(key, lease);
      lease.users++;
      return use(lease.semaphore).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            lease.users--;
            if (lease.users === 0) leases.delete(key);
          }),
        ),
      );
    });
};

const workspaceLease = makeKeyedLease();
const checkoutLease = makeKeyedLease();
const terminalLease = makeKeyedLease();
const turnStartLease = makeKeyedLease();

const holdLease = <A, E, R>(key: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  workspaceLease(key, (semaphore) => semaphore.withPermits(EXCLUSIVE)(effect));

/** Waits out exclusive holders of the folder; shared holders never wait on each other. */
const holdSharedWorkspaceLease = <A, E, R>(
  key: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => workspaceLease(key, (semaphore) => semaphore.withPermits(1)(effect));

/** Keyed by the real path, so callers that name one checkout through a symlink share its lease. */
export const withWorkspaceLease = <A, E, R>(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  canonicalize(fileSystem, path, path.resolve(cwd)).pipe(
    Effect.flatMap((key) => holdLease(key, effect)),
  );

// Turn startup can recreate the checkout. Keep it apart from terminal startup
// and local Git changes, but let it overlap publishing an already prepared branch.
export const withTurnStartLease = <A, E, R>(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  canonicalize(fileSystem, path, path.resolve(cwd)).pipe(
    Effect.flatMap((key) =>
      holdSharedWorkspaceLease(
        key,
        turnStartLease(key, (semaphore) => semaphore.withPermits(EXCLUSIVE)(effect)),
      ),
    ),
  );

export type WithLocalChanges = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

// Keep the branch stable and the directory alive through push and PR creation.
export const withGitActionLease = <A, E, R>(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
  run: (local: WithLocalChanges) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  canonicalize(fileSystem, path, path.resolve(cwd)).pipe(
    Effect.flatMap((key) =>
      holdSharedWorkspaceLease(
        key,
        checkoutLease(key, (semaphore) =>
          semaphore.withPermits(EXCLUSIVE)(
            run((effect) => turnStartLease(key, (turn) => turn.withPermits(1)(effect))),
          ),
        ),
      ),
    ),
  );

// A branch switch may already have passed its idle check. Reserve it before
// waiting for a push, so a later turn cannot start on the outgoing branch.
export const withGitCheckoutLease = <A, E, R>(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  canonicalize(fileSystem, path, path.resolve(cwd)).pipe(
    Effect.flatMap((key) =>
      holdSharedWorkspaceLease(
        key,
        turnStartLease(key, (turn) =>
          turn.withPermits(1)(
            checkoutLease(key, (semaphore) => semaphore.withPermits(EXCLUSIVE)(effect)),
          ),
        ),
      ),
    ),
  );

// Terminal startup can recreate a removed worktree, so opens on one path exclude
// each other; they hold the folder shared so they do not wait for Git work.
export const withTerminalLease = <A, E, R>(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  canonicalize(fileSystem, path, path.resolve(cwd)).pipe(
    Effect.flatMap((key) =>
      terminalLease(key, (semaphore) =>
        semaphore.withPermits(EXCLUSIVE)(
          holdSharedWorkspaceLease(
            key,
            turnStartLease(key, (turn) => turn.withPermits(1)(effect)),
          ),
        ),
      ),
    ),
  );

/** As withWorkspaceLease, but runs `onBusy` instead of waiting while another holder has it. */
export const withWorkspaceLeaseOrElse = <A, E, R, A2, E2, R2>(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
  effect: Effect.Effect<A, E, R>,
  onBusy: () => Effect.Effect<A2, E2, R2>,
): Effect.Effect<A | A2, E | E2, R | R2> =>
  canonicalize(fileSystem, path, path.resolve(cwd)).pipe(
    Effect.flatMap((key) =>
      workspaceLease(key, (semaphore) => semaphore.withPermitsIfAvailable(EXCLUSIVE)(effect)),
    ),
    Effect.flatMap((leased): Effect.Effect<A | A2, E2, R2> =>
      Option.isSome(leased) ? Effect.succeed(leased.value) : onBusy(),
    ),
  );

/**
 * Every lease in `cwds`, each once. They are taken in sorted order, so two callers that hold
 * several at once cannot each wait on one the other has; a caller holding one lease must not
 * ask for more.
 */
export const withWorkspaceLeases = <A, E, R>(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  cwds: Iterable<string>,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.forEach([...cwds], (cwd) => canonicalize(fileSystem, path, path.resolve(cwd))).pipe(
    Effect.flatMap((keys) =>
      [...new Set(keys)].toSorted().reduceRight((inner, key) => holdLease(key, inner), effect),
    ),
  );

// A restore or a ref switch rewrites files under its directory, so it must exclude provider
// startup in any overlapping workspace: symlink aliases, parents, and children. Kept apart
// from the non-reentrant withWorkspaceLease, which a restore's Git work takes. Reserve before
// leasing: a worktree turn start holds its reservation while it waits for its lease.
export type ReservationKind = "restore" | "checkout-switch" | "turn-start";

interface Reservation {
  readonly cwd: string;
  readonly kind: ReservationKind;
}

const reservations = new Set<Reservation>();
let reservationReleased = Deferred.makeUnsafe<void>();

// path.relative folds win32 drive-letter case and treats a POSIX backslash as
// part of a name, unlike a raw prefix check.
export const contains = (path: Path.Path, parent: string, child: string) => {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  );
};

const conflicts = (path: Path.Path, a: Reservation, b: Reservation) =>
  (a.kind !== "turn-start" || b.kind !== "turn-start") &&
  (contains(path, a.cwd, b.cwd) || contains(path, b.cwd, a.cwd));

const reserve = (
  path: Path.Path,
  reservation: Reservation,
  tracker: Quiescence.QuiescenceTracker,
): Effect.Effect<void> =>
  Effect.suspend(() => {
    for (const held of reservations) {
      if (conflicts(path, held, reservation)) {
        return tracker
          .waiting(Deferred.await(reservationReleased))
          .pipe(Effect.andThen(reserve(path, reservation, tracker)));
      }
    }
    reservations.add(reservation);
    return Effect.void;
  });

const release = (reservation: Reservation) =>
  Effect.sync(() => {
    if (!reservations.delete(reservation)) return;
    const released = reservationReleased;
    reservationReleased = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(released, Effect.void);
  });

// A worktree removed by storage cleanup is recreated inside the reserved
// section, so resolve its nearest existing ancestor: a symlink alias above it
// must still canonicalize the same on both sides. Walks at most the path depth.
export const canonicalize = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.Effect<string> =>
  fileSystem.realPath(target).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => {
      const parent = path.dirname(target);
      return parent === target
        ? Effect.succeed(target)
        : canonicalize(fileSystem, path, parent).pipe(
            Effect.map((resolved) => path.join(resolved, path.basename(target))),
          );
    }),
    Effect.orElseSucceed(() => target),
  );

const withReservation =
  (kind: Reservation["kind"]) =>
  <A, E, R>(
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    cwd: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    canonicalize(fileSystem, path, cwd).pipe(
      Effect.flatMap((canonical) => {
        const reservation: Reservation = { cwd: canonical, kind };
        return Quiescence.Quiescence.pipe(
          Effect.flatMap((tracker) => reserve(path, reservation, tracker)),
          Effect.andThen(effect),
          Effect.ensuring(release(reservation)),
        );
      }),
    );

/** Exclusive over every overlapping workspace while checkpoint files are restored. */
export const withCheckpointRestoreReservation = withReservation("restore");

/** Exclusive over every overlapping workspace while a checkout changes its ref. */
export const withCheckoutSwitchReservation = withReservation("checkout-switch");

/**
 * As withCheckoutSwitchReservation, but runs `onBusy` with the kind of the reservation in the
 * way instead of waiting, so a caller that already holds a lease can take it without deadlocking.
 */
export const withCheckoutSwitchReservationOrElse = <A, E, R, A2, E2, R2>(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
  effect: Effect.Effect<A, E, R>,
  onBusy: (held: ReservationKind) => Effect.Effect<A2, E2, R2>,
): Effect.Effect<A | A2, E | E2, R | R2> =>
  canonicalize(fileSystem, path, cwd).pipe(
    Effect.flatMap((canonical) => {
      const reservation: Reservation = { cwd: canonical, kind: "checkout-switch" };
      return Effect.suspend((): Effect.Effect<A | A2, E | E2, R | R2> => {
        for (const held of reservations) {
          if (conflicts(path, held, reservation)) return onBusy(held.kind);
        }
        reservations.add(reservation);
        return effect;
      }).pipe(Effect.ensuring(release(reservation)));
    }),
  );

/** Waits out overlapping restores and ref switches; turn startups never wait on each other. */
export const withTurnStartReservation = withReservation("turn-start");

export interface WorkspacePathTarget {
  readonly path: string;
  /**
   * True when the operation follows a leaf symlink (affecting its target); false when it only
   * unlinks the symlink entry without touching the referent.
   */
  readonly followLeafSymlink: boolean;
}

const normalizePathForCompare = (
  path: Path.Path,
  value: string,
  hostPlatform: NodeJS.Platform,
  caseInsensitiveDarwin = false,
): string => {
  if (hostPlatform === "win32" || isWindowsAbsolutePath(value)) {
    const folded = value.toLowerCase();
    return path.sep === "\\" ? folded.replaceAll("/", "\\") : folded.replaceAll("\\", "/");
  }
  if (hostPlatform === "darwin") {
    const normalized = value.normalize("NFC");
    return caseInsensitiveDarwin ? normalized.toLowerCase() : normalized;
  }
  return value;
};

const containsPath = (
  path: Path.Path,
  parent: string,
  child: string,
  hostPlatform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): boolean =>
  contains(
    path,
    normalizePathForCompare(path, parent, hostPlatform),
    normalizePathForCompare(path, child, hostPlatform),
  );

const fileIdentity = (info: FileSystem.File.Info): string | null =>
  Option.match(info.ino, {
    onNone: () => null,
    onSome: (ino) => (ino === 0n ? null : `${info.dev}:${ino}`),
  });

const statIdentity = (fileSystem: FileSystem.FileSystem, target: string) =>
  fileSystem.stat(target).pipe(
    Effect.map(fileIdentity),
    Effect.orElseSucceed(() => null),
  );

const lstatIdentity = (fileSystem: FileSystem.FileSystem, target: string) =>
  fileSystem.lstat(target).pipe(
    Effect.map(fileIdentity),
    Effect.orElseSucceed(() => null),
  );

const MAX_SYMLINK_HOPS = 40;

// Untraced: per-path fs probes invoked inside traced TaskFolders, ProjectService, and StorageCleanup spans.
const resolveTargetPathForms = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: WorkspacePathTarget,
) {
  const resolved = path.resolve(target.path);
  // Touching a WSL share from Windows goes through WSL, so those paths stay as written.
  if (isWslSharePath(target.path)) return [resolved];
  const firstHop = yield* fileSystem.readLink(resolved).pipe(Effect.option);
  if (Option.isNone(firstHop)) {
    const real = yield* canonicalize(fileSystem, path, resolved);
    return [...new Set([resolved, real])];
  }
  const parentReal = yield* canonicalize(fileSystem, path, path.dirname(resolved));
  const forms = new Set<string>([resolved, path.join(parentReal, path.basename(resolved))]);
  if (!target.followLeafSymlink) return [...forms];
  // Retain intermediate symlink hops so unlinking one protects a path that traverses it.
  let current = resolved;
  let nextLink: Option.Option<string> = firstHop;
  for (let hop = 0; hop < MAX_SYMLINK_HOPS && Option.isSome(nextLink); hop++) {
    const next = path.resolve(path.dirname(current), nextLink.value);
    if (forms.has(next)) break;
    forms.add(next);
    const nextParentReal = yield* canonicalize(fileSystem, path, path.dirname(next));
    forms.add(path.join(nextParentReal, path.basename(next)));
    current = next;
    nextLink = yield* fileSystem.readLink(current).pipe(Effect.option);
  }
  forms.add(yield* canonicalize(fileSystem, path, resolved));
  return [...forms];
});

const resolveTargetIdentities = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: WorkspacePathTarget,
) {
  if (isWslSharePath(target.path)) return [] as ReadonlyArray<string>;
  const resolved = path.resolve(target.path);
  const lstatId = yield* lstatIdentity(fileSystem, resolved);
  if (!target.followLeafSymlink) return lstatId === null ? [] : [lstatId];
  const statId = yield* statIdentity(fileSystem, resolved);
  return [...new Set([lstatId, statId].filter((id): id is string => id !== null))];
});

const normalizeExactPath = (path: Path.Path, value: string, hostPlatform: NodeJS.Platform) => {
  if (hostPlatform === "win32" || isWindowsAbsolutePath(value)) {
    return path.sep === "\\" ? value.replaceAll("/", "\\") : value.replaceAll("\\", "/");
  }
  return hostPlatform === "darwin" ? value.normalize("NFC") : value;
};

/**
 * Whether `left` and `right` name the same workspace path, accounting for symlink aliases,
 * macOS Unicode normalization, and case-insensitive volumes via `dev:ino` (falling back to
 * Windows case-folding only when filesystem identity is unavailable). When
 * `followRightLeafSymlink` is false and `right` is a symlink, only the link entry itself matches.
 */
export const sameWorkspacePath = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  left: string,
  right: string,
  hostPlatform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
  options?: { readonly followRightLeafSymlink?: boolean },
) {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  if (
    normalizeExactPath(path, resolvedLeft, hostPlatform) ===
    normalizeExactPath(path, resolvedRight, hostPlatform)
  ) {
    return true;
  }
  if (isWslSharePath(left) || isWslSharePath(right)) {
    return (
      normalizePathForCompare(path, resolvedLeft, hostPlatform) ===
      normalizePathForCompare(path, resolvedRight, hostPlatform)
    );
  }
  const followRightLeaf = options?.followRightLeafSymlink ?? true;
  const rightIsLink =
    !followRightLeaf &&
    (yield* fileSystem.readLink(resolvedRight).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    ));
  if (rightIsLink) {
    const [leftParentReal, rightParentReal] = yield* Effect.all([
      canonicalize(fileSystem, path, path.dirname(resolvedLeft)),
      canonicalize(fileSystem, path, path.dirname(resolvedRight)),
    ]);
    const leftEntry = path.join(leftParentReal, path.basename(resolvedLeft));
    const rightEntry = path.join(rightParentReal, path.basename(resolvedRight));
    if (
      normalizeExactPath(path, leftEntry, hostPlatform) ===
      normalizeExactPath(path, rightEntry, hostPlatform)
    ) {
      return true;
    }
    const [leftLstat, rightLstat] = yield* Effect.all([
      lstatIdentity(fileSystem, resolvedLeft),
      lstatIdentity(fileSystem, resolvedRight),
    ]);
    if (leftLstat !== null && rightLstat !== null) return leftLstat === rightLstat;
    return (
      normalizePathForCompare(path, leftEntry, hostPlatform) ===
      normalizePathForCompare(path, rightEntry, hostPlatform)
    );
  }
  const [canonicalLeft, canonicalRight] = yield* Effect.all([
    canonicalize(fileSystem, path, resolvedLeft),
    canonicalize(fileSystem, path, resolvedRight),
  ]);
  if (
    normalizeExactPath(path, canonicalLeft, hostPlatform) ===
    normalizeExactPath(path, canonicalRight, hostPlatform)
  ) {
    return true;
  }
  const [leftStat, rightStat] = yield* Effect.all([
    statIdentity(fileSystem, resolvedLeft),
    statIdentity(fileSystem, resolvedRight),
  ]);
  if (leftStat !== null && rightStat !== null) {
    if (leftStat === rightStat) return true;
    const [leftLstat, rightLstat] = yield* Effect.all([
      lstatIdentity(fileSystem, resolvedLeft),
      lstatIdentity(fileSystem, resolvedRight),
    ]);
    return leftLstat !== null && leftLstat === rightLstat;
  }
  const [leftLstat, rightLstat] = yield* Effect.all([
    lstatIdentity(fileSystem, resolvedLeft),
    lstatIdentity(fileSystem, resolvedRight),
  ]);
  if (leftLstat !== null && rightLstat !== null) {
    return leftLstat === rightLstat;
  }
  return (
    normalizePathForCompare(path, canonicalLeft, hostPlatform) ===
    normalizePathForCompare(path, canonicalRight, hostPlatform)
  );
});

/**
 * Returns the first project whose workspace root is one of `targets` or lies inside one, matching
 * without trimming whitespace and using `dev:ino` ancestor identity for case-insensitive volumes.
 */
export const findProjectInsideWorkspaceTargets = Effect.fnUntraced(function* <
  TProject extends { readonly workspaceRoot: string },
>(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  targets: ReadonlyArray<WorkspacePathTarget>,
  projects: ReadonlyArray<TProject>,
  hostPlatform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
) {
  if (targets.length === 0 || projects.length === 0) return null;
  const removedForms = (yield* Effect.forEach(targets, (target) =>
    resolveTargetPathForms(fileSystem, path, target),
  )).flat();
  const removedIdentities = new Set(
    (yield* Effect.forEach(targets, (target) =>
      resolveTargetIdentities(fileSystem, path, target),
    )).flat(),
  );
  const ancestorMatches = new Map<string, boolean>();
  const hasRemovedAncestor = Effect.fnUntraced(function* (candidate: string) {
    const chain: string[] = [];
    let current = candidate;
    let matched = false;
    while (true) {
      const cached = ancestorMatches.get(current);
      if (cached !== undefined) {
        matched = cached;
        break;
      }
      chain.push(current);
      const id = yield* lstatIdentity(fileSystem, current);
      if (id !== null && removedIdentities.has(id)) {
        matched = true;
        break;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    for (const entry of chain) ancestorMatches.set(entry, matched);
    return matched;
  });
  for (const project of projects) {
    const projectForms = yield* resolveTargetPathForms(fileSystem, path, {
      path: project.workspaceRoot,
      followLeafSymlink: true,
    });
    if (
      removedForms.some((removedForm) =>
        projectForms.some((projectForm) =>
          containsPath(path, removedForm, projectForm, hostPlatform),
        ),
      )
    ) {
      return project;
    }
    if (removedIdentities.size === 0 || isWslSharePath(project.workspaceRoot)) continue;
    for (const projectForm of projectForms) {
      if (yield* hasRemovedAncestor(projectForm)) return project;
    }
  }
  return null;
});

interface WorkspacePathSnapshot {
  readonly forms: ReadonlyArray<string>;
  readonly identities: ReadonlySet<string>;
  readonly ancestorIdentities: ReadonlySet<string>;
}

interface WorkspaceBoundaryReservation {
  readonly kind: "project-registration" | "workspace-removal";
  readonly entries: ReadonlyArray<WorkspacePathSnapshot>;
}

const workspaceBoundaryReservations = new Set<WorkspaceBoundaryReservation>();
let workspaceBoundaryReleased = Deferred.makeUnsafe<void>();

const collectAncestorIdentities = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  forms: ReadonlyArray<string>,
) {
  const identities = new Set<string>();
  const visited = new Set<string>();
  for (const form of forms) {
    let current = form;
    while (!visited.has(current)) {
      visited.add(current);
      const id = yield* lstatIdentity(fileSystem, current);
      if (id !== null) identities.add(id);
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return identities;
});

const snapshotBoundaryReservation = Effect.fnUntraced(function* (
  kind: WorkspaceBoundaryReservation["kind"],
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  targets: ReadonlyArray<WorkspacePathTarget>,
) {
  const entries = yield* Effect.forEach(targets, (target) =>
    Effect.gen(function* () {
      const forms = yield* resolveTargetPathForms(fileSystem, path, target);
      const identities = new Set(yield* resolveTargetIdentities(fileSystem, path, target));
      const ancestorIdentities = isWslSharePath(target.path)
        ? new Set<string>()
        : yield* collectAncestorIdentities(fileSystem, path, forms);
      for (const id of identities) ancestorIdentities.add(id);
      return { forms, identities, ancestorIdentities } satisfies WorkspacePathSnapshot;
    }),
  );
  return { kind, entries } satisfies WorkspaceBoundaryReservation;
});

const containsBoundaryPath = (
  path: Path.Path,
  parent: string,
  child: string,
  hostPlatform: NodeJS.Platform,
) =>
  contains(
    path,
    normalizePathForCompare(path, parent, hostPlatform, true),
    normalizePathForCompare(path, child, hostPlatform, true),
  );

const boundaryEntriesOverlap = (
  path: Path.Path,
  hostPlatform: NodeJS.Platform,
  a: WorkspacePathSnapshot,
  b: WorkspacePathSnapshot,
): boolean => {
  for (const fa of a.forms) {
    for (const fb of b.forms) {
      if (
        containsBoundaryPath(path, fa, fb, hostPlatform) ||
        containsBoundaryPath(path, fb, fa, hostPlatform)
      ) {
        return true;
      }
    }
  }
  for (const id of a.identities) {
    if (b.ancestorIdentities.has(id)) return true;
  }
  for (const id of b.identities) {
    if (a.ancestorIdentities.has(id)) return true;
  }
  return false;
};

const boundaryConflicts = (
  path: Path.Path,
  hostPlatform: NodeJS.Platform,
  a: WorkspaceBoundaryReservation,
  b: WorkspaceBoundaryReservation,
): boolean =>
  (a.kind !== "project-registration" || b.kind !== "project-registration") &&
  a.entries.some((entryA) =>
    b.entries.some((entryB) => boundaryEntriesOverlap(path, hostPlatform, entryA, entryB)),
  );

const releaseWorkspaceBoundary = (reservation: WorkspaceBoundaryReservation) => {
  if (!workspaceBoundaryReservations.delete(reservation)) return;
  const released = workspaceBoundaryReleased;
  workspaceBoundaryReleased = Deferred.makeUnsafe<void>();
  Deferred.doneUnsafe(released, Effect.void);
};

// Coordinates project registration/relocation against worktree/task-folder removal across
// ancestor, descendant, symlink, and case-insensitive paths. Separate from workspace leases so
// registering a subdirectory collides with removing a parent worktree without lock cycles.
const withWorkspaceBoundaryReservation = <A, E, R>(
  kind: WorkspaceBoundaryReservation["kind"],
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  targets: ReadonlyArray<WorkspacePathTarget>,
  effect: Effect.Effect<A, E, R>,
  hostPlatform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): Effect.Effect<A, E, R> => {
  if (targets.length === 0) return effect;
  return Effect.uninterruptibleMask((restore) => {
    let heldReservation: WorkspaceBoundaryReservation | null = null;
    const acquire: Effect.Effect<void> = Effect.gen(function* () {
      while (heldReservation === null) {
        const candidate = yield* restore(
          snapshotBoundaryReservation(kind, fileSystem, path, targets),
        );
        let gate: Deferred.Deferred<void> | null = null;
        for (const held of workspaceBoundaryReservations) {
          if (boundaryConflicts(path, hostPlatform, held, candidate)) {
            gate = workspaceBoundaryReleased;
            break;
          }
        }
        if (gate === null) {
          workspaceBoundaryReservations.add(candidate);
          heldReservation = candidate;
        } else {
          yield* restore(Deferred.await(gate));
        }
      }
    });
    return acquire.pipe(
      Effect.andThen(restore(effect)),
      Effect.ensuring(
        Effect.sync(() => {
          if (heldReservation === null) return;
          releaseWorkspaceBoundary(heldReservation);
          heldReservation = null;
        }),
      ),
    );
  });
};

/** Waits out overlapping worktree removals while a project registers or relocates its folder. */
export const withProjectRegistrationReservation = <A, E, R>(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  workspaceRoot: string,
  effect: Effect.Effect<A, E, R>,
  hostPlatform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): Effect.Effect<A, E, R> =>
  withWorkspaceBoundaryReservation(
    "project-registration",
    fileSystem,
    path,
    [{ path: workspaceRoot, followLeafSymlink: true }],
    effect,
    hostPlatform,
  );

/** Excludes overlapping project registrations and removals while checking and deleting worktrees. */
export const withWorkspaceRemovalReservation = <A, E, R>(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  targets: ReadonlyArray<WorkspacePathTarget>,
  effect: Effect.Effect<A, E, R>,
  hostPlatform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): Effect.Effect<A, E, R> =>
  withWorkspaceBoundaryReservation(
    "workspace-removal",
    fileSystem,
    path,
    targets,
    effect,
    hostPlatform,
  );
