// oxlint-disable effecttsgo/node-builtin-import -- the guarded file read needs open
// flags (O_NOFOLLOW, O_NONBLOCK) the FileSystem service does not expose.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  type DefaultAppearancePreference,
  type DefaultThemePreference,
  EnvironmentTheme,
  EnvironmentThemeFile,
  EnvironmentThemeId,
  PROFILE_SYNC_MAX_THEME_BACKGROUND_BYTES,
  type ServerSettings as ServerSettingsContract,
  type ServerSettingsError,
  type ServerSettingsPatch,
  environmentThemeFileHasColors,
  THEME_CSS_MAX_LENGTH,
} from "@onicode/contracts";
import { fromJsonStringPretty } from "@onicode/shared/schemaJson";
import {
  sidebarRowLayoutProblem,
  type StoredSidebarRowLayout,
} from "@onicode/shared/sidebarRowLayout";
import { themeCssLoadsRemoteFiles } from "@onicode/shared/themeCss";
import { BUILT_IN_THEME_ID, UNPUBLISHABLE_THEME_IDS } from "@onicode/shared/themePalettes";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { lock } from "proper-lockfile";

import * as ServerConfig from "./config.ts";
import * as ServerSettings from "./serverSettings.ts";
import { pollUnreportedChanges, watchDirectoryPath } from "./watchDirectoryReplacements.ts";

const decodeEnvironmentThemeFileJsonExit = Schema.decodeUnknownExit(
  Schema.fromJsonString(EnvironmentThemeFile),
);
const encodeEnvironmentThemeFileJson = Schema.encodeEffect(
  fromJsonStringPretty(EnvironmentThemeFile),
);
const isEnvironmentThemeId = Schema.is(EnvironmentThemeId);

const THEME_FILE_SUFFIX = ".json";

const MAX_THEME_FILES = 32;
/**
 * Shared with publishing so it cannot accept files the watcher skips. Fits the longest CSS in any
 * JSON encoding, at up to 6 bytes per character for a `\uXXXX` escape, plus the colors.
 */
export const MAX_THEME_FILE_BYTES = 6 * THEME_CSS_MAX_LENGTH + 16 * 1024;
const MAX_THEME_TOTAL_BYTES = 6 * MAX_THEME_FILE_BYTES;
// Directory identities the poll compares; no listing produces either.
const MISSING_DIRECTORY = "missing";
const STALE_READ = "\u0000stale";

/** A theme's background is `<id>.<extension>` beside `<id>.json`; earlier extensions win. */
const THEME_BACKGROUND_EXTENSIONS = ["webp", "png", "jpg", "jpeg"] as const;
export const MAX_THEME_BACKGROUND_BYTES = PROFILE_SYNC_MAX_THEME_BACKGROUND_BYTES;

export type ThemeBackgroundExtension = (typeof THEME_BACKGROUND_EXTENSIONS)[number];

export interface SyncedThemeBackground {
  readonly extension: ThemeBackgroundExtension;
  readonly bytes: Uint8Array;
  readonly sha256: string;
}

export type SyncedThemeFile = Omit<EnvironmentThemeFile, "css">;

export interface ExportedSyncableTheme {
  readonly themeId: string;
  /** Class A payload (`theme/<id>`): palette/variants/syntax without custom CSS. */
  readonly theme: SyncedThemeFile;
  /** Class A background blob (`<= 16 MiB`) when present and within cap. */
  readonly background?: SyncedThemeBackground;
  /** Populated when a local background image exceeds the 16 MiB sync cap. */
  readonly backgroundTooLarge?: { readonly bytes: number; readonly cap: number };
  /** Class B payload (`theme-css/<id>`): custom CSS stored separately for approval. */
  readonly css?: string;
}

export interface AtomicThemeDefaultEntry {
  readonly defaultTheme: DefaultThemePreference;
  readonly defaultThemeSetAt: string;
}

export interface AtomicAppearanceDefaultEntry {
  readonly defaultAppearance: DefaultAppearancePreference;
  readonly defaultAppearanceSetAt: string;
}

export interface AtomicSidebarRowLayoutDefaultEntry {
  readonly defaultSidebarRowLayout: StoredSidebarRowLayout;
  readonly defaultSidebarRowLayoutSetAt: string;
}

export interface ExportedAtomicThemeDefaults {
  readonly theme: AtomicThemeDefaultEntry;
  readonly appearance: AtomicAppearanceDefaultEntry;
  readonly sidebarRowLayout: AtomicSidebarRowLayoutDefaultEntry;
}

export type AtomicThemeDefaultInput =
  | { readonly kind: "theme"; readonly value: AtomicThemeDefaultEntry }
  | { readonly kind: "appearance"; readonly value: AtomicAppearanceDefaultEntry }
  | {
      readonly kind: "sidebarRowLayout";
      readonly value: AtomicSidebarRowLayoutDefaultEntry;
    };

export type ApplySyncedThemeResult =
  | { readonly status: "applied" }
  | { readonly status: "too_large"; readonly bytes: number; readonly cap: number };

const sha256Hex = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

/** Strips Class B custom CSS so Class A `theme/<id>` payloads never carry unapproved styles. */
function stripThemeFileCss(file: EnvironmentThemeFile): SyncedThemeFile {
  const { css: _css, ...palette } = file;
  return palette;
}

function extractAtomicThemeDefaults(
  settings: Pick<
    ServerSettingsContract,
    | "defaultTheme"
    | "defaultThemeSetAt"
    | "defaultAppearance"
    | "defaultAppearanceSetAt"
    | "defaultSidebarRowLayout"
    | "defaultSidebarRowLayoutSetAt"
  >,
): ExportedAtomicThemeDefaults {
  return {
    theme: {
      defaultTheme: settings.defaultTheme,
      defaultThemeSetAt: settings.defaultThemeSetAt,
    },
    appearance: {
      defaultAppearance: settings.defaultAppearance,
      defaultAppearanceSetAt: settings.defaultAppearanceSetAt,
    },
    sidebarRowLayout: {
      defaultSidebarRowLayout: settings.defaultSidebarRowLayout,
      defaultSidebarRowLayoutSetAt: settings.defaultSidebarRowLayoutSetAt,
    },
  };
}

