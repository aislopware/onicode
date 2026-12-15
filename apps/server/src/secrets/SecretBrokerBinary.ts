import * as HostProcess from "@onicode/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

export class SecretBrokerBinaryUnsupported extends Schema.TaggedError<SecretBrokerBinaryUnsupported>()(
  "SecretBrokerBinaryUnsupported",
  {
    binary: Schema.Literals(["onicode-broker", "oni-secret", "onicode-approver"]),
    platform: Schema.String,
    architecture: Schema.String,
  },
) {
  override get message(): string {
    return `${this.binary} is unsupported on ${this.platform}/${this.architecture}.`;
  }
}

export class SecretBrokerBinaryNotFound extends Schema.TaggedError<SecretBrokerBinaryNotFound>()(
  "SecretBrokerBinaryNotFound",
  {
    binary: Schema.Literals(["onicode-broker", "oni-secret", "onicode-approver"]),
    platform: Schema.String,
    architecture: Schema.String,
    candidates: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `${this.binary} binary was not found for ${this.platform}/${this.architecture}.`;
  }
}

export class SecretBrokerBinaryNotExecutable extends Schema.TaggedError<SecretBrokerBinaryNotExecutable>()(
  "SecretBrokerBinaryNotExecutable",
  {
    binary: Schema.Literals(["onicode-broker", "oni-secret", "onicode-approver"]),
    path: Schema.String,
    mode: Schema.Number,
  },
) {
  override get message(): string {
    return `${this.binary} binary at '${this.path}' is not executable.`;
  }
}

export type SecretBrokerBinaryError =
  | SecretBrokerBinaryUnsupported
  | SecretBrokerBinaryNotFound
  | SecretBrokerBinaryNotExecutable;

export class SecretBrokerBinary extends Context.Service<
  SecretBrokerBinary,
  {
    readonly resolveBroker: Effect.Effect<string, SecretBrokerBinaryError>;
    readonly resolveShim: Effect.Effect<string, SecretBrokerBinaryError>;
    readonly resolveApprover: Effect.Effect<string, SecretBrokerBinaryError>;
  }
>()("onicode/secrets/SecretBrokerBinary") {}

function platformKeyFor(
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
): string | undefined {
  if (
    (platform !== "darwin" && platform !== "linux") ||
    (architecture !== "arm64" && architecture !== "x64")
  ) {
    return undefined;
  }
  return `${platform}-${architecture}`;
}

function rustTargetFor(
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
  linuxLibc?: typeof HostProcess.LinuxLibc.Service,
): string | undefined {
  if (platform === "darwin") {
    return architecture === "arm64"
      ? "aarch64-apple-darwin"
      : architecture === "x64"
        ? "x86_64-apple-darwin"
        : undefined;
  }
  if (platform === "linux") {
    if (linuxLibc !== "gnu") return undefined;
    return architecture === "arm64"
      ? "aarch64-unknown-linux-gnu"
      : architecture === "x64"
        ? "x86_64-unknown-linux-gnu"
        : undefined;
  }
  return undefined;
}

