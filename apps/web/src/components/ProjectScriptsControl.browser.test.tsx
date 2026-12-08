import { EnvironmentId } from "@onicode/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

vi.mock(import("~/state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const [allowed, denied] = [Atom.make(true), Atom.make(false)];
  return {
    ...(await original()),
    projectScriptsPermissionAtom: (environmentId) =>
      environmentId === "read-only" ? denied : allowed,
  };
});

import { render } from "../../test/render";
import ProjectScriptsControl from "./ProjectScriptsControl";

it("offers no way to add, import or edit actions without the grants to save them", async () => {
  await using screen = await render(
    <ProjectScriptsControl
      environmentId={EnvironmentId.make("read-only")}
      displayMode="panel"
      scripts={[
        {
          id: "check",
          name: "Check",
          command: "echo check",
          icon: "play",
          runOnWorktreeCreate: false,
        },
      ]}
      fileScripts={[{ name: "Shared build", command: "echo build" }]}
      onRunScript={() => {}}
      onAddScript={async () => AsyncResult.success(undefined)}
      onUpdateScript={async () => AsyncResult.success(undefined)}
      onDeleteScript={async () => AsyncResult.success(undefined)}
    />,
  );

  await screen.getByRole("button", { name: "Script actions" }).click();
  await expect.element(page.getByRole("menuitem", { name: /Check/ })).toBeVisible();
  expect(page.getByRole("button", { name: "Edit Check" }).query()).toBeNull();
  expect(page.getByRole("menuitem", { name: /Shared build/ }).query()).toBeNull();
  expect(page.getByRole("menuitem", { name: "Add project script" }).query()).toBeNull();
});
