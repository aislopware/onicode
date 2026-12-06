import type { ProjectId } from "@onicode/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

/** Same shape as `AgentInstructionsScope` in workstream C's contracts. */
export type InstructionsScope =
  | { readonly type: "environment" }
  | { readonly type: "project"; readonly projectId: ProjectId };

/**
 * The slice of `InstructionsService` (workstream C) that promoting a memory note uses, with the same
 * `append` signature, so binding it is `Layer.effect(InstructionsWriter, InstructionsService)`.
 * `append` adds one paragraph and changes nothing when that paragraph is already there.
 */
export class InstructionsWriter extends Context.Service<
  InstructionsWriter,
  {
    readonly append: (input: {
      readonly scope: InstructionsScope;
      readonly text: string;
    }) => Effect.Effect<unknown, { readonly message: string }>;
  }
>()("onicode/memory/InstructionsWriter") {}
