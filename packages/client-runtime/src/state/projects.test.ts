import { describe, expect, it } from "vite-plus/test";

import {
  findProjectByPath,
  inferProjectTitleFromPath,
  isUnrepresentablePickedProjectPath,
  listedBrowseDirectoryPath,
  resolveProjectPathForDispatch,
} from "./projects.ts";

describe("findProjectByPath", () => {
  it("leaves a folder whose name ends in a space to itself, not its neighbour", () => {
    const projects = [{ workspaceRoot: "/code/foo" }];

    expect(findProjectByPath(projects, "/code/foo/")).toBe(projects[0]);
    expect(findProjectByPath(projects, "/code/foo ")).toBeUndefined();
  });
});

describe("listedBrowseDirectoryPath", () => {
  it("browses into a listed folder whose name ends in a space, not its neighbour", () => {
    expect(listedBrowseDirectoryPath("/code/foo ")).toBe("/code/foo /");
  });
});

describe("resolveProjectPathForDispatch", () => {
  it("collapses dot segments in a typed absolute path so the project is not named ..", () => {
    const path = resolveProjectPathForDispatch("/home/me/code/app/..", null, "Linux");
    expect(path).toBe("/home/me/code");
    expect(inferProjectTitleFromPath(path)).toBe("code");
    expect(resolveProjectPathForDispatch("/home/me/./code/../app/", "/workspace", "Linux")).toBe(
      "/home/me/app",
    );
    expect(resolveProjectPathForDispatch("C:\\Users\\me\\app\\..", null, "Win32")).toBe(
      "C:\\Users\\me",
    );
    expect(resolveProjectPathForDispatch("//server/share/app/..", null, "win32")).toBe(
      "//server/share",
    );
    expect(inferProjectTitleFromPath("//server/share")).toBe("share");
    expect(resolveProjectPathForDispatch("///home/me/../other", null, "Linux")).toBe("/home/other");
  });
});

describe("isUnrepresentablePickedProjectPath", () => {
  it.each([
    { value: "/srv/demo ", platform: "Linux", expected: true },
    { value: "/srv/demo /", platform: "darwin", expected: true },
    { value: "/srv/demo ///", platform: "Linux", expected: true },
    { value: " /srv/demo", platform: "Linux", expected: true },
    { value: "/srv/ demo", platform: "Linux", expected: false },
    { value: "/", platform: "Linux", expected: false },
    { value: "///", platform: "Linux", expected: false },
    { value: "C:\\demo ", platform: "Win32", expected: false },
  ])("returns $expected for $value on $platform", ({ value, platform, expected }) => {
    expect(isUnrepresentablePickedProjectPath(value, platform)).toBe(expected);
  });
});
