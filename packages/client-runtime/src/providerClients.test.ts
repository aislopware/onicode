import { isSecretSetting, profileSyncRuleOf } from "@onicode/contracts";
import { describe, expect, it } from "@effect/vitest";

import { providerClients } from "./providerClients.ts";

describe("providerClients sync classification coverage", () => {
  it("covers all 11 active provider drivers with explicit profileSyncRule annotations", () => {
    expect(providerClients.definitions.length).toBe(11);

    for (const definition of providerClients.definitions) {
      const fields = Object.entries(definition.settingsSchema.fields);
      expect(
        fields.length,
        `${definition.driverKind} must declare settings fields`,
      ).toBeGreaterThan(0);

      for (const [fieldName, fieldSchema] of fields) {
        const rule = profileSyncRuleOf(fieldSchema);
        expect(
          rule,
          `${definition.driverKind}.${fieldName} is missing profileSyncRule annotation`,
        ).toMatch(/^(shared|approval|local)$/);

        if (isSecretSetting(fieldSchema)) {
          expect(
            rule,
            `secret field ${definition.driverKind}.${fieldName} must never be "shared"`,
          ).not.toBe("shared");
        }

        if (
          fieldName === "enabled" ||
          fieldName === "binaryPath" ||
          fieldName === "launchArgs" ||
          fieldName === "commandPath" ||
          fieldName === "commandArgs"
        ) {
          expect(
            rule,
            `host-specific field ${definition.driverKind}.${fieldName} must be "local"`,
          ).toBe("local");
        }
      }
    }
  });
});
