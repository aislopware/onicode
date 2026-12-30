import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { ProjectId } from "@onicode/contracts/baseSchemas";
import { TextGenerationError } from "@onicode/contracts/git";
import type { ModelSelection } from "@onicode/contracts/modelSelection";
import type { ProviderInstanceId } from "@onicode/contracts/providerInstance";
import type { ServerProvider } from "@onicode/contracts/server";
import { isProviderAvailable, isProviderTextGenerationCapable } from "@onicode/contracts/server";
import { resolveProjectProviderInstanceEnabled } from "@onicode/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import {
  derivePoolHealthViewFromProvider,
  poolMeterScopeForModel,
} from "@onicode/shared/providerPools";
import { exhaustedUsageWindow } from "@onicode/shared/usageLimits";
import { fallbackTextGenerationModelSelection } from "@onicode/shared/serverSettings";
import * as ServerSettings from "../serverSettings.ts";
import type { ProviderTextGeneration } from "@onicode/provider-core/server/textGeneration";

import { ProviderPoolRouter } from "../provider/ProviderPoolRouter.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@onicode/provider-core/server/driver";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as ThreadTitleLinks from "./ThreadTitleLinks.ts";
import * as TextGenerators from "./TextGenerators.ts";
import * as TextGenerationOperations from "@onicode/provider-core/server/textGenerationOperations";

export type {
  BranchNameGenerationInput,
  BranchNameGenerationResult,
  CommitMessageGenerationInput,
  CommitMessageGenerationResult,
  PrContentGenerationInput,
  PrContentGenerationResult,
  ReviewGuideGenerationInput,
  ReviewGuideGenerationResult,
  ThreadTitleGenerationInput,
  ThreadTitleGenerationResult,
  TranscriptionPostProcessingInput,
  TranscriptionPostProcessingResult,
} from "@onicode/provider-core/server/textGeneration";

export class TextGeneration extends Context.Service<TextGeneration, ProviderTextGeneration>()(
  "onicode/textGeneration/TextGeneration",
) {}

type TextGenerationOp =
  | "generateCommitMessage"
  | "generatePrContent"
  | "generateBranchName"
  | "generateThreadTitle"
  | "generateReviewGuide"
  | "generateTranscriptionPostProcessing";

const resolveInstance = (
  registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
  operation: TextGenerationOp,
  instanceId: ProviderInstanceId,
): Effect.Effect<ProviderInstance["textGeneration"], TextGenerationError> =>
  registry.getInstance(instanceId).pipe(
    Effect.flatMap((instance) =>
      instance
        ? Effect.succeed(instance.textGeneration)
        : Effect.fail(
            new TextGenerationError({
              operation,
              detail: `No provider instance registered for id '${instanceId}'.`,
            }),
          ),
    ),
  );

const CANNOT_GENERATE: Record<TextGenerationOp, string> = {
  generateCommitMessage: "write commit messages",
  generatePrContent: "write pull requests",
  generateBranchName: "name branches",
  generateThreadTitle: "title threads",
  generateReviewGuide: "write review guides",
  generateTranscriptionPostProcessing: "clean up transcripts",
};