const make = Effect.fn("secrets.secretBrokerBinary.make")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
  const linuxLibc = platform === "linux" ? yield* HostProcess.LinuxLibc : undefined;
  const platformKey = platformKeyFor(platform, architecture);
  const rustTarget = rustTargetFor(platform, architecture, linuxLibc);

  const cargoOutputDirectories =
    rustTarget === undefined
      ? []
      : [
          path.join("target", rustTarget, "release"),
          path.join("target", "release"),
          path.join("target", "debug"),
        ];

  const brokerSourceDirs = [
    path.resolve(import.meta.dirname, "../../../../native/onicode-broker"),
    path.resolve(import.meta.dirname, "../../../native/onicode-broker"),
  ];

  const resolveFirstExecutable = (
    binary: "onicode-broker" | "oni-secret" | "onicode-approver",
    overrideCandidates: ReadonlyArray<string>,
    bundledCandidates: ReadonlyArray<string>,
  ): Effect.Effect<string, SecretBrokerBinaryError> => {
    if (overrideCandidates.length === 0 && bundledCandidates.length === 0) {
      return Effect.fail(
        new SecretBrokerBinaryUnsupported({
          binary,
          platform,
          architecture,
        }),
      );
    }
    const candidates = [...overrideCandidates, ...bundledCandidates];
    return Effect.gen(function* () {
      for (const candidate of candidates) {
        const exists = yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false));
        if (!exists) continue;
        const stat = yield* fileSystem.stat(candidate).pipe(Effect.option);
        if (Option.isSome(stat)) {
          const unusable = stat.value.type === "Directory" || (stat.value.mode & 0o111) === 0;
          if (unusable) {
            return yield* new SecretBrokerBinaryNotExecutable({
              binary,
              path: candidate,
              mode: stat.value.mode,
            });
          }
        }
        return candidate;
      }
      return yield* new SecretBrokerBinaryNotFound({
        binary,
        platform,
        architecture,
        candidates,
      });
    });
  };

  const makeRustBinaryResolver = (
    binary: "onicode-broker" | "oni-secret",
    overrideCandidates: ReadonlyArray<string>,
  ) => {
    const sourceCandidates = brokerSourceDirs.flatMap((crateDirectory) =>
      cargoOutputDirectories.map((directory) => path.join(crateDirectory, directory, binary)),
    );
    const bundledCandidates =
      platformKey === undefined || rustTarget === undefined
        ? []
        : [
            path.resolve(import.meta.dirname, "secret-broker", platformKey, binary),
            path.resolve(import.meta.dirname, "secret-broker", binary),
            path.resolve(import.meta.dirname, "../secret-broker", platformKey, binary),
            path.resolve(import.meta.dirname, "../secret-broker", binary),
            path.resolve(import.meta.dirname, "../../secret-broker", platformKey, binary),
            path.resolve(import.meta.dirname, "../../secret-broker", binary),
            ...sourceCandidates,
          ];
    return resolveFirstExecutable(binary, overrideCandidates, bundledCandidates);
  };

  const brokerOverrides = [
    environment.ONICODE_BROKER_PATH?.trim(),
    config.secretBrokerPath?.trim(),
  ].filter((candidate): candidate is string => Boolean(candidate));

  const shimOverrides = [
    environment.ONICODE_SECRET_SHIM?.trim(),
    config.secretShimPath?.trim(),
  ].filter((candidate): candidate is string => Boolean(candidate));

  const approverOverrides = [
    environment.ONICODE_APPROVER_PATH?.trim(),
    config.secretApproverPath?.trim(),
  ].filter((candidate): candidate is string => Boolean(candidate));

  const approverBundled =
    platform !== "darwin"
      ? []
      : [
          path.resolve(
            import.meta.dirname,
            "approver/Onicode Approver.app/Contents/MacOS/Onicode Approver",
          ),
          path.resolve(
            import.meta.dirname,
            "../approver/Onicode Approver.app/Contents/MacOS/Onicode Approver",
          ),
          path.resolve(
            import.meta.dirname,
            "../../approver/Onicode Approver.app/Contents/MacOS/Onicode Approver",
          ),
          path.resolve(
            import.meta.dirname,
            "../../../../native/onicode-approver/build/Onicode Approver.app/Contents/MacOS/Onicode Approver",
          ),
          path.resolve(
            import.meta.dirname,
            "../../../../native/onicode-approver/.build/release/onicode-approver",
          ),
          path.resolve(
            import.meta.dirname,
            "../../../../native/onicode-approver/.build/debug/onicode-approver",
          ),
        ];

  const resolveBroker = makeRustBinaryResolver("onicode-broker", brokerOverrides);
  const resolveShim = makeRustBinaryResolver("oni-secret", shimOverrides);
  const resolveApprover = resolveFirstExecutable(
    "onicode-approver",
    approverOverrides,
    approverBundled,
  );

  return SecretBrokerBinary.of({
    resolveBroker,
    resolveShim,
    resolveApprover,
  });
});

export const layer = Layer.effect(SecretBrokerBinary, make());
