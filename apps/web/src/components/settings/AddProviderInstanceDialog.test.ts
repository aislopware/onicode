import { describe, expect, it } from "vite-plus/test";

import { deriveDraftInstanceId, resolveWizardNavigation } from "./AddProviderInstanceDialog.logic";

describe("deriveDraftInstanceId", () => {
  it("falls back when a label has no letter or digit an id can use", () => {
    expect(deriveDraftInstanceId("acpRegistry", "Gemini CLI", "gemini")).toBe(
      "acpRegistry_gemini_cli",
    );
    expect(deriveDraftInstanceId("acpRegistry", "通义灵码", "qwen-code")).toBe(
      "acpRegistry_qwen_code",
    );
    expect(deriveDraftInstanceId("acpRegistry", "智能体", "")).toBe("acpRegistry_custom");
    expect(deriveDraftInstanceId("codex", "工作")).toBe("codex");
  });
});

describe("resolveWizardNavigation", () => {
  const invalidId = { instanceIdError: "Instance ID is required." };

  // regression: #2813 the wizard advanced past an invalid instance id
  it("blocks Next from Identity to Config while the instance id is invalid", () => {
    expect(resolveWizardNavigation(1, 2, 3, invalidId)).toEqual({
      kind: "blocked",
      step: 1,
      error: "Instance ID is required.",
    });
  });

});