function atomicThemeDefaultToSettingsPatch(input: AtomicThemeDefaultInput): ServerSettingsPatch {
  if (input.kind === "theme") {
    return {
      defaultTheme: input.value.defaultTheme,
      defaultThemeSetAt: input.value.defaultThemeSetAt,
    };
  }
  if (input.kind === "appearance") {
    return {
      defaultAppearance: input.value.defaultAppearance,
      defaultAppearanceSetAt: input.value.defaultAppearanceSetAt,
    };
  }
  return {
    defaultSidebarRowLayout: input.value.defaultSidebarRowLayout,
    defaultSidebarRowLayoutSetAt: input.value.defaultSidebarRowLayoutSetAt,
  };
}

interface PublishedThemes {
  readonly seq: number;
  readonly themes: ReadonlyArray<EnvironmentTheme>;
}

const INVALID_ID =
  "is not a valid theme id. Use lowercase letters, digits, and hyphens, and not a built-in name.";
const NOT_PUBLISHED = "could not be published. The themes directory may be full or not writable.";

/** A theme the service will not publish or select. `problem` ends the sentence naming it. */
export class EnvironmentThemeRefusedError extends Schema.TaggedError<EnvironmentThemeRefusedError>()(
  "EnvironmentThemeRefusedError",
  {
    themeId: Schema.String,
    problem: Schema.String,
    known: Schema.optional(Schema.Array(Schema.String)),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const known = this.known ? ` Available: ${this.known.join(", ")}.` : "";
    return `Theme "${this.themeId}" ${this.problem}${known}`;
  }
}

/**
 * Hold through the settings write so CLI and server publishers share one catalog snapshot.
 * Returns a guard that skips a rollback once a stalled holder has lost the lock to another.
 */
export const acquireThemePublishLock = Effect.fn("EnvironmentTheme.acquirePublishLock")(function* (
  themesDir: string,
  themeId: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs
    .makeDirectory(themesDir, { recursive: true })
    .pipe(
      Effect.mapError(
        (cause) => new EnvironmentThemeRefusedError({ themeId, problem: NOT_PUBLISHED, cause }),
      ),
    );
  let compromised = false;
  yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        lock(themesDir, {
          lockfilePath: NodePath.join(themesDir, ".oni-theme-publish.lock"),
          stale: 60_000,
          onCompromised: () => {
            compromised = true;
          },
        }),
      catch: (cause) =>
        new EnvironmentThemeRefusedError({
          themeId,
          problem:
            (cause as { code?: unknown } | null)?.code === "ELOCKED"
              ? "could not be published because the themes directory is busy. Try again."
              : NOT_PUBLISHED,
          cause,
        }),
    }),
    (release) => Effect.promise(() => release().catch(() => undefined)),
  );
  return (rollback: Effect.Effect<void>) =>
    Effect.suspend(() => (compromised ? Effect.void : rollback));
});

/** The settings write that makes a theme, mode, or sidebar row layout the default failed. */
export class EnvironmentThemeNotSelectedError extends Schema.TaggedError<EnvironmentThemeNotSelectedError>()(
  "EnvironmentThemeNotSelectedError",
  {
    /** Absent when only the appearance or sidebar row layout was set. */
    themeId: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const subject = this.themeId === undefined ? "The change" : `Theme "${this.themeId}"`;
    return `${subject} was not applied, because the settings could not be saved.`;
  }
}

/** A caller without `providers:manage` attempted to write or delete a theme carrying Class B CSS. */
export class EnvironmentThemeCssPermissionError extends Schema.TaggedError<EnvironmentThemeCssPermissionError>()(
  "EnvironmentThemeCssPermissionError",
  {
    themeId: Schema.String,
  },
) {
  override get message(): string {
    return `Theme "${this.themeId}" includes custom CSS and requires providers:manage scope.`;
  }
}

export class EnvironmentThemeService extends Context.Service<
  EnvironmentThemeService,
  {
    readonly current: Effect.Effect<ReadonlyArray<EnvironmentTheme>>;

    /** The default theme id and the published themes, plus the one named `themeId`. */
    readonly read: (themeId?: string) => Effect.Effect<
      {
        readonly current: string;
        readonly sidebarRowLayout: StoredSidebarRowLayout;
        /** Where theme files and their background images live. */
        readonly themesDir: string;
        readonly themes: ReadonlyArray<EnvironmentTheme>;
        readonly theme?: EnvironmentTheme;
      },
      EnvironmentThemeRefusedError | ServerSettingsError
    >;

    /**
     * Makes `themeId` the environment theme, `appearance` its mode, and `sidebarRowLayout` its
     * sidebar row layout, so connected clients switch to them. With `theme`, first publishes that
     * file under the id, replacing one already there. The layout must already be valid.
     */
    readonly apply: (
      input: (
        | {
            readonly themeId: string;
            readonly theme?: EnvironmentThemeFile | undefined;
          }
        | { readonly themeId?: undefined }
      ) & {
        readonly appearance?: Exclude<DefaultAppearancePreference, ""> | undefined;
        readonly sidebarRowLayout?: StoredSidebarRowLayout | undefined;
      },
    ) => Effect.Effect<void, EnvironmentThemeRefusedError | EnvironmentThemeNotSelectedError>;

    /** Publishes or updates a theme file under `themeId`, optionally selecting it as default. */
    readonly upsertTheme: (input: {
      readonly themeId: string;
      readonly theme: EnvironmentThemeFile;
      readonly select?: boolean;
      readonly canManageCss?: boolean;
    }) => Effect.Effect<
      ReadonlyArray<EnvironmentTheme>,
      | EnvironmentThemeRefusedError
      | EnvironmentThemeNotSelectedError
      | EnvironmentThemeCssPermissionError
    >;

    /** Deletes a theme file and its background assets, returning whether it existed. */
    readonly deleteTheme: (
      themeId: string,
      options?: { readonly canManageCss?: boolean },
    ) => Effect.Effect<
      { readonly removed: boolean; readonly themes: ReadonlyArray<EnvironmentTheme> },
      EnvironmentThemeRefusedError | EnvironmentThemeCssPermissionError
    >;

    /** Subscribes before reading to retain changes during connection. */
    readonly streamChanges: Stream.Stream<ReadonlyArray<EnvironmentTheme>>;

    /** Exports published themes split into Class A palette+background and Class B custom CSS. */
    readonly exportSyncableThemes: () => Effect.Effect<ReadonlyArray<ExportedSyncableTheme>>;

    /** Applies a Class A `theme/<id>` palette/background without altering approved local CSS. */
    readonly applySyncedTheme: (input: {
      readonly themeId: string;
      readonly theme: SyncedThemeFile;
      readonly background?: SyncedThemeBackground | null;
    }) => Effect.Effect<ApplySyncedThemeResult, EnvironmentThemeRefusedError>;

    /** Applies or removes approved Class B `theme-css/<id>` on an existing published theme. */
    readonly applyApprovedSyncedThemeCss: (input: {
      readonly themeId: string;
      readonly css: string | null;
    }) => Effect.Effect<void, EnvironmentThemeRefusedError>;

    /** Removes a synced theme file and its background assets. */
    readonly removeSyncedTheme: (
      themeId: string,
    ) => Effect.Effect<void, EnvironmentThemeRefusedError>;

    /** Exports atomic `theme-default/{theme,appearance}` pairs from server settings. */
    readonly exportAtomicThemeDefaults: () => Effect.Effect<
      ExportedAtomicThemeDefaults,
      ServerSettingsError
    >;

    /** Applies one atomic `theme-default/{theme,appearance}` pair. */
    readonly applyAtomicThemeDefault: (
      input: AtomicThemeDefaultInput,
    ) => Effect.Effect<void, EnvironmentThemeRefusedError | EnvironmentThemeNotSelectedError>;
  }
