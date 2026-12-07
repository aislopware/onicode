import { describe, expect, it } from "vite-plus/test";

import { isPluginGitUrl } from "./PluginFetch.ts";

describe("isPluginGitUrl", () => {
  it.each([
    ["https://github.com/acme/kit.git", true],
    ["ssh://git@github.com/acme/kit.git", true],
    ["git@github.com:acme/kit.git", true],
    ["http://github.com/acme/kit.git", false],
    ["file:///tmp/kit", false],
    ["/tmp/kit", false],
    ["ext::sh -c touch% /tmp/pwned", false],
    ["https://github.com/acme/kit.git::x", false],
    ["-uhttps://github.com/acme/kit", false],
    ["git@github.com://acme/kit", false],
  ])("%s → %s", (url, allowed) => {
    expect(isPluginGitUrl(url)).toBe(allowed);
  });
});