const TEXT_MODEL_HINT = "another text generation model in Settings → Threads";
const WRITER_HINT = `Pick another source control writer model in Settings → Source control & issues, or ${TEXT_MODEL_HINT}.`;
const PICK_ANOTHER_MODEL: Record<TextGenerationOp, string> = {
  generateCommitMessage: WRITER_HINT,
  generatePrContent: WRITER_HINT,
  generateBranchName: WRITER_HINT,
  generateThreadTitle: `Pick ${TEXT_MODEL_HINT}.`,
  generateReviewGuide: "Pick another review guide model in Settings → Source control & issues.",
  generateTranscriptionPostProcessing: `Pick another cleanup model in Settings → Voice, or ${TEXT_MODEL_HINT}.`,
};
/** @public */
export const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sourceControl = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const textGenerators = yield* TextGenerators.TextGenerators;
  const poolRouter = Option.getOrUndefined(yield* Effect.serviceOption(ProviderPoolRouter));
  const generate = Effect.fn("TextGeneration.generate")(function* <A>(
    operation: TextGenerationOp,
    selection: ModelSelection,
    projectId: ProjectId | null | undefined,
    invoke: (
      service: ProviderTextGeneration,
      modelSelection: ModelSelection,
    ) => Effect.Effect<A, TextGenerationError>,
  ) {
    const textGenerator = yield* textGenerators.runner(selection.instanceId);
    const rejectedId = selection.instanceId;
    if (textGenerator !== undefined && operation !== "generateReviewGuide") {
      return yield* invoke(
        TextGenerationOperations.fromRunner("TextGenerator", textGenerator),
        selection,
      );
    }
    const instances = yield* registry.listInstances;
    // Instance snapshots carry usage but not the pool's quota and sign-in marks.
    const snapshots = yield* Effect.forEach(instances, (instance) =>
      Effect.gen(function* () {
        const provider = yield* instance.snapshot.getSnapshot;
        if (poolRouter === undefined) return provider;
        return { ...provider, poolHealth: yield* poolRouter.getPoolHealthSummaries(provider) };
      }),
    );
    const investigates = (instanceId: string) =>
      instances.some(
        (instance) => instance.instanceId === instanceId && instance.investigatesCheckout === true,
      );
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail: "Could not read provider settings.",
            cause,
          }),
      ),
    );
    const selected = snapshots.find((provider) => provider.instanceId === selection.instanceId);
    const off =
      selected !== undefined &&
      (!selected.enabled ||
        !resolveProjectProviderInstanceEnabled(settings, projectId ?? null, selected.instanceId));
    // A review guide reaches a text generator or non-investigating agent only through a fallback.
    const cannotInvestigate =
      operation === "generateReviewGuide" &&
      (textGenerator !== undefined ||
        (selected !== undefined && !investigates(selected.instanceId)));
    // A provider still probing, or signed out, can report no text generation until it is ready.
    const cannotGenerateText =
      selected !== undefined &&
      ((selected.status === "ready" && !isProviderTextGenerationCapable(selected)) ||
        selected.models.find((model) => model.slug === selection.model)?.supportsTextGeneration ===
          false);
    // Out of quota, signed out or without this model.
    const blocked = (provider: ServerProvider, model: string) => {
      const health = derivePoolHealthViewFromProvider(
        provider,
        poolMeterScopeForModel(provider.driver, provider, model),
        now,
      );
      return (
        health?.state === "closed" ||
        health?.unavailableModels?.has(model) === true ||
        exhaustedUsageWindow(provider, now, model) !== undefined
      );
    };
    const canRun = (instanceId: ProviderInstanceId, model: string) => {
      const provider = snapshots.find((candidate) => candidate.instanceId === instanceId);
      return (
        provider?.enabled === true &&
        resolveProjectProviderInstanceEnabled(settings, projectId ?? null, instanceId) &&
        provider.installed &&
        provider.auth.status !== "unauthenticated" &&
        provider.status !== "error" &&
        isProviderAvailable(provider) &&
        isProviderTextGenerationCapable(provider) &&
        provider.models.find((candidate) => candidate.slug === model)?.supportsTextGeneration !==
          false &&
        (operation !== "generateReviewGuide" || investigates(instanceId)) &&
        !blocked(provider, model)
      );
    };
    // The account the user chose runs every request it can. Only when it cannot does its pool, then
    // another provider, take over.
    const unusable =
      cannotInvestigate ||
      off ||
      cannotGenerateText ||
      (selected !== undefined &&
        (!isProviderTextGenerationCapable(selected) ||
          (selected.status === "error" &&
            (!selected.installed || selected.auth.status === "unauthenticated")) ||
          blocked(selected, selection.model)));
    if (unusable) {
      const rejected = selection;
      /** The best other account of the selection's pool, by the user's tiers. */
      const poolPick = Effect.fnUntraced(function* (modelSelection: ModelSelection) {
        const pick =
          poolRouter === undefined
            ? null
            : yield* poolRouter
                .selectForUtility({
                  modelSelection,
                  projectId: projectId ?? null,
                })
                .pipe(Effect.orElseSucceed(() => null));
        return pick !== null &&
          pick.modelSelection.instanceId !== rejected.instanceId &&
          canRun(pick.modelSelection.instanceId, pick.modelSelection.model)
          ? pick.modelSelection
          : null;
      });
      const heldBack = new Set(
        poolRouter === undefined
          ? []
          : (yield* poolRouter.listEffectivePools({ projectId: projectId ?? null }))
              .flatMap((pool) => pool.members)
              .filter((member) => member.tier === "reserve" || member.tier === "paused")
              .map((member) => member.instanceId),
      );
      const fallbackWhere = (sameInstance: boolean) =>
        fallbackTextGenerationModelSelection(
          settings.providerInstances,
          (instanceId, _driver, model) =>
            (sameInstance
              ? instanceId === rejected.instanceId && model !== rejected.model
              : instanceId !== rejected.instanceId && !heldBack.has(instanceId)) &&
            canRun(instanceId, model),
          { defaultModelSelection: settings.defaultModelSelection },
        );
      let fallback =
        cannotInvestigate || off || cannotGenerateText ? null : yield* poolPick(selection);
      if (fallback === null) {
        // Another instance first; the rejected instance's other models only when none qualifies.
        const other = fallbackWhere(false);
        fallback = other === null ? fallbackWhere(true) : ((yield* poolPick(other)) ?? other);
      }
      // A provider the user turned off is never run, even when nothing else can take over.
      if (fallback === null && off) {
        return yield* new TextGenerationError({
          operation,
          detail:
            "The selected provider is off and no other provider can take over. Turn one on in Settings.",
        });
      }
      // A failed probe or a full usage window can clear by run time; this refusal cannot.
      if (fallback === null && cannotGenerateText) {
        return yield* new TextGenerationError({
          operation,
          detail: `${selected?.displayName ?? selection.instanceId} cannot ${CANNOT_GENERATE[operation]} with ${selection.model} and no other provider can take over. ${PICK_ANOTHER_MODEL[operation]}`,
        });
      }
      selection = fallback ?? selection;
    }
    if (cannotInvestigate && selection.instanceId === rejectedId) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "Review guides need a coding agent that can read the checkout. None is ready. Pick Codex or Claude as the review guide model in Settings → Source control & issues.",
      });
    }
    const target = selection;
    return yield* installationGate.execute(
      target.instanceId,
      resolveInstance(registry, operation, target.instanceId).pipe(
        Effect.flatMap((service) => invoke(service, target)),
      ),
    );
  });
  return TextGeneration.of({
    generateCommitMessage: Effect.fn("TextGeneration.generateCommitMessage")(function (input) {
      return generate(
        "generateCommitMessage",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateCommitMessage({ ...input, modelSelection }),
      );
    }),
    generatePrContent: Effect.fn("TextGeneration.generatePrContent")(function (input) {
      return generate(
        "generatePrContent",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generatePrContent({ ...input, modelSelection }),
      );
    }),
    generateBranchName: Effect.fn("TextGeneration.generateBranchName")(function* (input) {
      // The provider starts its own limit only once the installation gate lets the call in, so the
      // wait for a provider update needs one too.
      const admitted = yield* Deferred.make<void>();
      const admissionTimeout = Deferred.await(admitted).pipe(
        TextGenerationOperations.timeoutResponse({
          operation: "generateBranchName",
          responseTimeout: input.responseTimeout,
        }),
        Effect.andThen(Effect.never),
      );
      return yield* generate(
        "generateBranchName",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) =>
          Deferred.succeed(admitted, undefined).pipe(
            Effect.andThen(service.generateBranchName({ ...input, modelSelection })),
          ),
      ).pipe(Effect.raceFirst(admissionTimeout));
    }),
    generateReviewGuide: Effect.fn("TextGeneration.generateReviewGuide")(function (input) {
      return generate(
        "generateReviewGuide",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) =>
          service
            .generateReviewGuide({ ...input, modelSelection })
            .pipe(Effect.map((guide) => ({ ...guide, modelSelection }))),
      );
    }),
    generateTranscriptionPostProcessing: Effect.fn(
      "TextGeneration.generateTranscriptionPostProcessing",
    )(function (input) {
      return generate(
        "generateTranscriptionPostProcessing",
        input.modelSelection,
        null,
        (service, modelSelection) =>
          service.generateTranscriptionPostProcessing({ ...input, modelSelection }),
      );
    }),
    generateThreadTitle: Effect.fn("TextGeneration.generateThreadTitle")(function (input) {
      return generate(
        "generateThreadTitle",
        input.modelSelection,
        input.projectId,
        (textGeneration, modelSelection) =>
          Effect.gen(function* () {
            const linkedContext =
              input.linkedContext ??
              (yield* ThreadTitleLinks.resolveThreadTitleLinks(input).pipe(
                Effect.provideService(
                  SourceControlProviderRegistry.SourceControlProviderRegistry,
                  sourceControl,
                ),
              ));
            return yield* textGeneration.generateThreadTitle({
              ...input,
              linkedContext,
              modelSelection,
            });
          }),
      );
    }),
  });
});

export const layer = Layer.effect(TextGeneration, make).pipe(
  Layer.provideMerge(TextGenerators.layer),
);
