// Full-app in-memory browser integration flows built on `apps/web/test/appHarness.tsx`.
// Exercises real React UI + TanStack Router + client-runtime + typed RPC wire contracts in Chromium
// without booting an Electron process.
import {
  ConnectionBlockedError,
  ConnectionTransientError,
} from "@onicode/client-runtime/connection";
import { RunId, type OrchestrationV2Command } from "@onicode/contracts";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { openCommandPalette } from "~/commandPaletteBus";
import { renderApp } from "../../test/appHarness";
import { assistantItem, threadWithHistory, type FakeDriver } from "../../test/fakeEnvironment";

// The transport socket is the only mocked boundary; everything above it is the real app.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/environments/primary/target"), async (original) => {
  const [actual, { fakePrimaryEnvironmentTarget }] = await Promise.all([
    original(),
    import("../../test/fakeEnvironment"),
  ]);
  return {
    ...actual,
    readPrimaryEnvironmentTarget: fakePrimaryEnvironmentTarget,
    resolvePrimaryEnvironmentHttpUrl: (pathname: string) =>
      new URL(pathname, fakePrimaryEnvironmentTarget().httpBaseUrl).toString(),
  };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("navigates across threads and renders live streamed assistant turn-item events", async () => {
  const alpha = threadWithHistory("harness-alpha", 1);
  const beta = threadWithHistory("harness-beta", 1);

  await using app = await renderApp({
    threads: [alpha, beta],
    initialThreadId: alpha.id,
  });

  await expect.element(page.getByText(`Answer 0 for ${alpha.id}.`)).toBeVisible();

  await app.navigateToThread(beta.id);
  await expect.element(page.getByText(`Answer 0 for ${beta.id}.`)).toBeVisible();

  // Deliver a live streaming assistant turn item followed by its completed update over RPC stream.
  const liveRunId = RunId.make(`run-live-${beta.id}`);
  await app.emitThreadEvent(beta.id, {
    type: "turn-item.updated",
    payload: assistantItem(
      beta.id,
      liveRunId,
      "live-msg-1",
      50,
      "Streaming partial chunk...",
      true,
    ),
  });
  await expect.element(page.getByText("Streaming partial chunk...")).toBeVisible();

  await app.emitThreadEvent(beta.id, {
    type: "turn-item.updated",
    payload: assistantItem(
      beta.id,
      liveRunId,
      "live-msg-1",
      50,
      "Final streamed response landed.",
      false,
    ),
  });
  await expect.element(page.getByText("Final streamed response landed.")).toBeVisible();
});

it("dispatches a typed thread.pin RPC command from the real Command Palette", async () => {
  const target = threadWithHistory("harness-pin", 1);

  await using app = await renderApp({
    threads: [target],
    initialThreadId: target.id,
    environment: { acceptCommands: true },
  });

  await expect.element(page.getByText(`Answer 0 for ${target.id}.`)).toBeVisible();

  openCommandPalette({ query: "Pin thread" });
  const pinOption = page.getByRole("option", { name: /Pin thread/ });
  await expect.element(pinOption).toBeVisible();
  await pinOption.click();

  const command = await app.waitForCommand(
    (cmd): cmd is Extract<OrchestrationV2Command, { readonly type: "thread.pin" }> =>
      cmd.type === "thread.pin" && cmd.threadId === target.id,
  );
  expect(command.threadId).toBe(target.id);
});

it("submits a composer prompt as message.dispatch and handles server rejection + connection drop cleanly", async () => {
  const target = threadWithHistory("harness-send", 1);

  await using app = await renderApp({
    threads: [target],
    initialThreadId: target.id,
    environment: {
      acceptCommands: true,
      holdCommand: (cmd) => cmd.type === "message.dispatch",
    },
  });

  await expect.element(page.getByText(`Answer 0 for ${target.id}.`)).toBeVisible();

  const composer = page.getByTestId("composer-editor");
  await userEvent.click(composer);
  await userEvent.keyboard("Verify RPC dispatch");
  await expect.element(composer).toHaveTextContent("Verify RPC dispatch");
  await userEvent.keyboard("{Enter}");

  const dispatched = await app.waitForCommand(
    (cmd): cmd is Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> =>
      cmd.type === "message.dispatch" && cmd.threadId === target.id,
  );
  expect(dispatched.text).toBe("Verify RPC dispatch");

  // Rejecting the held dispatch surfaces an error cleanly without breaking the app tree.
  await app.rejectPendingCommand("Simulated dispatch rejection");
  await expect.element(page.getByText("Simulated dispatch rejection")).toBeVisible();

  // Dropping the connection transitions the supervisor to `blocked`, and `reconnect()` restores it.
  await app.dropConnection({
    lost: new ConnectionTransientError({ reason: "transport", detail: "Socket closed." }),
    refusal: new ConnectionBlockedError({ reason: "configuration", detail: "Refused." }),
  });
  expect(app.connectionPhase()).toBe("blocked");

  await app.reconnect();
  expect(app.connectionPhase()).toBe("connected");
  await expect.element(page.getByText(`Answer 0 for ${target.id}.`)).toBeVisible();
  expect(app.dispatchedCommands().some((cmd) => cmd.type === "message.dispatch")).toBe(true);
});
