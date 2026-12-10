import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as HostProcess from "./HostProcess.ts";

export type MacOsKeychainStatus = "unlocked" | "locked" | "unavailable";
export type MacOsKeychainBlockedStatus = Exclude<MacOsKeychainStatus, "unlocked">;

const UNLOCKED_TTL = Duration.seconds(5);
const BLOCKED_TTL = Duration.seconds(2);
const PROBE_TIMEOUT = Duration.seconds(2);

/**
 * Checks the default macOS login keychain lock bit without allowing SecurityAgent to open a prompt.
 * `security show-keychain-info` is avoided because it still queues a SecurityAgent unlock dialog.
 */
const DEFAULT_KEYCHAIN_STATUS_SCRIPT = [
  'ObjC.import("Security");',
  "$.SecKeychainSetUserInteractionAllowed(false);",
  "const kc = Ref();",
  "const status = Ref();",
  // JXA manages CoreFoundation refs via ARC; an explicit CFRelease double-frees and segfaults.
  'if ($.SecKeychainCopyDefault(kc) !== 0) { "unavailable"; }',
  'else if ($.SecKeychainGetStatus(kc[0], status) !== 0) { "unavailable"; }',
  'else { (status[0] & 1) !== 0 ? "unlocked" : "locked"; }',
].join(" ");

export function parseMacOsKeychainStatus(stdout: string): MacOsKeychainStatus {
  const trimmed = stdout.trim();
  if (trimmed === "unlocked" || trimmed === "locked") return trimmed;
  return "unavailable";
}

export function macOsKeychainBlockedMessage(
  status: MacOsKeychainBlockedStatus,
  subject: string,
): string {
  return status === "locked"
    ? `macOS login keychain is locked. Unlock it to use ${subject}.`
    : `macOS login keychain is unavailable. Unlock it to use ${subject}.`;
}

export class MacOsKeychainBlockedError extends Schema.TaggedError<MacOsKeychainBlockedError>()(
  "MacOsKeychainBlockedError",
  {
    status: Schema.Literals(["locked", "unavailable"]),
    subject: Schema.String,
  },
) {
  override get message(): string {
    return macOsKeychainBlockedMessage(this.status, this.subject);
  }
}

export const isMacOsKeychainBlockedError = Schema.is(MacOsKeychainBlockedError);

export class MacOsKeychain extends Context.Service<
  MacOsKeychain,
  {
    readonly defaultKeychainStatus: Effect.Effect<MacOsKeychainStatus>;
  }
>()("@onicode/shared/macosKeychain") {}

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform !== "darwin") {
    return MacOsKeychain.of({
      defaultKeychainStatus: Effect.succeed("unlocked"),
    });
  }
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const probe = Effect.fn("MacOsKeychain.probe")(
    function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(
          "/usr/bin/osascript",
          ["-l", "JavaScript", "-e", DEFAULT_KEYCHAIN_STATUS_SCRIPT],
          { stdin: "ignore", stderr: "ignore" },
        ),
      );
      const [stdout, exitCode] = yield* Effect.all(
        [handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
        { concurrency: 2 },
      );
      return Number(exitCode) === 0 ? parseMacOsKeychainStatus(stdout) : ("unavailable" as const);
    },
    Effect.scoped,
    Effect.timeout(PROBE_TIMEOUT),
    Effect.orElseSucceed((): MacOsKeychainStatus => "unavailable"),
  );

  const cache = yield* Cache.makeWith((_key: "default") => probe(), {
    capacity: 1,
    timeToLive: (exit) =>
      Exit.isSuccess(exit) && exit.value === "unlocked" ? UNLOCKED_TTL : BLOCKED_TTL,
  });

  return MacOsKeychain.of({
    defaultKeychainStatus: Cache.get(cache, "default"),
  });
});

export const layer = Layer.effect(MacOsKeychain, make);

export const layerConstant = (status: MacOsKeychainStatus) =>
  Layer.succeed(
    MacOsKeychain,
    MacOsKeychain.of({
      defaultKeychainStatus: Effect.succeed(status),
    }),
  );

/** Captures the optional service once during layer/service construction. */
export const captureDefaultKeychainStatus: Effect.Effect<Effect.Effect<MacOsKeychainStatus>> =
  Effect.serviceOption(MacOsKeychain).pipe(
    Effect.map(
      Option.match({
        onNone: () => Effect.succeed("unlocked" as const),
        onSome: (service) => service.defaultKeychainStatus,
      }),
    ),
  );
