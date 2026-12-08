import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ToastProvider, toastManager } from "./toast";
import { resetBufferedToasts } from "./toastBufferReset";

describe("toastManager", () => {
  it("shows a toast added before any provider mounted", async () => {
    toastManager.add({ type: "info", title: "Raised before the first render" });

    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);

    await expect.element(page.getByText("Raised before the first render")).toBeVisible();
  });

  it("drops buffered toasts when reset between tests", async () => {
    toastManager.add({ type: "error", title: "Leaked between tests", timeout: 0 });
    resetBufferedToasts();

    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);
    toastManager.add({ type: "info", title: "Sentinel toast" });
    await expect.element(page.getByText("Sentinel toast")).toBeVisible();

    expect(page.getByText("Leaked between tests").query()).toBeNull();
  });

});
