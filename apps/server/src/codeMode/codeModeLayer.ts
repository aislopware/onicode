import * as Layer from "effect/Layer";

import * as PendingUploadOwners from "../assets/PendingUploadOwners.ts";
import { layerRuntimePolicy } from "../orchestration-v2/runtimeLayer.ts";
import * as CodeModeBreakers from "./CodeModeBreakers.ts";
import * as CodeModeExecLauncher from "./CodeModeExecLauncher.ts";
import * as CodeModeInterpreter from "./CodeModeInterpreter.ts";
import * as CodeModeLanes from "./CodeModeLanes.ts";
import * as CodeModeMedia from "./CodeModeMedia.ts";
import * as CodeModeRegistry from "./CodeModeRegistry.ts";
import * as CodeModeService from "./CodeModeService.ts";
import * as CodeModeSpills from "./CodeModeSpills.ts";
import * as CodeModeTypeCheck from "./CodeModeTypeCheck.ts";
import * as CodeModeVmRunner from "./CodeModeVmRunner.ts";
import * as CodeModeWorkers from "./CodeModeWorkers.ts";
import * as HubPolicy from "./HubPolicy.ts";
import * as OniAttachments from "./OniAttachments.ts";
import * as OniFs from "./OniFs.ts";
import * as SafeHttpFetch from "./SafeHttpFetch.ts";
import * as UpstreamMcpAdapter from "./upstream/UpstreamMcpAdapter.ts";

const layerLeaves = Layer.mergeAll(CodeModeSpills.layer, CodeModeMedia.layer);

const layerPolicy = HubPolicy.layer;

/** The `PendingUploadOwners` constant `BUILT_IN_DEPS` provides: staged and direct uploads share owners. */
export const layerOniAttachments = OniAttachments.layer.pipe(
  Layer.provide(PendingUploadOwners.layer),
);

/** Reaches the pool, input cards and sign-in notices through `serviceOption`, below the routes. */
const layerUpstream = UpstreamMcpAdapter.layer.pipe(
  Layer.provide(Layer.merge(layerPolicy, layerLeaves)),
);

const layerInterpreter = CodeModeInterpreter.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      CodeModeRegistry.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mergeAll(OniFs.layer, layerOniAttachments, layerUpstream).pipe(
              Layer.provide(layerPolicy),
            ),
            layerPolicy,
            CodeModeLanes.layer,
          ),
        ),
        Layer.provide(SafeHttpFetch.layer),
      ),
      layerPolicy,
      CodeModeLanes.layer,
      CodeModeBreakers.layer,
    ),
  ),
);

/**
 * What `run_code` runs on, built only beside `McpHttpServer.layer`: the registry's runs need the
 * toolkits' call-time services, which exist only above provider hydration (canon 36).
 */
export const layerMcpSide = CodeModeService.layer.pipe(
  Layer.provide(
    // One runner: the launcher moves the deadline of the VM the workers started.
    Layer.mergeAll(CodeModeWorkers.layer, CodeModeExecLauncher.layer).pipe(
      Layer.provideMerge(layerInterpreter),
      Layer.provide(CodeModeVmRunner.layerWorker),
    ),
  ),
  Layer.provide(CodeModeTypeCheck.layer),
  Layer.provide(layerRuntimePolicy),
  Layer.provideMerge(layerLeaves),
);
