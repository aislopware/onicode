import type { ProjectId } from "@onicode/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class InstructionsWriterError extends Schema.TaggedError<InstructionsWriterError>()(
  "InstructionsWriterError",
  { message: Schema.String },
) {}

/** Whose instructions: this environment's, or one project's. */
export type InstructionsScope = "env" | { readonly projectId: ProjectId };

/**
 * The part of the user-instructions store (workstream C's `InstructionsService`) that promoting a
 * memory note needs: append text a person confirmed to one scope's instructions. Absent until
 * that store is bound, and then memory reports promotion as unavailable.
 */
export class InstructionsWriter extends Context.Service<
  InstructionsWriter,
  {
    readonly append: (
      scope: InstructionsScope,
      text: string,
    ) => Effect.Effect<void, InstructionsWriterError>;
  }
>()("onicode/memory/InstructionsWriter") {}
