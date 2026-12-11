import { RegistryContext } from "@effect/atom-react";
import { ANOTHER_ADDRESS, type LinkableMachine } from "@onicode/client-runtime/link-request";
import type { LinkThroughRoute } from "@onicode/client-runtime/state/peerLinks";
import { EnvironmentId, type PeerLinkSummary } from "@onicode/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { LinkEnvironmentDialog } from "./LinkedEnvironmentsSettings";

const hostId = EnvironmentId.make("mac");
const viaId = EnvironmentId.make("nucbox");
const vmLink: PeerLinkSummary = {
  environmentId: EnvironmentId.make("vm"),
  label: "boat-task",
  urls: ["http://boat-task.example.ts.net:3773"],
  access: "full-access",
  linkedAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
  expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
};

// What the host's `peerLinks.list` answers. The CLI and agents link machines without this client.
const server = vi.hoisted(() => ({
  links: [] as Array<PeerLinkSummary>,
  started: 0,
  interrupted: 0,
  answer: Promise.resolve(),
  // What each atom command answers, by the label the dialog runs it under.
  commands: new Map<string, unknown>(),
  // The machines another environment links to, as the dialog's through-route hook reports them.
  routes: new Map<EnvironmentId, LinkThroughRoute>(),
  // The list mock below; with `queriesReadList`, every query hook reads it.
  list: null as unknown,
  queriesReadList: false,
  // The saved machines the dialog offers, in place of the ones the app has saved.
  machines: null as ReadonlyArray<LinkableMachine> | null,
}));

function setup() {
  server.links = [];
  server.started = 0;
  server.interrupted = 0;
  server.answer = Promise.resolve();
  server.commands = new Map();
  server.routes = new Map();
  server.queriesReadList = false;
  server.machines = null;
}

vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((_command: unknown, options?: string | { readonly label?: string }) => {
    const label = typeof options === "string" ? options : (options?.label ?? "");
    return async () => server.commands.get(label);
  }) as never,
}));

// `useLinkableMachines` reads the source's list inside ~/state/peerLinks, past the list mock below.
vi.mock(import("~/state/query"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironmentQuery: ((atom: unknown, resolve?: never) =>
      actual.useEnvironmentQuery(
        (server.queriesReadList && atom !== null ? server.list : atom) as never,
        resolve,
      )) as never,
  };
});

vi.mock(import("~/state/environments"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    // The environment the dialog links through; the factory runs before `viaId` exists.
    useEnvironment: ((environmentId: EnvironmentId | null) =>
      (environmentId as string | null) === "nucbox"
        ? { environmentId, label: "nucbox" }
        : actual.useEnvironment(environmentId)) as never,
  };
});

vi.mock(import("~/state/peerLinks"), async (original) => {
  const actual = await original();
  const { Atom: AtomModule } = await import("effect/reactivity");
  const EffectModule = await import("effect/Effect");
  // The real list query's options: stale-while-revalidate, revalidating only when it is built.
  const list = AtomModule.make(
    EffectModule.gen(function* () {
      server.started += 1;
      yield* EffectModule.promise(() => server.answer);
      return { links: [...server.links] };
    }).pipe(
      EffectModule.onInterrupt(() =>
        EffectModule.sync(() => {
          server.interrupted += 1;
        }),
      ),
    ),
  ).pipe(AtomModule.swr({ staleTime: 10_000, revalidateOnMount: true }));
  server.list = list;
  const denied = AtomModule.make(false);
  // Linking through another environment needs the session there to hold the access it hands out.
  const allowed = AtomModule.make(true);
  return {
    ...actual,
    useLinkThroughRoutes: (() => server.routes) as never,
    useLinkableMachines: ((...args: Parameters<typeof actual.useLinkableMachines>) => {
      const listed = actual.useLinkableMachines(...args);
      return server.machines ?? listed;
    }) as never,
    peerLinkEnvironment: {
      ...actual.peerLinkEnvironment,
      list: (() => list) as never,
      link: { ...actual.peerLinkEnvironment.link, permissionAtom: () => denied },
      unlink: { ...actual.peerLinkEnvironment.unlink, permissionAtom: () => denied },
      pairLink: { ...actual.peerLinkEnvironment.pairLink, permissionAtom: () => allowed },
    },
  };
});

/** Stands in for the chat composer, which reads the same list while a thread is open. */

