import { type WorkspaceScannedFolder } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { appendTrackedFolders } from "./projectTrackedFolders.ts";

const scanned = (name: string, path = `/work/${name}`): WorkspaceScannedFolder => ({
  path,
  name,
  isGitRepository: true,
  source: "child",
});

describe("appendTrackedFolders", () => {
  it("keeps tracked folders a scan did not return and skips ones already tracked", () => {
    expect(
      appendTrackedFolders(
        [
          { path: "/elsewhere/tools", name: "tools" },
          { path: "/work/api", name: "API" },
        ],
        [
          { path: "/work/api", name: "api" },
          { path: "/work/web", name: "web" },
        ],
      ),
    ).toEqual([
      { path: "/elsewhere/tools", name: "tools" },
      { path: "/work/api", name: "API" },
      { path: "/work/web", name: "web" },
    ]);
  });

});
