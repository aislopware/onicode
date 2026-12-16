import { describe, expect, it } from "vite-plus/test";

import { parseTurnDiffFilesFromNumstat } from "./Diffs.ts";

describe("parseTurnDiffFilesFromNumstat", () => {
  it("sorts files and preserves addition and deletion counts", () => {
    const numstat = ["0\t2\tsrc/b.ts", "2\t1\ta.txt", ""].join("\0");
    expect(parseTurnDiffFilesFromNumstat(numstat)).toEqual([
      { path: "a.txt", additions: 2, deletions: 1 },
      { path: "src/b.ts", additions: 0, deletions: 2 },
    ]);
  });

  it("preserves both paths for renames and copies", () => {
    const numstat = [
      "0\t0\t",
      "src/old.ts",
      "src/new.ts",
      "2\t1\t",
      "src/source.ts",
      "src/copied.ts",
      "1\t0\tother.ts",
      "",
    ].join("\0");

    expect(parseTurnDiffFilesFromNumstat(numstat)).toEqual([
      { path: "other.ts", additions: 1, deletions: 0 },
      { path: "src/copied.ts", previousPath: "src/source.ts", additions: 2, deletions: 1 },
      { path: "src/new.ts", previousPath: "src/old.ts", additions: 0, deletions: 0 },
    ]);
  });

  it("counts target line changes for symlinks named like binary formats when --raw modes are present", () => {
    const numstat = [
      ":000000 120000 0000000 639c7d9 A",
      "added.png",
      ":120000 120000 cd7870c... 2bfbccc... M",
      "logo.png",
      ":120000 000000 3d474a3 0000000 D",
      "removed.pdf",
      ":120000 120000 8016bce 9127cdf R080",
      "old.png",
      "renamed.png",
      ":100644 120000 332420f b53321a T",
      "file-to-link.pdf",
      ":120000 100644 ac3ec70 332420f T",
      "link-to-file.pdf",
      ":000000 100644 0000000 332420f A",
      "regular.pdf",
      ":100644 100644 7898192 422c2b7 M",
      ":colon.ts",
      "1\t0\tadded.png",
      "1\t1\tlogo.png",
      "0\t1\tremoved.pdf",
      "1\t1\t",
      "old.png",
      "renamed.png",
      "1\t3\tfile-to-link.pdf",
      "3\t1\tlink-to-file.pdf",
      "4\t0\tregular.pdf",
      "1\t0\t:colon.ts",
      "",
    ].join("\0");

    expect(parseTurnDiffFilesFromNumstat(numstat)).toEqual([
      { path: ":colon.ts", additions: 1, deletions: 0 },
      { path: "added.png", additions: 1, deletions: 0 },
      { path: "file-to-link.pdf", additions: 0, deletions: 0 },
      { path: "link-to-file.pdf", additions: 0, deletions: 0 },
      { path: "logo.png", additions: 1, deletions: 1 },
      { path: "regular.pdf", additions: 0, deletions: 0 },
      { path: "removed.pdf", additions: 0, deletions: 1 },
      { path: "renamed.png", previousPath: "old.png", additions: 1, deletions: 1 },
    ]);
  });

  it("still treats a symlink as binary when numstat reports binary counts or any raw record is non-symlink", () => {
    const numstat = [
      ":120000 120000 cd7870c 2bfbccc M",
      "binary-count.png",
      ":100644 000000 332420f 0000000 D",
      "split-typechange.png",
      ":000000 120000 0000000 b53321a A",
      "split-typechange.png",
      "-\t-\tbinary-count.png",
      "1\t3\tsplit-typechange.png",
      "",
    ].join("\0");

    expect(parseTurnDiffFilesFromNumstat(numstat)).toEqual([
      { path: "binary-count.png", additions: 0, deletions: 0 },
      { path: "split-typechange.png", additions: 0, deletions: 0 },
    ]);
  });

  it("handles pure symlink renames, SHA-256 OIDs, and symlink filenames containing tabs or newlines", () => {
    const sha256Old = "a".repeat(64);
    const sha256New = "b".repeat(64);
    const numstat = [
      `:120000 120000 ${sha256Old} ${sha256New} M`,
      "tab\tname\nlogo.png",
      `:120000 120000 ${sha256Old} ${sha256Old} R100`,
      "pure-old.png",
      "pure-new.png",
      `:120000 120000 ${sha256Old} ${sha256New} R080`,
      "old\tlink\n1.pdf",
      "new\tlink\n2.pdf",
      "1\t1\ttab\tname\nlogo.png",
      "0\t0\t",
      "pure-old.png",
      "pure-new.png",
      "1\t1\t",
      "old\tlink\n1.pdf",
      "new\tlink\n2.pdf",
      "",
    ].join("\0");

    expect(parseTurnDiffFilesFromNumstat(numstat)).toEqual([
      {
        path: "new\tlink\n2.pdf",
        previousPath: "old\tlink\n1.pdf",
        additions: 1,
        deletions: 1,
      },
      { path: "pure-new.png", previousPath: "pure-old.png", additions: 0, deletions: 0 },
      { path: "tab\tname\nlogo.png", additions: 1, deletions: 1 },
    ]);
  });
});