describe("LinkedEnvironmentsSettings", () => {
  it("asks for an address and a code once linking through another environment fails", async () => {
    setup();
    server.commands.set(
      "pair link through a linked environment",
      AsyncResult.success({
        type: "credential",
        environmentId: vmLink.environmentId,
        label: "boat-task",
        urls: ["http://192.168.1.20:3773"],
        credential: "ONE-TIME",
        expiresAt: vmLink.expiresAt,
      }),
    );
    server.commands.set(
      "link environment",
      AsyncResult.failure(Cause.fail(new Error("Nothing answered at http://192.168.1.20:3773"))),
    );
    await using _screen = await render(
      <LinkEnvironmentDialog
        environmentId={hostId}
        open
        onOpenChange={() => {}}
        prefill={{
          choice: ANOTHER_ADDRESS,
          address: vmLink.urls[0]!,
          through: {
            viaEnvironmentId: viaId,
            environmentId: vmLink.environmentId,
            label: "boat-task",
          },
        }}
      />,
    );
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText(/No code to paste/)).toBeVisible();

    await dialog.getByRole("button", { name: "Link", exact: true }).click();

    await expect
      .element(dialog.getByRole("textbox", { name: "Address" }))
      .toHaveValue(vmLink.urls[0]!);
    await expect.element(dialog.getByRole("textbox", { name: "Pairing code" })).toBeVisible();
  });

  it("asks for a saved machine's address once linking through another fails", async () => {
    setup();
    const storedUrl = "http://boat-task.local:3773";
    server.machines = [
      {
        environmentId: vmLink.environmentId,
        label: "boat-task",
        machine: "server",
        connected: false,
        linked: false,
        saved: null,
        urls: [storedUrl],
      },
    ];
    server.routes.set(vmLink.environmentId, {
      viaEnvironmentId: viaId,
      environmentId: vmLink.environmentId,
      label: "boat-task",
      urls: vmLink.urls,
    });
    server.commands.set(
      "pair link through a linked environment",
      AsyncResult.success({
        type: "credential",
        environmentId: vmLink.environmentId,
        label: "boat-task",
        urls: ["http://192.168.1.20:3773"],
        credential: "ONE-TIME",
        expiresAt: vmLink.expiresAt,
      }),
    );
    server.commands.set(
      "link environment",
      AsyncResult.failure(Cause.fail(new Error("Nothing answered at http://192.168.1.20:3773"))),
    );
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <LinkEnvironmentDialog
          environmentId={hostId}
          open
          onOpenChange={() => {}}
          prefill={{ choice: vmLink.environmentId }}
        />
      </RegistryContext.Provider>,
    );
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText(/No code to paste/)).toBeVisible();

    await dialog.getByRole("button", { name: "Link", exact: true }).click();

    await expect.element(dialog.getByRole("textbox", { name: "Address" })).toHaveValue(storedUrl);
    await expect.element(dialog.getByRole("textbox", { name: /^Pairing code/ })).toBeVisible();
  });

  it("keeps a machine found through another environment once the source's links load", async () => {
    setup();
    server.queriesReadList = true;
    server.routes.set(vmLink.environmentId, {
      viaEnvironmentId: viaId,
      environmentId: vmLink.environmentId,
      label: "boat-task",
      urls: vmLink.urls,
    });
    let answer = () => {};
    server.answer = new Promise((resolve) => {
      answer = resolve;
    });
    server.links = [vmLink];
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <LinkEnvironmentDialog
          environmentId={hostId}
          open
          onOpenChange={() => {}}
          prefill={{ choice: vmLink.environmentId }}
        />
      </RegistryContext.Provider>,
    );
    const dialog = page.getByRole("dialog");
    const submit = dialog.getByRole("button", { name: "Link", exact: true });
    await expect.element(dialog.getByText(/No code to paste/)).toBeVisible();
    await expect.element(submit).toBeDisabled();

    answer();

    await expect.element(dialog.getByText(/Already linked/)).toBeVisible();
    await expect.element(dialog.getByText(/No code to paste/)).toBeVisible();
    await expect.element(submit).toBeEnabled();
  });

  it("keeps the pairing code input visible while typing an address for an offline address-less saved machine", async () => {
    setup();
    server.machines = [
      {
        environmentId: vmLink.environmentId,
        label: "boat-task",
        machine: "server",
        connected: false,
        linked: false,
        saved: {
          enabled: true,
          connection: { phase: "offline", error: null, traceId: null },
        },
        urls: [],
      },
    ];
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <LinkEnvironmentDialog
          environmentId={hostId}
          open
          onOpenChange={() => {}}
          prefill={{ choice: vmLink.environmentId }}
        />
      </RegistryContext.Provider>,
    );
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Use a pairing code instead" }).click();
    await expect.element(dialog.getByRole("textbox", { name: /^Pairing code/ })).toBeVisible();

    await dialog.getByRole("textbox", { name: /^Address/ }).fill("https://boat-task.ts.net");
    await expect.element(dialog.getByRole("textbox", { name: /^Pairing code/ })).toBeVisible();
  });

  it("hides Reconnect for an unsupported saved machine while keeping Use a pairing code instead", async () => {
    setup();
    server.machines = [
      {
        environmentId: vmLink.environmentId,
        label: "boat-task",
        machine: "server",
        connected: false,
        linked: false,
        saved: {
          enabled: true,
          connection: {
            phase: "unsupported",
            error: "Update Onicode on boat-task.",
            traceId: null,
          },
        },
        urls: vmLink.urls,
      },
    ];
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <LinkEnvironmentDialog
          environmentId={hostId}
          open
          onOpenChange={() => {}}
          prefill={{ choice: vmLink.environmentId }}
        />
      </RegistryContext.Provider>,
    );
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("Update Onicode on boat-task.")).toBeVisible();
    await expect.element(dialog.getByRole("button", { name: "Reconnect" })).not.toBeInTheDocument();
    await expect
      .element(dialog.getByRole("button", { name: "Use a pairing code instead" }))
      .toBeVisible();
  });
});
