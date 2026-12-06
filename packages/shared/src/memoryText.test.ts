import { describe, expect, it } from "vite-plus/test";

import { findSecret, memoryNameFromText, stripInvisible } from "./memoryText.ts";

describe("stripInvisible", () => {
  it.each([
    ["zero-width space", "a​b", "ab"],
    ["bidi override", "safe‮evil", "safeevil"],
    ["bidi isolate", "x⁦y⁩z", "xyz"],
    ["tag characters", "ok\u{E0049}\u{E0047}\u{E004E}", "ok"],
    ["BOM", "﻿text", "text"],
    ["C1 control", "a\u0085b", "ab"],
    ["CRLF", "a\r\nb\rc", "a\nb\nc"],
    ["keeps tab, newline and accents", "café\tbar\nnaïve 日本", "café\tbar\nnaïve 日本"],
  ])("%s", (_name, input, expected) => {
    expect(stripInvisible(input)).toBe(expected);
  });
});

describe("findSecret", () => {
  it.each([
    ["-----BEGIN OPENSSH PRIVATE KEY-----\nabc", "a private key"],
    ["key AKIAIOSFODNN7EXAMPLE here", "an AWS access key"],
    [`token ghp_${"a".repeat(36)}`, "a GitHub token"],
    ["glpat-abcdefghij0123456789", "a GitLab token"],
    ["xoxb-1234567890-abcdef", "a Slack token"],
    [`sk-ant-api03-${"x".repeat(40)}`, "an Anthropic key"],
    [`sk-proj-${"Ab1".repeat(12)}`, "an OpenAI key"],
    [`AIza${"B".repeat(35)}`, "a Google API key"],
    ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N", "a JSON Web Token"],
    ["https://user:hunter2pass@example.com/repo", "a credential in a URL"],
    ["API_KEY=abcd1234efgh5678", "a password or key assignment"],
    ['"password": "Tr0ub4dor&3xyz"', "a password or key assignment"],
  ])("finds %s", (text, label) => {
    expect(findSecret(text)).toBe(label);
  });

  it.each([
    "The password field must be at least 12 characters.",
    "Set api_key in settings.json, read from Bitwarden.",
    "secret: see the env: GitLab item",
    "Run `vp run check:changed` before pushing.",
    "Commit 5d6da97075c fixed it.",
    "https://github.com/aislopware/onicode/pull/966",
    "token=${GITHUB_TOKEN}",
  ])("ignores %s", (text) => {
    expect(findSecret(text)).toBeUndefined();
  });
});

describe("memoryNameFromText", () => {
  it.each([
    ["Review model", "review-model"],
    ["  Café: naïve résumé!  ", "cafe-naive-resume"],
    ["日本", undefined],
    ["a".repeat(80), "a".repeat(64)],
  ])("%s", (input, expected) => {
    expect(memoryNameFromText(input)).toBe(expected);
  });
});
