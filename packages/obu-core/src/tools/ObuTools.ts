import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Alerts from "../browser/alerts.ts";
import * as Artifacts from "../core/Artifacts.ts";
import type { ObuWorkerError } from "../rpc/errors.ts";
import type {
  ObuEvaluatePayload,
  ObuEvaluateResult,
  ObuSeePayload,
  ObuSeeResult,
  ObuStatePayload,
  ObuStateResult,
  ObuVisionPayload,
  ObuVisionResult,
} from "../rpc/schemas.ts";
import * as Session from "../session/Session.ts";
import { runEvaluate } from "./evaluate.ts";
import { runSee } from "./see.ts";
import { runState } from "./state.ts";
import { runVision } from "./vision.ts";

export class ObuTools extends Context.Service<
  ObuTools,
  {
    readonly see: (
      payload: typeof ObuSeePayload.Type,
    ) => Effect.Effect<ObuSeeResult, ObuWorkerError>;
    readonly vision: (
      payload: typeof ObuVisionPayload.Type,
    ) => Effect.Effect<typeof ObuVisionResult.Type, ObuWorkerError>;
    readonly state: (
      payload: typeof ObuStatePayload.Type,
    ) => Effect.Effect<ObuStateResult, ObuWorkerError>;
    readonly evaluate: (
      payload: typeof ObuEvaluatePayload.Type,
    ) => Effect.Effect<ObuEvaluateResult, ObuWorkerError>;
  }
>()("@onicode/obu-core/tools/ObuTools") {}

const make = Effect.gen(function* () {
  const session = yield* Session.Session;
  const artifacts = yield* Artifacts.Artifacts;
  const alerts = yield* Alerts.Alerts;

  return ObuTools.of({
    see: Effect.fn("ObuTools.see")((payload) => runSee({ session, artifacts, alerts }, payload)),
    vision: Effect.fn("ObuTools.vision")((payload) => runVision({ session, alerts }, payload)),
    state: Effect.fn("ObuTools.state")((payload) =>
      runState({ session, artifacts, alerts }, payload),
    ),
    evaluate: Effect.fn("ObuTools.evaluate")((payload) => runEvaluate(session, alerts, payload)),
  });
});

export const layer = Layer.effect(ObuTools, make);
