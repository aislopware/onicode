import { describe, expect, it } from "vite-plus/test";

import { childProcessEnv, shouldExcludeChildProcessEnvKey } from "./childProcessEnv.ts";

describe("childProcessEnv", () => {
  it("drops Onicode, Vite and multiplexer keys in any case, as Windows keys can be", () => {
    for (const key of [
      "ONICODE_PORT",
      "onicode_home",
      "Vite_Dev_Server_Url",
      "TMUX",
      "tmux_pane",
    ]) {
      expect(shouldExcludeChildProcessEnvKey(key), key).toBe(true);
    }
    for (const key of ["PATH", "Path", "HOME", "ONICODEX", "TMUXINATOR_CONFIG", "PORTAL"]) {
      expect(shouldExcludeChildProcessEnvKey(key), key).toBe(false);
    }
  });

  it("keeps the rest, drops unset values and scrubs an AppImage's mount", () => {
    expect(
      childProcessEnv({
        PATH: "/tmp/.mount_oni/usr/bin:/usr/bin",
        APPDIR: "/tmp/.mount_oni",
        APPIMAGE: "/home/u/Onicode.AppImage",
        ONICODE_THREAD_ID: "t",
        HOME: "/home/u",
        EMPTY: undefined,
      }),
    ).toEqual({ PATH: "/usr/bin", HOME: "/home/u" });
  });
});
