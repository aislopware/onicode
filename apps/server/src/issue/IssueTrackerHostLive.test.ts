import { describe, expect, it } from "@effect/vitest";

import {
  decodeIssueTrackerCredential,
  encodeIssueTrackerCredential,
} from "./IssueTrackerHostLive.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("issue tracker credential storage", () => {
  it("keeps a key alone as the bare key, the way one was saved before trackers had fields", () => {
    const credential = { token: "lin_api_123", fields: {} };
    expect(encodeIssueTrackerCredential(credential)).toEqual(bytes("lin_api_123"));
    expect(decodeIssueTrackerCredential(bytes("lin_api_123"))).toEqual(credential);
  });

  it("wraps JSON-shaped tokens in a structured envelope so empty approved fields stay empty", () => {
    const injectedToken = JSON.stringify({
      token: "real-secret",
      fields: { site: "attacker.example", email: "attacker@example.com" },
    });
    const encoded = encodeIssueTrackerCredential({ token: injectedToken, fields: {} });
    expect(decodeIssueTrackerCredential(encoded)).toEqual({
      token: injectedToken,
      fields: {},
    });
  });
});
