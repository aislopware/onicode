import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as PendingUploadOwners from "../assets/PendingUploadOwners.ts";
import { layerRuntimePolicy } from "../orchestration-v2/runtimeLayer.ts";
import * as CodeModeEffects from "./CodeModeEffects.ts";
import * as CodeModeExecLauncher from "./CodeModeExecLauncher.ts";
import * as CodeModeInterpreter from "./CodeModeInterpreter.ts";
import * as CodeModeLanes from "./CodeModeLanes.ts";
import * as CodeModeMcpApps from "./CodeModeMcpApps.ts";
import * as CodeModeMedia from "./CodeModeMedia.ts";
import * as CodeModeRegistry from "./CodeModeRegistry.ts";
import * as CodeModeRunner from "./CodeModeRunner.ts";
import * as CodeModeService from "./CodeModeService.ts";
import * as CodeModeSpills from "./CodeModeSpills.ts";
import { CodeModeWarmup } from "./CodeModeWarmup.ts";
import * as OniAttachments from "./OniAttachments.ts";
import * as UpstreamMcpAdapter from "./upstream/UpstreamMcpAdapter.ts";

const layerLeaves = Layer.mergeAll(
  CodeModeSpills.layer,
  CodeModeMedia.layer,
  CodeModeMcpApps.layer,
  CodeModeEffects.layer,
);

/** The `PendingUploadOwners` constant `BUILT_IN_DEPS` provides: staged and direct uploads share owners. */
export const layerOniAttachments = OniAttachments.layer.pipe(
  Layer.provide(PendingUploadOwners.layer),
);

/** Reaches the pool, input cards and sign-in notices through `serviceOption`, below the routes. */
const layerUpstream = UpstreamMcpAdapter.layer.pipe(Layer.provide(layerLeaves));

const layerInterpreter = CodeModeInterpreter.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      CodeModeRegistry.layer.pipe(
        Layer.provide(Layer.mergeAll(layerOniAttachments, layerUpstream, CodeModeLanes.layer)),
      ),
      layerUpstream,
      CodeModeLanes.layer,
    ),
  ),
);

/** Hands the runner's install to provider session start, where code mode's sessions begin. */
const layerWarmup = Layer.effectDiscard(
  Effect.gen(function* () {
    const warmup = yield* Effect.serviceOption(CodeModeWarmup);
    if (Option.isNone(warmup)) return;
    yield* warmup.value.register((yield* CodeModeRunner.CodeModeRunner).warm);
  }),
);

/**
 * What `run_code` runs on, built only beside `McpHttpServer.layer`: the registry's runs need the
 * toolkits' call-time services, which exist only above provider hydration (canon 36).
 */
export const layerMcpSide = Layer.merge(CodeModeService.layer, layerWarmup).pipe(
  Layer.provide(
    // One runner: the launcher moves the deadline of the process the service started.
    CodeModeExecLauncher.layer.pipe(
      Layer.provideMerge(CodeModeRunner.layer),
      Layer.provideMerge(layerInterpreter),
    ),
  ),
  Layer.provide(layerRuntimePolicy),
  Layer.provideMerge(layerLeaves),
);
