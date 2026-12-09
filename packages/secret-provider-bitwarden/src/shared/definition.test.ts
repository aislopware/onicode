import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  BitwardenSecretProviderConfig,
  definition,
  parseBitwardenReference,
} from "./definition.ts";

const VALID_UUID = "a1b2c3d4-e5f6-4789-abcd-0123456789ef";

describe("Bitwarden definition", () => {
  it("accepts canonical UUID references for password, username, notes, and custom fields", () => {
    expect(parseBitwardenReference(`bw://${VALID_UUID}/password`)).toEqual({
      itemId: VALID_UUID,
      selector: { kind: "password" },
    });
    expect(parseBitwardenReference(`bw://${VALID_UUID.toUpperCase()}/username`)).toEqual({
      itemId: VALID_UUID,
      selector: { kind: "username" },
    });
    expect(parseBitwardenReference(`bw://${VALID_UUID}/notes`)).toEqual({
      itemId: VALID_UUID,
      selector: { kind: "notes" },
    });
    expect(parseBitwardenReference(`bw://${VALID_UUID}/field:API Key`)).toEqual({
      itemId: VALID_UUID,
      selector: { kind: "field", name: "API Key" },
    });
    expect(definition.isReference(`bw://${VALID_UUID}/field:nested/name`)).toBe(true);
  });

  it("rejects totp, non-UUID item ids, missing prefix, empty fields, and control chars", () => {
    for (const reference of [
      `bw://${VALID_UUID}/totp`,
      `${VALID_UUID}/password`,
      "bw://my-item-name/password",
      `bw://${VALID_UUID}/field:`,
      `bw://${VALID_UUID}/field:   `,
      `bw://${VALID_UUID}/other`,
      `bw://${VALID_UUID}`,
      "--help",
      `bw://${VALID_UUID}/field:line1\nline2`,
      `bw://${VALID_UUID}/field:${"x".repeat(1024)}`,
    ]) {
      expect(definition.isReference(reference), reference).toBe(false);
    }
  });

  it("validates cloud and self-hosted configs while rejecting flags and embedded credentials", () => {
    const isConfig = Schema.is(BitwardenSecretProviderConfig);
    expect(isConfig({})).toBe(true);
    expect(isConfig({ account: "dev@example.test" })).toBe(true);
    expect(isConfig({ account: "dev@example.test", serverUrl: "https://vault.example.test" })).toBe(
      true,
    );
    expect(isConfig({ serverUrl: "" })).toBe(true);

    expect(isConfig({ account: "--flag" })).toBe(false);
    expect(isConfig({ account: "user name" })).toBe(false);
    expect(isConfig({ serverUrl: "--server" })).toBe(false);
    expect(isConfig({ serverUrl: "ftp://vault.example.test" })).toBe(false);
    expect(isConfig({ serverUrl: "https://user:pass@vault.example.test" })).toBe(false);
  });
});
