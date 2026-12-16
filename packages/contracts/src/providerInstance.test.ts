import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ProviderInstanceEnvironmentVariable } from "./providerInstance.ts";

const decodeEnvironmentVariable = Schema.decodeUnknownSync(ProviderInstanceEnvironmentVariable);

describe("ProviderInstanceEnvironmentVariable", () => {
  it("decodes literal string environment variables with default sensitive=false", () => {
    expect(decodeEnvironmentVariable({ name: "API_KEY", value: "sk-123" })).toEqual({
      name: "API_KEY",
      value: "sk-123",
      sensitive: false,
    });
    expect(
      decodeEnvironmentVariable({
        name: "API_KEY",
        value: "",
        sensitive: true,
        valueRedacted: true,
      }),
    ).toEqual({
      name: "API_KEY",
      value: "",
      sensitive: true,
      valueRedacted: true,
    });
  });
});
