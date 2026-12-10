import { expect, it } from "vite-plus/test";

import { buildZipTree, flattenZipTree, type ZipEntry, type ZipTreeNode } from "./zipTree";

const makeEntry = (path: string, isDirectory = false): ZipEntry => ({
  path,
  name: path,
  isDirectory,
  sizeBytes: 0,
  mimeType: "text/plain",
  bytes: new Uint8Array(0),
});

it("lists ./-prefixed members from the archive root", () => {
  const outline = (node: ZipTreeNode): unknown =>
    node.entry ? node.path : { [node.label]: node.children.map(outline) };
  const tree = buildZipTree([
    makeEntry("./", true),
    makeEntry("./a/", true),
    makeEntry("./a/dot.txt"),
    makeEntry("a/hello.txt"),
    makeEntry("./top.txt"),
  ]);
  expect(tree.map(outline)).toEqual([{ a: ["a/dot.txt", "a/hello.txt"] }, "top.txt"]);
});

it("matches accented paths from unaccented queries", () => {
  const tree = buildZipTree([makeEntry("Résumé.pdf"), makeEntry("notes.txt")]);
  expect(flattenZipTree(tree, new Set(), "resume").map((row) => row.node.label)).toEqual([
    "Résumé.pdf",
  ]);
});
