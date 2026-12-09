import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const RESET_USERDATA_FILES = [
  "client-settings.json",
  "connection-catalog.json",
  "saved-environments.json",
  "profile.sqlite",
  "profile.sqlite-wal",
  "profile.sqlite-shm",
] as const;

const CONNECTION_CATALOG_PREFIX = "connection-catalog.json.";
const PROFILE_SECRET_PREFIX = "profile-";

/**
 * Clears per-scenario desktop shell state persisted in `userdata` once the window is unloaded,
 * removes stray fake CLI shims added under `bin` while preserving pre-installed shims,
 * and restores the initial server `settings.json` if an earlier scenario exited before cleanup.
 */
export const createUserdataResetter = (homeDir: string) => {
  let baselineSettings: string | undefined;
  let baselineBinEntries: ReadonlySet<string> | undefined;

  return Effect.fn("scenarios.resetUserdata")(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const userdataDir = path.join(homeDir, "userdata");
    const binDir = path.join(homeDir, "bin");

    for (const file of RESET_USERDATA_FILES) {
      yield* fs.remove(path.join(userdataDir, file), { force: true });
    }

    const entries = yield* fs.readDirectory(userdataDir).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed<ReadonlyArray<string>>([]),
      ),
    );
    for (const entry of entries) {
      if (entry.startsWith(CONNECTION_CATALOG_PREFIX)) {
        yield* fs.remove(path.join(userdataDir, entry), { force: true });
      }
    }

    const secretsDir = path.join(userdataDir, "secrets");
    yield* fs.remove(path.join(secretsDir, "bitwarden"), { recursive: true, force: true });
    const secretEntries = yield* fs.readDirectory(secretsDir).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed<ReadonlyArray<string>>([]),
      ),
    );
    for (const entry of secretEntries) {
      if (entry.startsWith(PROFILE_SECRET_PREFIX)) {
        yield* fs.remove(path.join(secretsDir, entry), { recursive: true, force: true });
      }
    }

    const binEntries = yield* fs.readDirectory(binDir).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed<ReadonlyArray<string>>([]),
      ),
    );
    if (baselineBinEntries === undefined) {
      baselineBinEntries = new Set(binEntries);
    } else {
      for (const entry of binEntries) {
        if (!baselineBinEntries.has(entry)) {
          yield* fs.remove(path.join(binDir, entry), { recursive: true, force: true });
        }
      }
    }

    const settingsPath = path.join(userdataDir, "settings.json");
    const currentSettings = yield* fs.readFileString(settingsPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed<string | null>(null),
      ),
    );
    if (baselineSettings === undefined) {
      if (currentSettings !== null) {
        baselineSettings = currentSettings;
      }
      return;
    }
    if (currentSettings !== baselineSettings) {
      yield* fs.writeFileString(settingsPath, baselineSettings);
    }
  });
};
