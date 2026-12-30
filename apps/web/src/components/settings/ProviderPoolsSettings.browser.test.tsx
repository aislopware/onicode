import { EnvironmentId } from "@onicode/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@onicode/contracts/providerInstance";
import type { ServerProvider } from "@onicode/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@onicode/contracts/settings";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { ProviderPoolsSettings } from "./ProviderPoolsSettings";

function account(
  id: string,
  name: string,
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: name,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", type: "customEndpoint", endpoint: "http://127.0.0.1:4100" },
    managedPool: {
      serverUrl: "https://pool.test",
      pool: id,
      egressZone: "default",
      activeAccounts: 1,
    },
    checkedAt: "2026-12-12T09:59:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

function Pools(props: { providers: ReadonlyArray<ServerProvider>; canManageProviders: boolean }) {
  return (
    <AppAtomRegistryProvider>
      <ProviderPoolsSettings
        environmentId={EnvironmentId.make("machine")}
        environmentLabel="Machine"
        settings={DEFAULT_SERVER_SETTINGS}
        providers={props.providers}
        readOnly={false}
        canManageProviders={props.canManageProviders}
        canAddProvider={props.canManageProviders}
        onCreateInstance={async () => true}
        onSelectInstance={() => {}}
      />
    </AppAtomRegistryProvider>
  );
}

const signedOut = account("claudeAu", "AU", {
  poolHealth: [
    {
      scope: "*" as never,
      state: "closed",
      kind: "auth_broken",
      until: "2999-01-01T00:00:00.000Z",
      strikes: 1,
      epoch: 1,
    },
  ],
});

it("offers pool controls only with the provider permission", async () => {
  const providers = [account("claudeAgent", "Main"), account("claudeTeam", "Team")];
  await using screen = await render(<Pools providers={providers} canManageProviders={false} />);
  await expect.element(screen.getByText("Main").first()).toBeVisible();
  const enabledControls = () =>
    [...screen.container.querySelectorAll<HTMLButtonElement>("button")].filter(
      (button) =>
        !button.disabled && /priority|sync|reorder/iu.test(button.ariaLabel ?? button.textContent),
    );
  expect(enabledControls().map((button) => button.ariaLabel ?? button.textContent)).toEqual([]);

  await screen.rerender(<Pools providers={providers} canManageProviders />);
  await vi.waitFor(() => expect(enabledControls().length).toBeGreaterThan(0));
});

it("says why an account is closed and offers sign-in only where the provider supports it", async () => {
  await using screen = await render(
    <Pools
      providers={[account("claudeAgent", "Main"), account("claudeTeam", "Team"), signedOut]}
      canManageProviders
    />,
  );
  await expect.element(screen.getByText(/Sign-in expired/).first()).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /Sign in/ })).not.toBeInTheDocument();
});
