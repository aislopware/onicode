import type { LiveActivityLayout } from "expo-widgets";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@expo/ui/swift-ui", () => ({
  HStack: "HStack",
  Image: "Image",
  Link: "Link",
  Spacer: "Spacer",
  Text: "Text",
  VStack: "VStack",
}));

vi.mock("@expo/ui/swift-ui/modifiers", () => {
  const modifier = (value: unknown) => value;
  return {
    accessibilityElement: modifier,
    accessibilityLabel: modifier,
    buttonStyle: modifier,
    font: modifier,
    foregroundStyle: modifier,
    frame: modifier,
    layoutPriority: modifier,
    lineLimit: modifier,
    minimumScaleFactor: modifier,
    monospacedDigit: modifier,
    padding: modifier,
    resizable: modifier,
    widgetURL: modifier,
  };
});

// Hand back the layout function so the test can render it with a chosen environment.
vi.mock("expo-widgets", () => ({
  createLiveActivity: (_name: string, layout: unknown) => layout,
}));

import AgentActivity, {
  type AgentActivityProps,
  type AgentActivityRowProps,
} from "./AgentActivity";

const render = AgentActivity as unknown as (
  props: AgentActivityProps,
  environment: unknown,
) => LiveActivityLayout;

function row(overrides: Partial<AgentActivityRowProps>): AgentActivityRowProps {
  return {
    environmentId: "env-1",
    threadId: "thread-1",
    projectTitle: "Project",
    threadTitle: "Thread",
    modelTitle: "Model",
    phase: "running",
    status: "Working",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deepLink: "/threads/env-1/thread-1",
    ...overrides,
  };
}

describe("AgentActivity", () => {
  it("drops the expired agent count from the Dynamic Island once the activity is stale", () => {
    const layout = render(
      {
        environmentId: "env-1",
        title: "Agents",
        subtitle: "",
        activeCount: 2,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activities: [row({}), row({ threadId: "thread-2", phase: "starting" })],
      },
      {
        colorScheme: "dark",
        isLuminanceReduced: false,
        isLiquidGlassAvailable: false,
        isStale: true,
        widgetRenderingMode: "fullColor",
      },
    );
    expect(JSON.stringify(layout.expandedLeading)).not.toContain('"children":"2"');
    expect(JSON.stringify(layout.compactTrailing)).not.toContain('"children":"2"');
    expect(JSON.stringify(layout)).not.toContain("2 out of date");
    expect(JSON.stringify(layout.expandedTrailing)).toContain('"children":"Out of date"');
    expect(JSON.stringify(layout)).not.toContain("working");
  });

  it("never renders a blue working glyph when activities is empty", () => {
    const layout = render(
      {
        environmentId: "env-1",
        title: "Onicode",
        subtitle: "",
        activeCount: 0,
        attentionCount: 0,
        failedCount: 0,
        doneCount: 0,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activities: [],
      },
      {
        colorScheme: "dark",
        isLuminanceReduced: false,
        isLiquidGlassAvailable: false,
        isStale: false,
        widgetRenderingMode: "fullColor",
      },
    );
    expect(JSON.stringify(layout.compactTrailing)).not.toContain("circle.dashed");
    expect(JSON.stringify(layout.compactLeading)).not.toContain("#7dd3fc");
  });

  it("marks lingering completed/failed cards out of date once isStale becomes true", () => {
    const layout = render(
      {
        environmentId: "env-1",
        title: "Agents",
        subtitle: "Agent work completed",
        activeCount: 0,
        attentionCount: 0,
        failedCount: 0,
        doneCount: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activities: [row({ phase: "completed", status: "Done" })],
      },
      {
        colorScheme: "dark",
        isLuminanceReduced: false,
        isLiquidGlassAvailable: false,
        isStale: true,
        widgetRenderingMode: "fullColor",
      },
    );
    expect(JSON.stringify(layout.expandedTrailing)).toContain('"children":"Out of date"');
    expect(JSON.stringify(layout.expandedTrailing)).not.toContain('"children":"Done"');
    expect(JSON.stringify(layout.compactTrailing)).toContain("clock.arrow.circlepath");
  });

  it("tints waiting_for_input with the amber attention color in light and dark schemes", () => {
    for (const [colorScheme, expectedTint] of [
      ["dark", "#fcd34d"],
      ["light", "#d97706"],
    ] as const) {
      const layout = render(
        {
          environmentId: "env-1",
          title: "Agents",
          subtitle: "",
          activeCount: 1,
          attentionCount: 1,
          updatedAt: "2026-01-01T00:00:00.000Z",
          activities: [row({ phase: "waiting_for_input", status: "Input" })],
        },
        {
          colorScheme,
          isLuminanceReduced: false,
          isLiquidGlassAvailable: false,
          isStale: false,
          widgetRenderingMode: "fullColor",
        },
      );
      expect(JSON.stringify(layout.compactTrailing)).toContain(expectedTint);
      expect(JSON.stringify(layout.banner)).toContain(expectedTint);
      expect(JSON.stringify(layout)).not.toContain("#4f46e5");
      expect(JSON.stringify(layout)).not.toContain("#a5b4fc");
    }
  });
});
