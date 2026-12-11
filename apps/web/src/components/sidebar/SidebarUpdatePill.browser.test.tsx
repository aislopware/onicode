import type { DesktopUpdateState } from "@onicode/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { desktopUpdateRestartingVersionAtom } from "../../state/desktopUpdate";
import { ToastProvider } from "../ui/toast";
import { SidebarUpdatePill } from "./SidebarUpdatePill";
import type { UpdateEverythingRow } from "./updateEverything.logic";

const mocks = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    version: 0,
    update: null as DesktopUpdateState | null,
    hasUpdates: false,
    rows: [] as ReadonlyArray<UpdateEverythingRow>,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify: () => {
      mocks.version += 1;
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("../../state/desktopUpdate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/desktopUpdate")>()),
  useDesktopUpdateState: (await import("react")).useSyncExternalStore.bind(
    null,
    mocks.subscribe,
    () => mocks.update,
  ),
}));
vi.mock("./useUpdateEverything", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useUpdateEverything: () => {
      useSyncExternalStore(mocks.subscribe, () => mocks.version);
      return {
        hasUpdates: mocks.hasUpdates,
        summary: "Update everything",
        version: null,
        providerCount: 0,
        rows: mocks.rows,
        machines: [],
        restarts: [],
      };
    },
  };
});

