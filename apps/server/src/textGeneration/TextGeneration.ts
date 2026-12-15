import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { ModelSelection, ProjectId, ProviderInstanceId } from "@onicode/contracts";
import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  resolveProjectProviderInstanceEnabled,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { exhaustedUsageWindow } from "@onicode/shared/usageLimits";
import { fallbackTextGenerationModelSelection } from "@onicode/shared/serverSettings";
import * as ServerSettings from "../serverSettings.ts";
import type { ProviderTextGeneration } from "@onicode/provider-core/server/textGeneration";
import { TextGenerationError } from "@onicode/contracts";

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
  const poolRouterOption = yield* Effect.serviceOption(ProviderPoolRouter);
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
    const snapshots = yield* Effect.forEach(instances, (instance) => instance.snapshot.getSnapshot);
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
    // Pool-first utility routing (v2.2): try same pool & model first (Burn First -> expiring
    // Balanced -> healthy Balanced; never Reserve; doubles as zero-latency Unproven canary) before
    // falling back to another driver.
    let utilityCanary:
      | {
          readonly instanceId: ProviderInstanceId;
          readonly identityKey: string;
          readonly scope: string;
          readonly token: string;
        }
      | undefined;
    if (Option.isSome(poolRouterOption) && !cannotInvestigate && !off && !cannotGenerateText) {
      const utilityPick = yield* poolRouterOption.value
        .selectForUtility({
          modelSelection: selection,
          projectId: projectId ?? null,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (utilityPick !== null) {
        const pickedProvider = snapshots.find(
          (provider) => provider.instanceId === utilityPick.modelSelection.instanceId,
        );
        const pickedCanRun =
          pickedProvider !== undefined &&
          isProviderTextGenerationCapable(pickedProvider) &&
          pickedProvider.models.find((m) => m.slug === utilityPick.modelSelection.model)
            ?.supportsTextGeneration !== false &&
          (operation !== "generateReviewGuide" || investigates(pickedProvider.instanceId));
        if (pickedCanRun) {
          selection = utilityPick.modelSelection;
          if (
            utilityPick.canaryToken !== undefined &&
            utilityPick.canaryScope !== undefined &&
            utilityPick.canaryIdentityKey !== undefined
          ) {
            utilityCanary = {
              instanceId: utilityPick.modelSelection.instanceId,
              identityKey: utilityPick.canaryIdentityKey,
              scope: utilityPick.canaryScope,
              token: utilityPick.canaryToken,
            };
          }
        } else if (
          utilityPick.canaryToken !== undefined &&
          utilityPick.canaryScope !== undefined &&
          utilityPick.canaryIdentityKey !== undefined
        ) {
          // Picked account cannot run this utility operation: immediately release its canary slot!
          yield* poolRouterOption.value
            .releaseCanary({
              identityKey: utilityPick.canaryIdentityKey,
              scope: utilityPick.canaryScope,
              token: utilityPick.canaryToken,
            })
            .pipe(Effect.ignore);
        }
      }
    }
    const selectedAfterPool = snapshots.find(
      (provider) => provider.instanceId === selection.instanceId,
    );
    const offAfterPool =
      selectedAfterPool !== undefined &&
      (!selectedAfterPool.enabled ||
        !resolveProjectProviderInstanceEnabled(
          settings,
          projectId ?? null,
          selectedAfterPool.instanceId,
        ));
    const cannotGenerateAfterPool =
      selectedAfterPool !== undefined &&
      ((selectedAfterPool.status === "ready" &&
        !isProviderTextGenerationCapable(selectedAfterPool)) ||
        selectedAfterPool.models.find((model) => model.slug === selection.model)
          ?.supportsTextGeneration === false);
    const unusableAfterPool =
      cannotInvestigate ||
      offAfterPool ||
      cannotGenerateAfterPool ||
      (selectedAfterPool !== undefined && !isProviderTextGenerationCapable(selectedAfterPool)) ||
      (selectedAfterPool !== undefined &&
        selectedAfterPool.status === "error" &&
        (!selectedAfterPool.installed || selectedAfterPool.auth.status === "unauthenticated"));
    // Unproven canary picks intentionally carry an old 100% snapshot until probed — do NOT
    // override them with the cross-driver fallback!
    const snapshotExhausted =
      utilityCanary === undefined && exhaustedUsageWindow(selectedAfterPool, now, selection.model);
    if (unusableAfterPool || snapshotExhausted) {
      if (utilityCanary !== undefined && Option.isSome(poolRouterOption)) {
        yield* poolRouterOption.value
          .releaseCanary({
            identityKey: utilityCanary.identityKey,
            scope: utilityCanary.scope,
            token: utilityCanary.token,
          })
          .pipe(Effect.ignore);
        utilityCanary = undefined;
      }
      const rejected = selection;
      const fallbackWhere = (sameInstance: boolean) =>
        fallbackTextGenerationModelSelection(
          settings.providerInstances,
          (instanceId, _driver, model) => {
            const provider = snapshots.find((candidate) => candidate.instanceId === instanceId);
            return (
              (sameInstance ? model !== rejected.model : instanceId !== rejected.instanceId) &&
              provider?.enabled === true &&
              resolveProjectProviderInstanceEnabled(settings, projectId ?? null, instanceId) &&
              provider.installed &&
              provider.auth.status !== "unauthenticated" &&
              provider.status !== "error" &&
              isProviderAvailable(provider) &&
              isProviderTextGenerationCapable(provider) &&
              provider.models.find((candidate) => candidate.slug === model)
                ?.supportsTextGeneration !== false &&
              (operation !== "generateReviewGuide" || investigates(instanceId)) &&
              !exhaustedUsageWindow(provider, now, model)
            );
          },
          { defaultModelSelection: settings.defaultModelSelection },
        );
      // Another instance first; the rejected instance's other models only when none qualifies.
      const fallback = fallbackWhere(false) ?? fallbackWhere(true);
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
    const runOnSelection = (targetSelection: ModelSelection) =>
      installationGate.execute(
        targetSelection.instanceId,
        resolveInstance(registry, operation, targetSelection.instanceId).pipe(
          Effect.flatMap((service) => invoke(service, targetSelection)),
        ),
      );
    if (
      utilityCanary === undefined ||
      utilityCanary.instanceId !== selection.instanceId ||
      Option.isNone(poolRouterOption)
    ) {
      return yield* runOnSelection(selection);
    }
    const poolRouter = poolRouterOption.value;
    const activeCanary = utilityCanary;
    const isQuotaOrAuthError = (error: unknown): boolean => {
      const text = String(error instanceof Error ? error.message : error);
      return /\b(?:429|rate[_ ]?limit|quota|usage[_ ]?limit|limit[_ ]?reached|exhausted|401|unauthenticated|unauthorized)\b/iu.test(
        text,
      );
    };
    return yield* runOnSelection(selection).pipe(
      Effect.onInterrupt(() =>
        poolRouter
          .releaseCanary({
            identityKey: activeCanary.identityKey,
            scope: activeCanary.scope,
            token: activeCanary.token,
          })
          .pipe(Effect.ignore),
      ),
      Effect.tap(() =>
        poolRouter
          .recordFirstOutput({
            instanceId: activeCanary.instanceId,
            model: selection.model,
            canaryToken: activeCanary.token,
          })
          .pipe(Effect.ignore),
      ),
      Effect.catch((error) => {
        const settleCanary = isQuotaOrAuthError(error)
          ? poolRouter.failCanary({
              identityKey: activeCanary.identityKey,
              scope: activeCanary.scope,
              token: activeCanary.token,
            })
          : poolRouter.releaseCanary({
              identityKey: activeCanary.identityKey,
              scope: activeCanary.scope,
              token: activeCanary.token,
            });
        return settleCanary.pipe(
          Effect.ignore,
          Effect.andThen(
            poolRouter
              .selectForUtility({
                modelSelection: selection,
                projectId: projectId ?? null,
                allowCanary: false,
              })
              .pipe(Effect.orElseSucceed(() => null)),
          ),
          Effect.flatMap((retryPick) =>
            retryPick !== null && retryPick.modelSelection.instanceId !== selection.instanceId
              ? runOnSelection(retryPick.modelSelection)
              : Effect.fail(error),
          ),
        );
      }),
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
    generateBranchName: Effect.fn("TextGeneration.generateBranchName")(function (input) {
      return generate(
        "generateBranchName",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateBranchName({ ...input, modelSelection }),
      );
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