>()("onicode/environmentTheme/EnvironmentThemeService") {}

/** True when anything, a dangling symlink included, is at the path. */
const pathIsTaken = (filePath: string): boolean => {
  try {
    NodeFS.lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
};

/** Validates and reads one handle; rejects symlinked files, allows symlinked directories.
 * Uses non-blocking opens against FIFOs; Windows lacks these flags and checks symlinks with lstat. */
export const readThemeFileGuarded = (
  filePath: string,
  maxBytes: number,
  onMissing?: () => void,
): string | null => {
  let fd: number;
  try {
    if (NodeFS.constants.O_NOFOLLOW === undefined && NodeFS.lstatSync(filePath).isSymbolicLink()) {
      return null;
    }
    fd = NodeFS.openSync(
      filePath,
      NodeFS.constants.O_RDONLY |
        (NodeFS.constants.O_NOFOLLOW ?? 0) |
        (NodeFS.constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") onMissing?.();
    return null;
  }
  try {
    const info = NodeFS.fstatSync(fd);
    if (!info.isFile() || info.size > maxBytes) return null;
    const contents = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < contents.length) {
      const read = NodeFS.readSync(fd, contents, offset, contents.length - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    // Unlike Buffer#toString, TextDecoder drops a UTF-8 BOM, which JSON.parse rejects.
    return new TextDecoder().decode(contents.subarray(0, offset));
  } catch {
    return null;
  } finally {
    NodeFS.closeSync(fd);
  }
};

/**
 * The background image published beside `themeId`, if any. Symlinks and oversized files are
 * skipped. `entries` lets a directory scan skip lookups for names it did not list.
 */
export function findThemeBackground(
  themesDir: string,
  themeId: string,
  entries?: ReadonlySet<string>,
): { readonly path: string; readonly revision: string } | null {
  for (const extension of THEME_BACKGROUND_EXTENSIONS) {
    const name = `${themeId}.${extension}`;
    if (entries !== undefined && !entries.has(name)) continue;
    // Native separators: the asset route refuses a path that differs from its canonical form.
    const filePath = NodePath.join(themesDir, name);
    let info: NodeFS.BigIntStats;
    try {
      info = NodeFS.lstatSync(filePath, { bigint: true });
    } catch {
      continue;
    }
    if (!info.isFile() || info.size > MAX_THEME_BACKGROUND_BYTES) continue;
    return {
      path: filePath,
      revision: [info.ino, info.size, info.mtimeNs].map((part) => part.toString(36)).join("-"),
    };
  }
  return null;
}

function readThemeBackgroundForSync(
  themesDir: string,
  themeId: string,
  entries?: ReadonlySet<string>,
):
  | { readonly background: SyncedThemeBackground }
  | { readonly tooLarge: { readonly bytes: number; readonly cap: number } }
  | null {
  for (const extension of THEME_BACKGROUND_EXTENSIONS) {
    const name = `${themeId}.${extension}`;
    if (entries !== undefined && !entries.has(name)) continue;
    const filePath = NodePath.join(themesDir, name);
    let fd: number;
    try {
      fd = NodeFS.openSync(
        filePath,
        NodeFS.constants.O_RDONLY |
          (NodeFS.constants.O_NOFOLLOW ?? 0) |
          (NodeFS.constants.O_NONBLOCK ?? 0),
      );
    } catch {
      continue;
    }
    try {
      const fdInfo = NodeFS.fstatSync(fd);
      if (!fdInfo.isFile()) continue;
      if (fdInfo.size > MAX_THEME_BACKGROUND_BYTES) {
        return { tooLarge: { bytes: fdInfo.size, cap: MAX_THEME_BACKGROUND_BYTES } };
      }
      const contents = Buffer.alloc(fdInfo.size);
      let offset = 0;
      while (offset < contents.length) {
        const read = NodeFS.readSync(fd, contents, offset, contents.length - offset, offset);
        if (read <= 0) break;
        offset += read;
      }
      const bytes = new Uint8Array(contents.subarray(0, offset));
      return {
        background: {
          extension,
          bytes,
          sha256: sha256Hex(bytes),
        },
      };
    } catch {
      continue;
    } finally {
      NodeFS.closeSync(fd);
    }
  }
  return null;
}

export const readPublishedThemes = Effect.fn(function* (
  themesDir: string,
  /** Runs when the directory or a file it listed is gone, as when an ancestor moves mid-read. */
  onPathMissing: Effect.Effect<void> = Effect.void,
) {
  const fs = yield* FileSystem.FileSystem;
  const entries = yield* Effect.catch(fs.readDirectory(themesDir), (error) =>
    Effect.as(error.reason._tag === "NotFound" ? onPathMissing : Effect.void, []),
  );
  let listedFileMissing = false;
  const markListedFileMissing = () => {
    listedFileMissing = true;
  };

  const themes: Array<EnvironmentTheme> = [];
  const entryNames = new Set(entries);
  let examined = 0;
  let totalBytes = 0;
  for (const entry of entries.toSorted()) {
    if (!entry.endsWith(THEME_FILE_SUFFIX)) continue;
    const id = entry.slice(0, -THEME_FILE_SUFFIX.length);
    // Reserved ids shadow built-ins or capture clients that never chose them.
    if (!isEnvironmentThemeId(id) || UNPUBLISHABLE_THEME_IDS.has(id)) continue;

    // Cap examined files, not accepted themes, to bound work on malformed directories.
    examined += 1;
    if (examined > MAX_THEME_FILES) {
      yield* Effect.logWarning("ignoring environment theme files past the limit", {
        path: themesDir,
        limit: MAX_THEME_FILES,
      });
      break;
    }

    const filePath = `${themesDir}/${entry}`;
    const raw = readThemeFileGuarded(filePath, MAX_THEME_FILE_BYTES, markListedFileMissing);
    if (raw === null) {
      yield* Effect.logWarning("ignoring unusable environment theme file", {
        path: filePath,
        limit: MAX_THEME_FILE_BYTES,
      });
      continue;
    }
    if (raw.trim().length === 0) continue;

    const decoded = decodeEnvironmentThemeFileJsonExit(raw);
    if (decoded._tag === "Failure") {
      yield* Effect.logWarning("ignoring invalid environment theme", {
        path: filePath,
        detail: Cause.pretty(decoded.cause),
      });
      continue;
    }
    const file = decoded.value;
    if (!environmentThemeFileHasColors(file)) {
      yield* Effect.logWarning("ignoring environment theme without colors", { path: filePath });
      continue;
    }
    if (file.css !== undefined && themeCssLoadsRemoteFiles(file.css)) {
      yield* Effect.logWarning("ignoring environment theme with unsafe CSS", { path: filePath });
      continue;
    }

    totalBytes += Buffer.byteLength(raw);
    if (totalBytes > MAX_THEME_TOTAL_BYTES) {
      yield* Effect.logWarning("ignoring environment themes past the total size limit", {
        path: themesDir,
        limit: MAX_THEME_TOTAL_BYTES,
      });
      break;
    }

    const background = findThemeBackground(themesDir, id, entryNames);
    themes.push({ id, ...file, ...(background ? { background: background.revision } : {}) });
  }
  if (listedFileMissing) yield* onPathMissing;
  return themes;
});

const SyncOwnedThemesFile = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    themeIds: Schema.Array(Schema.String),
  }),
);
const decodeSyncOwnedThemesFile = Schema.decodeUnknownOption(SyncOwnedThemesFile);
const encodeSyncOwnedThemesFile = Schema.encodeSync(SyncOwnedThemesFile);

const make = Effect.gen(function* () {
  const { environmentThemesDir, stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const settings = yield* ServerSettings.ServerSettingsService;
  const syncOwnedThemesPath = NodePath.join(stateDir, "synced-themes.json");
  const initialSyncOwned = new Set<string>();
  const syncOwnedRaw = yield* fs.readFileString(syncOwnedThemesPath).pipe(Effect.option);
  if (Option.isSome(syncOwnedRaw)) {
    const decoded = decodeSyncOwnedThemesFile(syncOwnedRaw.value);
    if (Option.isSome(decoded)) {
      for (const id of decoded.value.themeIds) initialSyncOwned.add(id);
    }
  }
  const syncOwnedThemesRef = yield* Ref.make<ReadonlySet<string>>(initialSyncOwned);
  const persistSyncOwnedThemesLocked = Effect.fn("EnvironmentTheme.persistSyncOwnedThemesLocked")(
    function* (next: ReadonlySet<string>) {
      yield* fs.makeDirectory(stateDir, { recursive: true }).pipe(Effect.ignore);
      const nowMs = yield* Clock.currentTimeMillis;
      const staging = `${syncOwnedThemesPath}.staging-${process.pid}-${nowMs}`;
      const serialized = encodeSyncOwnedThemesFile({
        version: 1,
        themeIds: [...next].toSorted(),
      });
      yield* fs.writeFileString(staging, `${serialized}\n`).pipe(
        Effect.andThen(fs.rename(staging, syncOwnedThemesPath)),
        Effect.tapError(() => fs.remove(staging, { force: true }).pipe(Effect.ignore)),
        Effect.ignore,
      );
    },
  );
  // Sequence numbers let subscribers drop queued events older than their initial snapshot.
  const changes = yield* PubSub.sliding<PublishedThemes>(1);
  const published = yield* Ref.make<PublishedThemes>({ seq: 0, themes: [] });
  // Serialize read/compare/publish so slow older reads cannot publish with newer sequence numbers.
  const refreshSemaphore = yield* Semaphore.make(1);
  const watcherScope = yield* Scope.make("sequential");
  yield* Effect.addFinalizer(() => Scope.close(watcherScope, Exit.void));

  // The target's stat identity, any link target, and the directory entries as of the last read.
  // Files past the cap are never themes' own.
  const statIdentity = fs
    .stat(environmentThemesDir)
    .pipe(
      Effect.map(
        (info) =>
          `${info.dev}:${Option.getOrUndefined(info.ino)}:${Option.getOrUndefined(info.birthtime)?.getTime()}`,
      ),
    );
  const entryIdentity = fs.readLink(environmentThemesDir).pipe(
    Effect.matchEffect({
      onSuccess: (link) =>
        statIdentity.pipe(
          Effect.map((targetId) => `link:${targetId}:${link}`),
          Effect.orElseSucceed(() => `link:${MISSING_DIRECTORY}:${link}`),
        ),
      onFailure: () =>
        statIdentity.pipe(
          Effect.map((id) => `plain:${id}`),
          Effect.orElseSucceed(() => MISSING_DIRECTORY),
        ),
    }),
  );
  const readDirectoryIdentity = Effect.zipWith(
    entryIdentity,
    fs.readDirectory(environmentThemesDir).pipe(
      Effect.flatMap((entries) =>
        Effect.forEach(
          entries.toSorted().slice(0, MAX_THEME_FILES * 4),
          (entry) =>
            fs.stat(`${environmentThemesDir}/${entry}`).pipe(
              Effect.map(
                (info) =>
                  `${entry}:${Option.getOrUndefined(info.ino)}:${Option.getOrUndefined(info.mtime)?.getTime()}:${info.size}`,
              ),
              Effect.orElseSucceed(() => entry),
            ),
          { concurrency: 8 },
        ),
      ),
      Effect.map((entries) => ({ entries: entries.join("\n"), missing: false })),
      Effect.orElseSucceed(() => ({ entries: MISSING_DIRECTORY, missing: true })),
    ),
    (root, listing) => ({
      identity: root === MISSING_DIRECTORY ? MISSING_DIRECTORY : `${root}\n${listing.entries}`,
      missing: root === MISSING_DIRECTORY || listing.missing,
    }),
  );
  const directoryIdentity = Effect.map(readDirectoryIdentity, ({ identity }) => identity);
  const readIdentity = yield* SubscriptionRef.make("");

  const refresh = refreshSemaphore.withPermits(1)(
    Effect.gen(function* () {
      const { identity, missing } = yield* readDirectoryIdentity;
      yield* SubscriptionRef.set(readIdentity, identity);
      // A tree that moves away mid-read and returns unchanged keeps this identity, so mark the
      // read stale for the poll instead.
      const themes = yield* readPublishedThemes(
        environmentThemesDir,
        missing ? Effect.void : SubscriptionRef.set(readIdentity, STALE_READ),
      ).pipe(Effect.provideService(FileSystem.FileSystem, fs));
      // Compare the whole value so new fields cannot silently miss republishes.
      const [changed, next] = yield* Ref.modify(
        published,
        (previous): readonly [readonly [boolean, PublishedThemes], PublishedThemes] => {
          if (Equal.equals(previous.themes, themes)) return [[false, previous], previous];
          const updated: PublishedThemes = { seq: previous.seq + 1, themes };
          return [[true, updated], updated];
        },
      );
      if (changed) yield* PubSub.publish(changes, next).pipe(Effect.asVoid);
      return next;
    }),
  );

  yield* fs
    .makeDirectory(environmentThemesDir, { recursive: true })
    .pipe(Effect.ignoreCause({ log: true }));

  const watchDirectory = (directory: string) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const markReady = () => Deferred.doneUnsafe(ready, Exit.void);
        const events = fs.watch(directory, { onReady: markReady }).pipe(
          Stream.as(undefined),
          Stream.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Stream.empty,
          ),
          Stream.ignoreCause({ log: true }),
          Stream.ensuring(Effect.sync(markReady)),
        );
        return Stream.merge(events, Stream.fromEffect(Deferred.await(ready)));
      }),
    );

  // A change no watch reported means one missed its start or sits on a replaced directory,
  // so each registers them all again. A new watch refreshes once it is ready.
  const watchEvents = Stream.make(undefined).pipe(
    Stream.concat(pollUnreportedChanges(directoryIdentity, readIdentity)),
    Stream.switchMap(() =>
      watchDirectoryPath(environmentThemesDir, watchDirectory(environmentThemesDir)),
    ),
    // A save emits several events, and fs.watch can fire before content is flushed.
    Stream.debounce(Duration.millis(100)),
  );

  yield* refresh;
  yield* Stream.runForEach(watchEvents, () => refresh.pipe(Effect.ignoreCause({ log: true }))).pipe(
    Effect.ignoreCause({ log: true }),
    Effect.forkIn(watcherScope),
    Effect.asVoid,
  );

  // One publish at a time: they share a staging path, and each one checks what is served after it.
  const publishSemaphore = yield* Semaphore.make(1);

  /** Callers hold `publishSemaphore`. Succeeds with the effect that undoes this publish. */

  const publish = Effect.fnUntraced(function* (themeId: string, file: EnvironmentThemeFile) {
    if (UNPUBLISHABLE_THEME_IDS.has(themeId)) {
      return yield* new EnvironmentThemeRefusedError({ themeId, problem: INVALID_ID });
    }
    if (!environmentThemeFileHasColors(file)) {
      return yield* new EnvironmentThemeRefusedError({
        themeId,
        problem: "has no colors. Give canvas and accent, or at least one color role.",
      });
    }
    if (file.css !== undefined && themeCssLoadsRemoteFiles(file.css)) {
      return yield* new EnvironmentThemeRefusedError({
        themeId,
        problem:
          "has CSS that loads files. Remove @import, image-set(), and url() that is not data: or #id.",
      });
    }
    const contents = yield* encodeEnvironmentThemeFileJson(file).pipe(
      Effect.mapError(
        (cause) => new EnvironmentThemeRefusedError({ themeId, problem: NOT_PUBLISHED, cause }),
      ),
    );
    if (Buffer.byteLength(contents) > MAX_THEME_FILE_BYTES) {
      return yield* new EnvironmentThemeRefusedError({
        themeId,
        problem: `is larger than ${MAX_THEME_FILE_BYTES} bytes.`,
      });
    }

    const whileLocked = yield* acquireThemePublishLock(environmentThemesDir, themeId).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
    );
    const destination = `${environmentThemesDir}/${themeId}${THEME_FILE_SUFFIX}`;
    // The watcher reads only .json names, so it never sees a half-written file.
    const staging = `${destination}.staging-${process.pid}`;
    // Exclusive create: a link left at the staging path is removed, never written through.
    const replace = (next: string) =>
      fs.remove(staging, { force: true }).pipe(
        Effect.andThen(fs.writeFileString(staging, next, { flag: "wx" })),
        Effect.andThen(fs.rename(staging, destination)),
        Effect.tapError(() => fs.remove(staging, { force: true }).pipe(Effect.ignore)),
      );

    // The guarded reader does not block on a FIFO and does not follow a symlink.
    const previous = Option.fromNullOr(readThemeFileGuarded(destination, MAX_THEME_FILE_BYTES));
    // A file it cannot read back, such as one over the size limit, could not be restored.
    if (Option.isNone(previous) && pathIsTaken(destination)) {
      return yield* new EnvironmentThemeRefusedError({
        themeId,
        problem: "would replace a file that could not be backed up. Use another theme id.",
      });
    }
    const servedBefore = (yield* refresh).themes.map((theme) => theme.id);
    // Puts back what was there, so a failed apply does not take a working theme away.
    const revert = Option.match(previous, {
      onNone: () => fs.remove(destination, { force: true }),
      onSome: replace,
    }).pipe(Effect.ignore, whileLocked, Effect.andThen(refresh), Effect.asVoid);

    yield* replace(contents).pipe(
      Effect.mapError(
        (cause) => new EnvironmentThemeRefusedError({ themeId, problem: NOT_PUBLISHED, cause }),
      ),
    );
    // The reader stops at its count and size limits, so this file can go unserved, or it can
    // push another theme out. Both count as a failed publish.
    const served = new Set((yield* refresh).themes.map((theme) => theme.id));
    if (served.has(themeId) && servedBefore.every((id) => served.has(id))) return revert;
    yield* revert;
    return yield* new EnvironmentThemeRefusedError({ themeId, problem: NOT_PUBLISHED });
  });

  const apply: EnvironmentThemeService["Service"]["apply"] = Effect.fn(
    "EnvironmentThemeService.apply",
  )(function* (input) {
    const { themeId, appearance, sidebarRowLayout } = input;
    const theme = "theme" in input ? input.theme : undefined;
    if (themeId !== undefined && !isEnvironmentThemeId(themeId)) {
      return yield* new EnvironmentThemeRefusedError({ themeId, problem: INVALID_ID });
    }
    // Timestamps make clients apply a set again when its value did not change. Theme and
    // appearance have one each, so setting one does not undo a later local choice of the other.
    const select = Effect.gen(function* () {
      const setAt = DateTime.formatIso(yield* DateTime.now);
      yield* settings
        .updateSettings({
          ...(themeId === undefined ? {} : { defaultTheme: themeId, defaultThemeSetAt: setAt }),
          ...(appearance === undefined
            ? {}
            : { defaultAppearance: appearance, defaultAppearanceSetAt: setAt }),
          ...(sidebarRowLayout === undefined
            ? {}
            : {
                defaultSidebarRowLayout: sidebarRowLayout,
                defaultSidebarRowLayoutSetAt: setAt,
              }),
        })
        .pipe(Effect.mapError((cause) => new EnvironmentThemeNotSelectedError({ themeId, cause })));
    });
    // One at a time, so a selection never sees a file that a failed publish then takes back.
    // If the theme cannot be selected, the file it replaced comes back.
    yield* publishSemaphore.withPermits(1)(
      Effect.gen(function* () {
        if (themeId === undefined) return yield* select;
        if (theme === undefined) {
          const known = [BUILT_IN_THEME_ID, ...(yield* refresh).themes.map(({ id }) => id)];
          if (!known.includes(themeId)) {
            return yield* new EnvironmentThemeRefusedError({
              themeId,
              problem: "is not a built-in or published theme.",
              known,
            });
          }
          return yield* select;
        }
        const revert = yield* publish(themeId, theme);
        yield* select.pipe(Effect.tapError(() => revert));
      }).pipe(Effect.scoped),
    );
  });

  const read: EnvironmentThemeService["Service"]["read"] = Effect.fn(
    "EnvironmentThemeService.read",
  )(function* (themeId) {
    const { themes } = yield* refresh;
    const { defaultTheme, defaultSidebarRowLayout } = yield* settings.getSettings;
    const themesDir = environmentThemesDir;
    const current = { current: defaultTheme, sidebarRowLayout: defaultSidebarRowLayout };
    if (themeId === undefined) return { ...current, themesDir, themes };
    const theme = themes.find((candidate) => candidate.id === themeId);
    if (theme === undefined) {
      return yield* new EnvironmentThemeRefusedError({
        themeId,
        problem: "is not a published theme.",
        known: themes.map(({ id }) => id),
      });
    }
    return { ...current, themesDir, themes, theme };
  });

  // Called only inside traced applySyncedTheme / removeSyncedTheme.
  const syncThemeBackgroundLocked = Effect.fnUntraced(function* (
    themeId: string,
    background: SyncedThemeBackground | null,
  ) {
    let changed = false;
    const removeOthers = (keepExtension?: ThemeBackgroundExtension) =>
      Effect.forEach(
        THEME_BACKGROUND_EXTENSIONS.filter((ext) => ext !== keepExtension),
        (ext) => {
          const target = NodePath.join(environmentThemesDir, `${themeId}.${ext}`);
          if (!pathIsTaken(target)) return Effect.void;
          changed = true;
          return fs.remove(target, { force: true }).pipe(Effect.ignore);
        },
        { discard: true },
      );

    if (background === null) {
      yield* removeOthers();
      return changed;
    }
    const existingBg = readThemeBackgroundForSync(environmentThemesDir, themeId);
    const matchesExisting =
      existingBg !== null &&
      "background" in existingBg &&
      existingBg.background.extension === background.extension &&
      existingBg.background.sha256 === background.sha256;
    if (!matchesExisting) {
      const destination = NodePath.join(environmentThemesDir, `${themeId}.${background.extension}`);
      const staging = `${destination}.staging-${process.pid}`;
      yield* fs.remove(staging, { force: true }).pipe(
        Effect.andThen(fs.writeFile(staging, background.bytes, { flag: "wx" })),
        Effect.andThen(fs.rename(staging, destination)),
        Effect.tapError(() => fs.remove(staging, { force: true }).pipe(Effect.ignore)),
        Effect.mapError(
          (cause) => new EnvironmentThemeRefusedError({ themeId, problem: NOT_PUBLISHED, cause }),
        ),
      );
      changed = true;
    }
    yield* removeOthers(background.extension);
    return changed;
  });

  const exportSyncableThemes: EnvironmentThemeService["Service"]["exportSyncableThemes"] =
    Effect.fn("EnvironmentThemeService.exportSyncableThemes")(function* () {
      const { themes } = yield* refresh;
      const entries = yield* fs
        .readDirectory(environmentThemesDir)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      const entryNames = new Set(entries);
      return themes.map((theme): ExportedSyncableTheme => {
        const { id, background: _background, css, ...palette } = theme;
        const bg = readThemeBackgroundForSync(environmentThemesDir, id, entryNames);
        return {
          themeId: id,
          theme: palette,
          ...(bg !== null && "background" in bg ? { background: bg.background } : {}),
          ...(bg !== null && "tooLarge" in bg ? { backgroundTooLarge: bg.tooLarge } : {}),
          ...(css !== undefined ? { css } : {}),
        };
      });
    });

  const applySyncedTheme: EnvironmentThemeService["Service"]["applySyncedTheme"] = Effect.fn(
    "EnvironmentThemeService.applySyncedTheme",
  )(function* (input) {
    if (!isEnvironmentThemeId(input.themeId) || UNPUBLISHABLE_THEME_IDS.has(input.themeId)) {
      return yield* new EnvironmentThemeRefusedError({
        themeId: input.themeId,
        problem: INVALID_ID,
      });
    }
    const palette = stripThemeFileCss(input.theme);
    if (!environmentThemeFileHasColors(palette)) {
      return yield* new EnvironmentThemeRefusedError({
        themeId: input.themeId,
        problem: "has no colors. Give canvas and accent, or at least one color role.",
      });
    }
    if (input.background !== undefined && input.background !== null) {
      if (!THEME_BACKGROUND_EXTENSIONS.includes(input.background.extension)) {
        return yield* new EnvironmentThemeRefusedError({
          themeId: input.themeId,
          problem: "has an unsupported background image extension.",
        });
      }
      if (input.background.bytes.byteLength > MAX_THEME_BACKGROUND_BYTES) {
        return {
          status: "too_large",
          bytes: input.background.bytes.byteLength,
          cap: MAX_THEME_BACKGROUND_BYTES,
        } as const;
      }
      if (sha256Hex(input.background.bytes) !== input.background.sha256) {
        return yield* new EnvironmentThemeRefusedError({
          themeId: input.themeId,
          problem: "has a background image whose digest does not match.",
        });
      }
    }

    return yield* publishSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const destination = `${environmentThemesDir}/${input.themeId}${THEME_FILE_SUFFIX}`;
        const existedBefore = pathIsTaken(destination);
        let existingCss: string | undefined;
        const existingRaw = readThemeFileGuarded(destination, MAX_THEME_FILE_BYTES);
        if (existingRaw !== null && existingRaw.trim().length > 0) {
          const decoded = decodeEnvironmentThemeFileJsonExit(existingRaw);
          if (
            decoded._tag === "Success" &&
            decoded.value.css !== undefined &&
            !themeCssLoadsRemoteFiles(decoded.value.css)
          ) {
            existingCss = decoded.value.css;
          }
        }
        const mergedFile: EnvironmentThemeFile = {
          ...palette,
          ...(existingCss !== undefined ? { css: existingCss } : {}),
        };
        const expectedContents = yield* encodeEnvironmentThemeFileJson(mergedFile).pipe(
          Effect.mapError(
            (cause) =>
              new EnvironmentThemeRefusedError({
                themeId: input.themeId,
                problem: NOT_PUBLISHED,
                cause,
              }),
          ),
        );
        const revert =
          existingRaw === expectedContents
            ? Effect.void
            : yield* publish(input.themeId, mergedFile);
        if (input.background !== undefined) {
          const bgChanged = yield* syncThemeBackgroundLocked(input.themeId, input.background).pipe(
            Effect.tapError(() => revert),
          );
          if (bgChanged) yield* refresh;
        }
        // Only mark themes created by sync as sync-owned so removeSyncedTheme never deletes local themes.
        if (!existedBefore) {
          const currentOwned = yield* Ref.get(syncOwnedThemesRef);
          if (!currentOwned.has(input.themeId)) {
            const nextOwned = new Set(currentOwned);
            nextOwned.add(input.themeId);
            yield* Ref.set(syncOwnedThemesRef, nextOwned);
            yield* persistSyncOwnedThemesLocked(nextOwned);
          }
        }
        return { status: "applied" } as const;
      }).pipe(Effect.scoped),
    );
  });

  const applyApprovedSyncedThemeCss: EnvironmentThemeService["Service"]["applyApprovedSyncedThemeCss"] =
    Effect.fn("EnvironmentThemeService.applyApprovedSyncedThemeCss")(function* (input) {
      if (!isEnvironmentThemeId(input.themeId) || UNPUBLISHABLE_THEME_IDS.has(input.themeId)) {
        return yield* new EnvironmentThemeRefusedError({
          themeId: input.themeId,
          problem: INVALID_ID,
        });
      }
      if (input.css !== null) {
        if (input.css.length > THEME_CSS_MAX_LENGTH) {
          return yield* new EnvironmentThemeRefusedError({
            themeId: input.themeId,
            problem: `has CSS longer than ${THEME_CSS_MAX_LENGTH} characters.`,
          });
        }
        if (themeCssLoadsRemoteFiles(input.css)) {
          return yield* new EnvironmentThemeRefusedError({
            themeId: input.themeId,
            problem:
              "has CSS that loads files. Remove @import, image-set(), and url() that is not data: or #id.",
          });
        }
      }
      yield* publishSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const destination = `${environmentThemesDir}/${input.themeId}${THEME_FILE_SUFFIX}`;
          const existingRaw = readThemeFileGuarded(destination, MAX_THEME_FILE_BYTES);
          if (existingRaw === null || existingRaw.trim().length === 0) {
            return yield* new EnvironmentThemeRefusedError({
              themeId: input.themeId,
              problem: "is not a published theme.",
            });
          }
          const decoded = decodeEnvironmentThemeFileJsonExit(existingRaw);
          if (decoded._tag === "Failure") {
            return yield* new EnvironmentThemeRefusedError({
              themeId: input.themeId,
              problem: "is not a published theme.",
            });
          }
          const palette = stripThemeFileCss(decoded.value);
          const nextFile: EnvironmentThemeFile = {
            ...palette,
            ...(input.css !== null ? { css: input.css } : {}),
          };
          yield* Effect.asVoid(publish(input.themeId, nextFile));
        }).pipe(Effect.scoped),
      );
    });

  const removeSyncedTheme: EnvironmentThemeService["Service"]["removeSyncedTheme"] = Effect.fn(
    "EnvironmentThemeService.removeSyncedTheme",
  )(function* (themeId) {
    if (!isEnvironmentThemeId(themeId) || UNPUBLISHABLE_THEME_IDS.has(themeId)) {
      return yield* new EnvironmentThemeRefusedError({ themeId, problem: INVALID_ID });
    }
    yield* publishSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const currentOwned = yield* Ref.get(syncOwnedThemesRef);
        // Never delete a local theme that was not installed by sync.
        if (!currentOwned.has(themeId)) return;
        yield* acquireThemePublishLock(environmentThemesDir, themeId).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
        );
        yield* fs
          .remove(`${environmentThemesDir}/${themeId}${THEME_FILE_SUFFIX}`, { force: true })
          .pipe(Effect.ignore);
        yield* syncThemeBackgroundLocked(themeId, null);
        const nextOwned = new Set(currentOwned);
        nextOwned.delete(themeId);
        yield* Ref.set(syncOwnedThemesRef, nextOwned);
        yield* persistSyncOwnedThemesLocked(nextOwned);
        yield* refresh;
      }).pipe(Effect.scoped),
    );
  });

  const exportAtomicThemeDefaults: EnvironmentThemeService["Service"]["exportAtomicThemeDefaults"] =
    Effect.fn("EnvironmentThemeService.exportAtomicThemeDefaults")(function* () {
      const currentSettings = yield* settings.getSettings;
      return extractAtomicThemeDefaults(currentSettings);
    });

  const applyAtomicThemeDefault: EnvironmentThemeService["Service"]["applyAtomicThemeDefault"] =
    Effect.fn("EnvironmentThemeService.applyAtomicThemeDefault")(function* (input) {
      if (input.kind === "theme") {
        const { defaultTheme, defaultThemeSetAt } = input.value;
        if (
          defaultTheme !== "" &&
          defaultTheme !== BUILT_IN_THEME_ID &&
          !isEnvironmentThemeId(defaultTheme)
        ) {
          return yield* new EnvironmentThemeRefusedError({
            themeId: defaultTheme,
            problem: INVALID_ID,
          });
        }
        if (defaultThemeSetAt.length > 64) {
          return yield* new EnvironmentThemeRefusedError({
            themeId: defaultTheme,
            problem: "has an invalid selection timestamp.",
          });
        }
      } else if (input.kind === "appearance") {
        if (input.value.defaultAppearanceSetAt.length > 64) {
          return yield* new EnvironmentThemeRefusedError({
            themeId: "",
            problem: "has an invalid appearance selection timestamp.",
          });
        }
      } else {
        if (input.value.defaultSidebarRowLayoutSetAt.length > 64) {
          return yield* new EnvironmentThemeRefusedError({
            themeId: "",
            problem: "has an invalid sidebar row layout selection timestamp.",
          });
        }
        const layout = input.value.defaultSidebarRowLayout;
        if (Object.keys(layout).length > 0) {
          const problem = sidebarRowLayoutProblem(layout);
          if (problem !== null) {
            return yield* new EnvironmentThemeRefusedError({
              themeId: "",
              problem,
            });
          }
        }
      }
      yield* publishSemaphore.withPermits(1)(
        settings.updateSettings(atomicThemeDefaultToSettingsPatch(input), { origin: "sync" }).pipe(
          Effect.mapError(
            (cause) =>
              new EnvironmentThemeNotSelectedError({
                ...(input.kind === "theme" ? { themeId: input.value.defaultTheme } : {}),
                cause,
              }),
          ),
          Effect.asVoid,
        ),
      );
    });

  const upsertTheme: EnvironmentThemeService["Service"]["upsertTheme"] = Effect.fn(
    "EnvironmentThemeService.upsertTheme",
  )(function* (input) {
    if (!isEnvironmentThemeId(input.themeId) || UNPUBLISHABLE_THEME_IDS.has(input.themeId)) {
      return yield* new EnvironmentThemeRefusedError({
        themeId: input.themeId,
        problem: INVALID_ID,
      });
    }
    const canManageCss = input.canManageCss ?? true;
    if (input.theme.css !== undefined && !canManageCss) {
      return yield* new EnvironmentThemeCssPermissionError({ themeId: input.themeId });
    }
    return yield* publishSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const destination = `${environmentThemesDir}/${input.themeId}${THEME_FILE_SUFFIX}`;
        let effectiveTheme: EnvironmentThemeFile = input.theme;
        if (!canManageCss && input.theme.css === undefined) {
          // Preserve existing Class B CSS on disk so settings:write-only callers cannot strip/tombstone it.
          const existingRaw = readThemeFileGuarded(destination, MAX_THEME_FILE_BYTES);
          if (existingRaw !== null && existingRaw.trim().length > 0) {
            const decoded = decodeEnvironmentThemeFileJsonExit(existingRaw);
            if (decoded._tag === "Success" && decoded.value.css !== undefined) {
              effectiveTheme = { ...input.theme, css: decoded.value.css };
            }
          }
        }
        const revert = yield* publish(input.themeId, effectiveTheme);
        if (input.select === true) {
          const setAt = DateTime.formatIso(yield* DateTime.now);
          yield* settings
            .updateSettings({
              defaultTheme: input.themeId,
              defaultThemeSetAt: setAt,
            })
            .pipe(
              Effect.mapError(
                (cause) => new EnvironmentThemeNotSelectedError({ themeId: input.themeId, cause }),
              ),
              Effect.tapError(() => revert),
            );
        }
        return (yield* refresh).themes;
      }).pipe(Effect.scoped),
    );
  });

  const deleteTheme: EnvironmentThemeService["Service"]["deleteTheme"] = Effect.fn(
    "EnvironmentThemeService.deleteTheme",
  )(function* (themeId, options) {
    if (!isEnvironmentThemeId(themeId) || UNPUBLISHABLE_THEME_IDS.has(themeId)) {
      return yield* new EnvironmentThemeRefusedError({ themeId, problem: INVALID_ID });
    }
    const canManageCss = options?.canManageCss ?? true;
    return yield* publishSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const destination = `${environmentThemesDir}/${themeId}${THEME_FILE_SUFFIX}`;
        yield* acquireThemePublishLock(environmentThemesDir, themeId).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
        );
        const existed = pathIsTaken(destination);
        if (existed && !canManageCss) {
          const existingRaw = readThemeFileGuarded(destination, MAX_THEME_FILE_BYTES);
          if (existingRaw !== null && existingRaw.trim().length > 0) {
            const decoded = decodeEnvironmentThemeFileJsonExit(existingRaw);
            if (decoded._tag === "Success" && decoded.value.css !== undefined) {
              return yield* new EnvironmentThemeCssPermissionError({ themeId });
            }
          }
        }
        if (existed) {
          yield* fs.remove(destination, { force: true }).pipe(
            Effect.mapError(
              (cause) =>
                new EnvironmentThemeRefusedError({
                  themeId,
                  problem: "could not be removed.",
                  cause,
                }),
            ),
          );
        }
        const bgRemoved = yield* syncThemeBackgroundLocked(themeId, null);
        const currentOwned = yield* Ref.get(syncOwnedThemesRef);
        if (currentOwned.has(themeId)) {
          const nextOwned = new Set(currentOwned);
          nextOwned.delete(themeId);
          yield* Ref.set(syncOwnedThemesRef, nextOwned);
          yield* persistSyncOwnedThemesLocked(nextOwned);
        }
        // Clear dangling server defaultTheme if the deleted theme was selected.
        const currentSettings = yield* settings.getSettings.pipe(Effect.option);
        if (currentSettings._tag === "Some" && currentSettings.value.defaultTheme === themeId) {
          const setAt = DateTime.formatIso(yield* DateTime.now);
          yield* settings
            .updateSettings({ defaultTheme: "", defaultThemeSetAt: setAt })
            .pipe(Effect.ignore);
        }
        const { themes } = yield* refresh;
        return { removed: existed || bgRemoved, themes };
      }).pipe(Effect.scoped),
    );
  });

  return {
    current: Effect.map(refresh, (state) => state.themes),
    read,
    apply,
    upsertTheme,
    deleteTheme,
    exportSyncableThemes,
    applySyncedTheme,
    applyApprovedSyncedThemeCss,
    removeSyncedTheme,
    exportAtomicThemeDefaults,
    applyAtomicThemeDefault,
    get streamChanges() {
      return Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const snapshot = yield* refresh;
          return Stream.concat(
            Stream.make(snapshot.themes),
            Stream.fromSubscription(subscription).pipe(
              Stream.filter((update) => update.seq > snapshot.seq),
              Stream.map((update) => update.themes),
            ),
          );
        }),
      );
    },
  } satisfies EnvironmentThemeService["Service"];
});

export const layer = Layer.effect(EnvironmentThemeService, make);
