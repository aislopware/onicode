import * as Schema from "effect/Schema";

import { TrimmedString } from "./baseSchemas.ts";

/**
 * A credential setting stored in `ServerSecretStore` and redacted for clients.
 * Typing a settings field with it declares the slot to `secretSettingsFields(...)`
 * so the server stores and redacts its value automatically.
 */
export const SettingsSecretValue = TrimmedString.pipe(Schema.annotateKey({ settingsSecret: true }));
export type SettingsSecretValue = typeof SettingsSecretValue.Type;

/** The literal a credential setting holds, or `""` when unset. */
export function settingsSecretLiteral(value: SettingsSecretValue | undefined): string {
  return value ?? "";
}
