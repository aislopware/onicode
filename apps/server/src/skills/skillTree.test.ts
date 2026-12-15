import { describe, expect, it } from "vite-plus/test";

import { classifySkillSource, sanitizeWarningMessage } from "./SkillFetcher.ts";
import {
  buildSkillManifest,
  canonicalTreeManifestHash,
  diffSkillTrees,
  nameSkillTree,
  skillSlugFor,
  skillTreeHash,
  validatePortableTreePaths,
} from "./skillTree.ts";

const file = (path: string, text: string) => ({ path, bytes: new TextEncoder().encode(text) });
const text = (files: ReturnType<typeof nameSkillTree>, path: string) =>
  new TextDecoder().decode(files.find((entry) => entry.path === path)?.bytes);

describe("skillSlugFor", () => {
  it.each([
    ["Code Review", "code-review"],
    ["  _lint__", "lint"],
    ["日本語", "skill"],
    ["a".repeat(80), "a".repeat(64)],
  ])("%s → %s", (name, slug) => {
    expect(skillSlugFor(name)).toBe(slug);
  });
});

describe("nameSkillTree", () => {
  it("sets SKILL.md's name to the folder and keeps everything else", () => {
    const files = [
      file("SKILL.md", "---\nname: Code Review # theirs\ndescription: Reviews.\n---\n\n# Body\n"),
      file("notes.md", "name: untouched"),
    ];
    const named = nameSkillTree(files, "code-review");
    expect(text(named, "SKILL.md")).toBe(
      "---\nname: code-review # theirs\ndescription: Reviews.\n---\n\n# Body\n",
    );
    expect(named[1]).toBe(files[1]);
    expect(nameSkillTree(named, "code-review")[0]).toBe(named[0]);
    const broken = [file("SKILL.md", "---\nname: [unclosed\n---\n")];
    expect(nameSkillTree(broken, "x")[0]).toBe(broken[0]);
    const scalar = [file("SKILL.md", "---\nhello\n---\n")];
    expect(nameSkillTree(scalar, "x")[0]).toBe(scalar[0]);
    expect(text(nameSkillTree([file("skill.md", "---\nname: A\n---\n")], "a"), "skill.md")).toBe(
      "---\nname: a\n---\n",
    );
  });
});

describe("diffSkillTrees", () => {
  it("reports added, removed and changed files, with no text diff for binaries", () => {
    const changes = diffSkillTrees(
      [file("SKILL.md", "one\n"), file("old.md", "gone\n"), file("same.md", "same\n")],
      [
        file("SKILL.md", "two\n"),
        file("same.md", "same\n"),
        { path: "logo.png", bytes: new Uint8Array([137, 80, 0, 1]) },
      ],
    );
    expect(changes.map(({ path, status, binary }) => [path, status, binary])).toEqual([
      ["SKILL.md", "changed", undefined],
      ["logo.png", "added", true],
      ["old.md", "removed", undefined],
    ]);
    expect(changes[0]?.diff).toContain("-one\n+two");
    expect(changes[1]?.diff).toBeUndefined();
  });
});

describe("classifySkillSource", () => {
  it("badges registry ids, git hosts and folders", () => {
    expect(
      classifySkillSource("acme/skills@review", {
        type: "github",
        url: "https://github.com/acme/skills.git",
        commit: "abc",
      } as Parameters<typeof classifySkillSource>[1]),
    ).toEqual({
      _tag: "registry",
      id: "acme/skills@review",
      url: "https://github.com/acme/skills.git",
      commit: "abc",
    });
    expect(
      classifySkillSource("https://gitlab.com/acme/skills", {
        type: "gitlab",
        url: "https://gitlab.com/acme/skills.git",
        ref: "main",
        subpath: "skills",
      } as Parameters<typeof classifySkillSource>[1]),
    ).toEqual({
      _tag: "git",
      url: "https://gitlab.com/acme/skills.git",
      ref: "main",
      subpath: "skills",
    });
    expect(
      classifySkillSource("/home/user/skills", {
        type: "local",
        url: "/home/user/skills",
      } as Parameters<typeof classifySkillSource>[1]),
    ).toEqual({ _tag: "local", path: "/home/user/skills" });
  });
});

describe("sanitizeWarningMessage", () => {
  it("strips userinfo, query parameters, and fragments from URLs in warnings", () => {
    expect(
      sanitizeWarningMessage(
        "Skipping Git submodule: https://user:pass@other.example/repo.git?token=secret#ref.",
      ),
    ).toBe("Skipping Git submodule: https://other.example/repo.git.");
    expect(
      sanitizeWarningMessage(
        "Skipping Git submodule: https://other.example/repo.git?token=prefix'SECRET_SUFFIX",
      ),
    ).toBe("Skipping Git submodule: https://other.example/repo.git");
    expect(sanitizeWarningMessage("Malformed https://[::1:bad?token=secret")).toBe(
      "Malformed <redacted-url>",
    );
    expect(sanitizeWarningMessage("Skipped /tmp/bad/SKILL.md — YAML parse error")).toBe(
      "Skipped /tmp/bad/SKILL.md — YAML parse error",
    );
  });
});

describe("canonicalTreeManifestHash & validatePortableTreePaths", () => {
  it("hashes canonically independent of input order and reflects exec bit", () => {
    const a = file("a.txt", "hello");
    const b = { ...file("bin/run.sh", "#!/bin/sh\necho hi\n"), executable: true };
    const hash1 = skillTreeHash([a, b]);
    const hash2 = skillTreeHash([b, a]);
    expect(hash1).toBe(hash2);
    expect(hash1).toBe(canonicalTreeManifestHash(buildSkillManifest([a, b])));
    const nonExecHash = skillTreeHash([a, file("bin/run.sh", "#!/bin/sh\necho hi\n")]);
    expect(nonExecHash).not.toBe(hash1);
  });

  it("rejects traversal, absolute paths, Windows reserved names, trailing dots/spaces, and case collisions", () => {
    expect(validatePortableTreePaths(["SKILL.md", "scripts/run.sh"])).toBeNull();
    expect(validatePortableTreePaths(["../escape.md"])).not.toBeNull();
    expect(validatePortableTreePaths(["/etc/passwd"])).not.toBeNull();
    expect(validatePortableTreePaths(["sub/CON.txt"])).not.toBeNull();
    expect(validatePortableTreePaths(["NUL"])).not.toBeNull();
    expect(validatePortableTreePaths(["COM1"])).not.toBeNull();
    expect(validatePortableTreePaths(["LPT9.md"])).not.toBeNull();
    expect(validatePortableTreePaths(["foo:bar"])).not.toBeNull();
    expect(validatePortableTreePaths(["trailing."])).not.toBeNull();
    expect(validatePortableTreePaths(["trailing "])).not.toBeNull();
    expect(validatePortableTreePaths(["SKILL.md", "skill.md"])).not.toBeNull();
    expect(validatePortableTreePaths(["dir", "dir/child.md"])).not.toBeNull();
  });
});
