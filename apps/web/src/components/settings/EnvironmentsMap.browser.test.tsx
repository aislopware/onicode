import { EnvironmentId, type PeerLinkSummary } from "@onicode/contracts";
import { PrimaryConnectionTarget } from "@onicode/client-runtime/connection";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { FleetDetails } from "./EnvironmentsMapDetails";
import {
  buildFleetGraph,
  type FleetEnvironmentInput,
  fleetEnvironmentNodeId,
  fleetStacks,
} from "./environmentsMap.logic";

vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));
// One linked machine on the map, so a search can reach a node that is not this browser.
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments: [
      {
        environmentId: EnvironmentId.make("desk"),
        label: "Desk",
        displayUrl: "http://localhost:12345",
        pinned: false,
        entry: {
          target: new PrimaryConnectionTarget({
            environmentId: EnvironmentId.make("desk"),
            label: "Desk",
            httpBaseUrl: "http://localhost:12345",
            wsBaseUrl: "ws://localhost:12345/ws",
          }),
          profile: Option.none(),
          enabled: true,
        },
        connection: { phase: "connected", error: null, traceId: null },
        refusedRouteIds: [],
        serverConfig: null,
      },
    ],
    presentationById: new Map(),
  }),
}));

const linkedAt = DateTime.makeUnsafe("2026-11-19T12:00:00.000Z");
const hubLinks: ReadonlyArray<PeerLinkSummary> = Array.from({ length: 10 }, (_, index) => ({
  environmentId: EnvironmentId.make(`vm-${index + 1}`),
  label: `vm-${index + 1}`,
  urls: [],
  access: "approval-required",
  linkedAt,
  expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
}));
const hub: FleetEnvironmentInput = {
  environmentId: EnvironmentId.make("hub"),
  label: "hub",
  machine: "server",
  phase: "connected",
  enabled: true,
  routes: [],
  activeRouteId: null,
  refusedRouteIds: [],
  offersLinks: true,
  offersLinkThrough: false,
  canWriteAccess: true,
  hasLinkAddress: true,
  outgoing: { state: "loaded", links: hubLinks },
};

describe("EnvironmentsMap", () => {
  it("adds a machine known only through a link as that machine, at its address", async () => {
    const vm = EnvironmentId.make("vm-1");
    const graph = buildFleetGraph({
      clientLabel: "This browser",
      environments: [
        {
          ...hub,
          outgoing: {
            state: "loaded",
            links: [{ ...hubLinks[0]!, urls: ["https://vm.example.ts.net"] }],
          },
        },
      ],
      now: linkedAt,
    });
    const onAddEnvironment = vi.fn();
    await using _screen = await render(
      <FleetDetails
        graph={graph}
        stacks={fleetStacks(graph, new Set())}
        environments={[]}
        selection={{ kind: "node", id: fleetEnvironmentNodeId(vm) }}
        found={null}
        onSelect={() => {}}
        onLinkFrom={() => {}}
        onLinkBack={() => {}}
        onToggleStack={() => {}}
        renderSavedEnvironment={() => null}
        onAddEnvironment={onAddEnvironment}
      />,
    );

    await page.getByRole("button", { name: "Add environment" }).click();

    // The pairing code goes only to an address that still answers as this machine.
    expect(onAddEnvironment).toHaveBeenCalledWith({
      environmentId: vm,
      label: "vm-1",
      host: "https://vm.example.ts.net",
    });
  });

  it.each([
    {
      name: "managed policy denial",
      reason: {
        kind: "policy" as const,
        message: "Example Corp's policy does not allow linked environments.",
      },
      expected: "Example Corp's policy does not allow linked environments.",
      mentionsLabs: false,
    },
    {
      name: "older server missing peerLinks capability",
      reason: { kind: "unsupported" as const },
      expected: "hub does not support linked environments. Update Onicode on it.",
      mentionsLabs: false,
    },
    {
      name: "legacy server with Linked environments turned off in Labs",
      reason: { kind: "legacy-labs" as const },
      expected: "To link from hub, turn on Linked environments in its Labs settings.",
      mentionsLabs: true,
    },
    {
      name: "off without a specific reason",
      reason: undefined,
      expected: "Linked environments is unavailable on hub.",
      mentionsLabs: false,
    },
  ])(
    "explains why outgoing links are off for $name",
    async ({ reason, expected, mentionsLabs }) => {
      const graph = buildFleetGraph({
        clientLabel: "This browser",
        environments: [
          {
            ...hub,
            offersLinks: false,
            outgoing: reason ? { state: "off", reason } : { state: "off" },
          },
        ],
        now: linkedAt,
      });
      await using _screen = await render(
        <FleetDetails
          graph={graph}
          stacks={fleetStacks(graph, new Set())}
          environments={[]}
          selection={{ kind: "node", id: fleetEnvironmentNodeId(hub.environmentId) }}
          found={null}
          onSelect={() => {}}
          onLinkFrom={() => {}}
          onLinkBack={() => {}}
          onToggleStack={() => {}}
          renderSavedEnvironment={() => null}
          onAddEnvironment={() => {}}
        />,
      );

      await expect.element(page.getByText(expected, { exact: true })).toBeVisible();
      if (!mentionsLabs) {
        await expect.element(page.getByText(/Labs settings/)).not.toBeInTheDocument();
      }
    },
  );
});
