import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as Alerts from "../browser/alerts.ts";
import * as BrowserLauncher from "../browser/BrowserLauncher.ts";
import { endpointOwnedByOwnBrowser } from "../browser/processTree.ts";
import * as CdpClient from "../cdp/CdpClient.ts";
import { version as fetchVersion } from "../cdp/discovery.ts";
import * as WsTransport from "../cdp/transports/WsTransport.ts";
import * as LaunchFacts from "../core/LaunchFacts.ts";
import * as ObuPaths from "../core/ObuPaths.ts";
import * as SecureFs from "../core/SecureFs.ts";
import * as WorkerConfig from "../core/WorkerConfig.ts";
import * as ProfileManager from "../profile/ProfileManager.ts";
import { profileInUse } from "./profiles.ts";
import { type RealBrowserMode, selectPersonalTarget } from "./select.ts";
import { importTemplate, realBrowserRootFor, templateIsFresh } from "./template.ts";

export class RealBrowserError extends Schema.TaggedError<RealBrowserError>()("RealBrowserError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

export interface AttachedBrowser {
  readonly mode: RealBrowserMode;
  /** `true` when attached to the user's running browser (never shut down on close); `false` for owned clone. */
  readonly attached: boolean;
  readonly base: string;
  readonly port: number;
  readonly wsUrl: string;
  readonly browserName: string;
  readonly browserClient: CdpClient.CdpClient;
  readonly launched: BrowserLauncher.LaunchedBrowser | undefined;
}

export interface ConnectRealBrowserOptions {
  readonly visible?: boolean | undefined;
  readonly browserId?: string | undefined;
  readonly binaryOverride?: string | undefined;
  readonly profileSelector?: string | undefined;
  readonly remoteAllowOrigins?: string | undefined;
}

export interface AttachEndpointOptions {
  readonly base: string;
  readonly port: number;
  readonly verifyOwnership?: boolean | undefined;
}

export class RealBrowserAttacher extends Context.Service<
  RealBrowserAttacher,
  {
    readonly connect: (
      options?: ConnectRealBrowserOptions,
    ) => Effect.Effect<AttachedBrowser, RealBrowserError, Scope.Scope>;
    readonly tryAttachExisting: (
      options?: ConnectRealBrowserOptions,
    ) => Effect.Effect<AttachedBrowser | undefined, RealBrowserError, Scope.Scope>;
    readonly attachToEndpoint: (
      options: AttachEndpointOptions,
    ) => Effect.Effect<AttachedBrowser, RealBrowserError, Scope.Scope>;
  }
>()("@onicode/obu-core/realbrowser/RealBrowserAttacher") {}

const make = Effect.gen(function* () {
  const config = yield* WorkerConfig.WorkerConfig;
  const paths = yield* ObuPaths.ObuPaths;
  const fs = yield* SecureFs.SecureFs;
  const profiles = yield* ProfileManager.ProfileManager;
  const launcher = yield* BrowserLauncher.BrowserLauncher;
  const launchFacts = yield* LaunchFacts.LaunchFacts;
  const alerts = yield* Alerts.Alerts;

  const attachToEndpoint = Effect.fn("RealBrowserAttacher.attachToEndpoint")(function* (
    options: AttachEndpointOptions,
  ): Effect.fn.Return<AttachedBrowser, RealBrowserError, Scope.Scope> {
    const ver = yield* fetchVersion(options.base).pipe(
      Effect.mapError(
        (error) =>
          new RealBrowserError({
            reason: `no browser debug endpoint answers on ${options.base}: ${error.message}`,
          }),
      ),
    );

    if (options.verifyOwnership !== false && !endpointOwnedByOwnBrowser(options.port)) {
      return yield* new RealBrowserError({
        reason: `the debug endpoint on port ${options.port} is not served by a live browser of this user, refusing it`,
      });
    }

    const wsUrl = ver.webSocketDebuggerUrl;
    if (wsUrl === undefined || wsUrl.length === 0) {
      return yield* new RealBrowserError({
        reason: `browser at ${options.base} returned no webSocketDebuggerUrl`,
      });
    }

    const transport = yield* WsTransport.connect(wsUrl).pipe(
      Effect.mapError((error) => new RealBrowserError({ reason: error.message })),
    );
    const browserClient = yield* CdpClient.make(transport);

    yield* launchFacts.update({
      attachedBrowser: true,
      launchedHeadless: false,
      launchedNoSandbox: false,
      incognito: false,
    });

    return {
      mode: "attach",
      attached: true,
      base: options.base,
      port: options.port,
      wsUrl,
      browserName: ver.browser,
      browserClient,
      launched: undefined,
    } satisfies AttachedBrowser;
  });

  const connect = Effect.fn("RealBrowserAttacher.connect")(function* (
    options?: ConnectRealBrowserOptions,
  ): Effect.fn.Return<AttachedBrowser, RealBrowserError, Scope.Scope> {
    const plan = yield* selectPersonalTarget({
      personalPort: config.personal?.port,
      browserId: options?.browserId,
      binaryOverride: options?.binaryOverride,
      profileSelector: options?.profileSelector,
    }).pipe(Effect.mapError((error) => new RealBrowserError({ reason: error.message })));

    if (plan.mode === "attach") {
      yield* Effect.logInfo(
        `[realbrowser] attaching on ${plan.base} (${plan.source}): browser stays owned by user`,
      );
      return yield* attachToEndpoint({
        base: plan.base,
        port: plan.port,
        verifyOwnership: true,
      });
    }

    if (plan.spec.binary.length === 0) {
      return yield* new RealBrowserError({
        reason: `${plan.spec.name} has a profile on this machine but no launchable binary was found`,
      });
    }

    if (!templateIsFresh(paths.root, plan.spec.id, plan.profile.root, plan.profile.key)) {
      const owner = yield* profileInUse(plan.profile.root);
      if (owner !== undefined) {
        yield* Effect.logInfo(
          `[realbrowser] ${plan.spec.name} (${owner}) is open, cloning profile read-only`,
        );
      }
      const stats = yield* importTemplate(paths.root, plan.spec.id, plan.profile.root, fs).pipe(
        Effect.mapError((error) => new RealBrowserError({ reason: error.message })),
      );
      if (stats.failedCritical.length > 0) {
        const joined = stats.failedCritical.join(", ");
        const msg = `real-browser clone could not copy locked profile file(s): ${joined}. Logins/cookies may be missing; close ${plan.spec.name} and retry, or attach via remote debugging.`;
        yield* Effect.logWarning(`[realbrowser] ${msg}`);
        yield* alerts.setRbNote(`warning: ${msg}`);
      }
    }

    const realRoot = realBrowserRootFor(paths.root, plan.spec.id);
    const sessionProfile = yield* profiles
      .createReal(realRoot)
      .pipe(Effect.mapError((error) => new RealBrowserError({ reason: error.message })));

    const launched = yield* launcher
      .launchReal({
        binary: plan.spec.binary,
        profile: sessionProfile,
        visible: options?.visible ?? false,
        profileDirectory: plan.profileDirectory,
        remoteAllowOrigins: options?.remoteAllowOrigins,
      })
      .pipe(Effect.mapError((error) => new RealBrowserError({ reason: error.message })));

    const wsUrl = launched.wsUrl;
    if (wsUrl === undefined || wsUrl.length === 0) {
      return yield* new RealBrowserError({
        reason: `cloned ${plan.spec.name} on ${launched.base} returned no webSocketDebuggerUrl`,
      });
    }

    const transport = yield* WsTransport.connect(wsUrl).pipe(
      Effect.mapError((error) => new RealBrowserError({ reason: error.message })),
    );
    const browserClient = yield* CdpClient.make(transport);

    return {
      mode: "clone",
      attached: false,
      base: launched.base,
      port: launched.port,
      wsUrl,
      browserName: launched.browserName,
      browserClient,
      launched,
    } satisfies AttachedBrowser;
  });

  const tryAttachExisting = Effect.fn("RealBrowserAttacher.tryAttachExisting")(function* (
    options?: ConnectRealBrowserOptions,
  ): Effect.fn.Return<AttachedBrowser | undefined, RealBrowserError, Scope.Scope> {
    const plan = yield* Effect.result(
      selectPersonalTarget({
        personalPort: config.personal?.port,
        browserId: options?.browserId,
        binaryOverride: options?.binaryOverride,
        profileSelector: options?.profileSelector,
      }),
    );
    if (Result.isFailure(plan) || plan.success.mode !== "attach") {
      return undefined;
    }
    yield* Effect.logInfo(
      `[realbrowser] attaching on ${plan.success.base} (${plan.success.source}): browser stays owned by user`,
    );
    return yield* attachToEndpoint({
      base: plan.success.base,
      port: plan.success.port,
      verifyOwnership: true,
    });
  });

  return RealBrowserAttacher.of({ connect, tryAttachExisting, attachToEndpoint });
});

export const layer = Layer.effect(RealBrowserAttacher, make);
