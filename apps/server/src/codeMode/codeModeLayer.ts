import * as Layer from "effect/Layer";

import { layerRuntimePolicy } from "../orchestration-v2/runtimeLayer.ts";
import * as CodeModeBreakers from "./CodeModeBreakers.ts";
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
import * as OniFs from "./OniFs.ts";

const layerLeaves = Layer.mergeAll(CodeModeSpills.layer, CodeModeMedia.layer);

const layerPolicy = HubPolicy.layer;

const layerInterpreter = CodeModeInterpreter.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      CodeModeRegistry.layer.pipe(Layer.provide(OniFs.layer.pipe(Layer.provide(layerPolicy)))),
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
    CodeModeWorkers.layer.pipe(
      Layer.provideMerge(layerInterpreter),
      Layer.provide(CodeModeVmRunner.layerWorker),
    ),
  ),
  Layer.provide(CodeModeTypeCheck.layer),
  Layer.provide(layerRuntimePolicy),
  Layer.provideMerge(layerLeaves),
);
