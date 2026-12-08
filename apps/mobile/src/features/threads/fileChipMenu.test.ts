import { ThreadId } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { fileChipMenu, fileChipShareSource, resolveFileChipTarget } from "./fileChipMenu";

describe("resolveFileChipTarget", () => {
  it("resolves a workspace-relative link to both paths", () => {
    expect(resolveFileChipTarget("src/app.ts:12", "/repo")).toEqual({
      fullPath: "/repo/src/app.ts",
      relativePath: "src/app.ts",
    });
  });

});

describe("file chip downloads", () => {
  const threadId = ThreadId.make("thread-1");

  it.each([
    [
      "/tmp/maria-counter/maria-counter-final.mp4",
      "/tmp/maria-counter/maria-counter-final.mp4",
      "video/mp4",
    ],
    ["/tmp/take%2520%23one.mp4:12", "/tmp/take%20#one.mp4", "video/mp4"],
    ["/tmp/report.pdf", "/tmp/report.pdf", "application/pdf"],
    ["screens/image.PNG", "/repo/screens/image.PNG", "image/png"],
    ["/tmp/archive.zip", "/tmp/archive.zip", "application/zip"],
    ["/tmp/archive.jar", "/tmp/archive.jar", "application/java-archive"],
    ["/tmp/archive.tar", "/tmp/archive.tar", "application/x-tar"],
    ["/tmp/archive.gz", "/tmp/archive.gz", "application/gzip"],
    ["/tmp/archive.tgz", "/tmp/archive.tgz", "application/gzip"],
    ["/tmp/data.sqlite", "/tmp/data.sqlite", "application/vnd.sqlite3"],
    ["/tmp/data.sqlite3", "/tmp/data.sqlite3", "application/vnd.sqlite3"],
    ["/tmp/data.db", "/tmp/data.db", "application/vnd.sqlite3"],
    ["src/app.ts", "/repo/src/app.ts", "application/octet-stream"],
    ["/tmp/archive.7z", "/tmp/archive.7z", "application/octet-stream"],
    ["/tmp/Makefile", "/tmp/Makefile", "application/octet-stream"],
  ])("offers a host download for %s", (href, path, mimeType) => {
    const target = resolveFileChipTarget(href, "/repo")!;
    expect(fileChipMenu(target).actions).toContainEqual({
      id: "save",
      title: "Save or share",
    });
    expect(fileChipMenu(target, undefined, () => "video").actions).toEqual(
      expect.arrayContaining([
        { id: "save-to-library", title: "Save video" },
        { id: "save", title: "Share" },
      ]),
    );
    expect(fileChipShareSource(target, threadId)).toEqual({
      name: path.split("/").at(-1),
      mimeType,
      resource: { _tag: "media-file", threadId, path, disposition: "attachment" },
    });
  });

  it("does not offer downloads for folder links", () => {
    for (const href of ["patches/", "/tmp/reports/"]) {
      const target = resolveFileChipTarget(href, "/repo")!;
      expect(fileChipShareSource(target, threadId)).toBeNull();
      expect(fileChipMenu(target).actions.some(({ id }) => id === "save")).toBe(false);
    }
  });
});
