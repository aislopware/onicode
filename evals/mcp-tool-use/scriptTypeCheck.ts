import * as NodeServices from "@effect/platform-node/NodeServices";
import type { OniError } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";

import * as CodeModeDocs from "../../apps/server/src/codeMode/CodeModeDocs.ts";
import { stateTypings } from "../../apps/server/src/codeMode/CodeModeStateTransform.ts";
import * as CodeModeTypeCheck from "../../apps/server/src/codeMode/CodeModeTypeCheck.ts";
import * as ServerConfig from "../../apps/server/src/config.ts";

// Onicode's own check, on a scoped temp state dir that the runtime removes when disposed.
const layer = CodeModeTypeCheck.layer.pipe(
  Layer.provideMerge(CodeModeDocs.layer),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "oni-eval-typecheck-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
);

const makeRuntime = () => ManagedRuntime.make(layer);
let runtime: ReturnType<typeof makeRuntime> | undefined;

/** The OniError Onicode's pre-run type-check fails a script with, or undefined when it passes. */
export const typeCheckScript = (code: string): Promise<OniError | undefined> => {
  const current = runtime ?? makeRuntime();
  if (runtime === undefined) {
    runtime = current;
    process.once("beforeExit", () => void current.dispose());
  }
  return current.runPromise(
    CodeModeTypeCheck.CodeModeTypeCheck.use((check) =>
      check.check({ code, extraDts: stateTypings({ hydratedNames: [], declarationNames: [] }) }),
    ).pipe(
      Effect.flip,
      Effect.map((error): OniError | undefined => error),
      Effect.orElseSucceed(() => undefined),
    ),
  );
};
