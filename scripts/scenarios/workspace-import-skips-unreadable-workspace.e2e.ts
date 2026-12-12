// oxlint-disable effecttsgo/node-builtin-import -- The scenario creates a sibling folder beside the project.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { expect } from "e2e";

import { test, WEB } from "./onicode.ts";

test(
  "Workspace import finds a valid workspace file after a broken one",
  WEB,
  async ({ onicode, app, screen }) => {
    const project = await onicode.project("Workspace imports", {
      "a-old.code-workspace": "{ this file is incomplete",
      "b-team.code-workspace": JSON.stringify({
        folders: [{ path: "../shared", name: "Shared docs" }],
      }),
    });
    const sharedDir = NodePath.join(project, "..", "shared");
    await NodeFSP.mkdir(sharedDir, { recursive: true });
    try {
      await onicode.open("/settings/projects");
      await screen.getByRole("button", "Project scope: All projects").tap();
      await screen.getByRole("menuitemradio", /^Workspace imports/).tap();
      await screen.getByRole("button", "Add folder", { exact: true }).waitFor();
      try {
        await expect(screen.getByRole("button", "Add Shared docs to the project")).toBeVisible();
      } finally {
        await app.screenshot("workspace-import-suggestions");
      }
    } finally {
      await NodeFSP.rm(sharedDir, { recursive: true, force: true });
    }
  },
);