function availableUpdate(releaseNotes: DesktopUpdateState["releaseNotes"]): DesktopUpdateState {
  return {
    enabled: true,
    status: "available",
    currentVersion: "0.0.50",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: "0.0.51",
    downloadedVersion: null,
    releaseNotes,
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

function downloadedUpdate(overrides: Partial<DesktopUpdateState> = {}): DesktopUpdateState {
  return {
    ...availableUpdate([]),
    status: "downloaded",
    downloadedVersion: "0.0.51",
    downloadPercent: 100,
    ...overrides,
  };
}

const PROMPT_SNOOZE_KEY = "onicode:desktop-update-prompt:snooze";

function setup(
  update: DesktopUpdateState | null,
  {
    hasUpdates = false,
    rows = [],
  }: {
    hasUpdates?: boolean;
    rows?: ReadonlyArray<UpdateEverythingRow>;
  } = {},
) {
  mocks.update = update;
  mocks.hasUpdates = hasUpdates;
  mocks.rows = rows;
  appAtomRegistry.set(desktopUpdateRestartingVersionAtom, null);
}

function publish(update: DesktopUpdateState | null) {
  return act(() => {
    mocks.update = update;
    mocks.notify();
  });
}

describe("SidebarUpdatePill update everything", () => {
  it("checks this app too when it has no update on offer", async () => {
    const upToDate: DesktopUpdateState = {
      ...availableUpdate([]),
      status: "up-to-date",
      availableVersion: null,
    };
    const checkForUpdate = vi.fn(async () => ({ checked: true, state: upToDate }));
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(upToDate, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(checkForUpdate).toHaveBeenCalledOnce();
  });

  it("avoids an empty 0-machine table and disables Update when only skipped machines remain", async () => {
    setup(null, {
      hasUpdates: true,
      rows: [
        {
          environmentId: null,
          label: "Remote box",
          app: null,
          skipped: "not connected",
          providers: [],
        },
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByText("Nothing to update")).toBeVisible();
    await expect.element(page.getByText("1 skipped")).toBeVisible();
    await expect.element(page.getByText("Update 0 machines?")).not.toBeInTheDocument();
    await expect.element(page.getByRole("table")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Update", exact: true })).toBeDisabled();
  });

  it("keeps the dialog mounted without losing state when updates clear while it is open", async () => {
    const skippedRow: UpdateEverythingRow = {
      environmentId: null,
      label: "Remote box",
      app: null,
      skipped: "not connected",
      providers: [],
    };
    setup(null, {
      hasUpdates: true,
      rows: [
        {
          environmentId: null,
          label: "Local server",
          app: null,
          skipped: null,
          providers: ["Codex"],
        },
        skippedRow,
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByText("Update 1 machine?")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "1 skipped" }));
    await expect.element(page.getByText("Remote box")).toBeVisible();

    await act(() => {
      mocks.hasUpdates = false;
      mocks.rows = [skippedRow];
      mocks.notify();
    });

    await expect
      .element(screen.getByRole("button", { name: "Update everything" }))
      .not.toBeInTheDocument();
    await expect.element(page.getByText("Nothing to update")).toBeVisible();
    await expect.element(page.getByText("Remote box")).toBeVisible();
    await expect.element(page.getByRole("table")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Update", exact: true })).toBeDisabled();
  });

  it("still surfaces the update button for remote or provider updates when desktop updates are disabled", async () => {
    const disabled: DesktopUpdateState = {
      ...availableUpdate([]),
      enabled: false,
      status: "disabled",
      availableVersion: null,
      message: "Automatic updates on Linux require the AppImage or the .deb package.",
    };
    const checkForUpdate = vi.fn(async () => ({ checked: false, state: disabled }));
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(disabled, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);

    const button = screen.getByRole("button", { name: "Update everything" });
    await expect.element(button).toBeVisible();
    await userEvent.click(button);

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(checkForUpdate).not.toHaveBeenCalled();
  });

  it("hides the idle sidebar update button when desktop updates are disabled", async () => {
    const disabled: DesktopUpdateState = {
      ...availableUpdate([]),
      enabled: false,
      status: "disabled",
      availableVersion: null,
      message: "Automatic updates on Linux require the AppImage or the .deb package.",
    };
    setup(disabled, { hasUpdates: false });
    await using screen = await render(<SidebarUpdatePill />);

    expect(screen.container.querySelector("button")).toBeNull();
  });
});

describe("SidebarUpdatePill restart prompt", () => {
  it("snoozes when the user dismisses it, not when the update stops being ready", async () => {
    localStorage.removeItem(PROMPT_SNOOZE_KEY);
    setup(downloadedUpdate());
    await using _screen = await render(
      <ToastProvider>
        <SidebarUpdatePill />
      </ToastProvider>,
    );
    const prompt = page.getByText("Onicode 0.0.51 is ready");
    await expect.element(prompt).toBeVisible();

    await publish(availableUpdate([]));
    await expect.element(prompt).not.toBeInTheDocument();
    expect(localStorage.getItem(PROMPT_SNOOZE_KEY)).toBeNull();

    await publish(downloadedUpdate());
    await userEvent.click(page.getByRole("button", { name: "Later" }));
    await expect.element(prompt).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(PROMPT_SNOOZE_KEY) ?? "null")).toMatchObject({
      version: "0.0.51",
    });
  });

  it("stays closed while the app quits into the update it started", async () => {
    localStorage.removeItem(PROMPT_SNOOZE_KEY);
    const installUpdate = vi.fn(async () => ({
      accepted: true,
      completed: false,
      state: downloadedUpdate(),
    }));
    const updateListeners = new Set<(state: DesktopUpdateState) => void>();
    using _bridge = stubGlobal("desktopBridge", {
      installUpdate,
      onUpdateState: (listener: (state: DesktopUpdateState) => void) => {
        updateListeners.add(listener);
        return () => updateListeners.delete(listener);
      },
    });
    setup(downloadedUpdate());
    await using screen = await render(
      <AppAtomRegistryProvider>
        <ToastProvider>
          <SidebarUpdatePill />
        </ToastProvider>
      </AppAtomRegistryProvider>,
    );
    const pill = screen.getByRole("button", {
      name: "Update 0.0.51 downloaded. Click to restart and install.",
    });
    await userEvent.click(page.getByRole("button", { name: "Restart to update" }));
    expect(installUpdate).toHaveBeenCalledOnce();
    // An accepted install stays pending until the app quits or macOS reports a refusal.
    await expect.element(pill).toHaveAttribute("aria-disabled");
    await expect.element(page.getByText("Onicode 0.0.51 is ready")).not.toBeInTheDocument();

    const refused = {
      ...downloadedUpdate(),
      message: "OSStatus error -60006.",
      errorContext: "install" as const,
    };
    for (const listener of updateListeners) listener(refused);
    await expect.element(page.getByText("OSStatus error -60006.")).toBeInTheDocument();
    await expect.element(pill).not.toHaveAttribute("aria-disabled");
    // Refused, so the restart prompt may offer it again.
    await expect.element(page.getByText("Onicode 0.0.51 is ready")).toBeInTheDocument();
    expect(updateListeners.size).toBe(0);
    localStorage.removeItem("onicode:update-everything-result:v1");
  });

  it("keeps a required update on screen, then restarts into it without a click", async () => {
    localStorage.removeItem(PROMPT_SNOOZE_KEY);
    const installUpdate = vi.fn(async () => ({
      accepted: true,
      completed: true,
      failed: false,
      state: mocks.update,
    }));
    using _bridge = stubGlobal("desktopBridge", { installUpdate, onUpdateState: () => () => {} });
    setup({
      ...downloadedUpdate({ required: true }),
      status: "downloading",
      downloadedVersion: null,
    });
    await using _screen = await render(
      <ToastProvider>
        <SidebarUpdatePill />
      </ToastProvider>,
    );
    const dialog = page.getByRole("alertdialog", { name: "Update required" });
    await expect.element(dialog.getByRole("button", { name: "Restart to update" })).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).toBeVisible();

    using _timers = fakeTimers();
    await publish(downloadedUpdate({ required: true }));
    expect(dialog.getByRole("button", { name: "Restart now" }).query()).not.toBeNull();
    expect(page.getByText("Onicode 0.0.51 is ready").query()).toBeNull();
    expect(installUpdate).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(installUpdate).toHaveBeenCalledOnce();
    localStorage.removeItem("onicode:update-everything-result:v1");
  });

  it("restarts into a downloaded update while the user is away, unless they come back", async () => {
    localStorage.removeItem(PROMPT_SNOOZE_KEY);
    const installUpdate = vi.fn(async () => ({
      accepted: true,
      completed: true,
      failed: false,
      state: mocks.update,
    }));
    using _bridge = stubGlobal("desktopBridge", { installUpdate, onUpdateState: () => () => {} });
    setup(downloadedUpdate());
    await using _screen = await render(
      <ToastProvider>
        <SidebarUpdatePill />
      </ToastProvider>,
    );
    using _timers = fakeTimers();

    await publish(downloadedUpdate({ userAway: true }));
    await vi.advanceTimersByTimeAsync(119_000);
    await publish(downloadedUpdate({ userAway: false }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(installUpdate).not.toHaveBeenCalled();

    await publish(downloadedUpdate({ userAway: true }));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(installUpdate).toHaveBeenCalledOnce();
    localStorage.removeItem("onicode:update-everything-result:v1");
  });

  it("suppresses away-install and required countdown while the same version is still applying", async () => {
    localStorage.removeItem(PROMPT_SNOOZE_KEY);
    const installUpdate = vi.fn(async () => ({
      accepted: true,
      completed: true,
      failed: false,
      state: mocks.update,
    }));
    using _bridge = stubGlobal("desktopBridge", { installUpdate, onUpdateState: () => () => {} });
    setup(downloadedUpdate({ pendingInstallVersion: "0.0.51" }));
    await using _screen = await render(
      <ToastProvider>
        <SidebarUpdatePill />
      </ToastProvider>,
    );
    using _timers = fakeTimers();

    await publish(downloadedUpdate({ userAway: true, pendingInstallVersion: "0.0.51" }));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(installUpdate).not.toHaveBeenCalled();

    await publish(downloadedUpdate({ required: true, pendingInstallVersion: "0.0.51" }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(installUpdate).not.toHaveBeenCalled();
    localStorage.removeItem("onicode:update-everything-result:v1");
  });
});
