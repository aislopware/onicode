import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import {
  AuthOrchestrationOperateScope,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@onicode/contracts";
import { mFallback } from "gt-react-native";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { MessageResolver } from "../../i18n/messages";
import {
  canMaintainEnvironment,
  environmentProviderAction,
  findEnvironmentUpdate,
} from "./environment-maintenance";

afterEach(() => vi.unstubAllGlobals());

describe("environment maintenance access", () => {
  it("requires a connected authenticated session with operate permission", () => {
    const session = {
      authenticated: true,
      auth: {
        policy: "remote-reachable" as const,
        bootstrapMethods: [],
      },
      scopes: [AuthOrchestrationOperateScope],
    };
    expect(canMaintainEnvironment(session, true)).toBe(true);
    expect(canMaintainEnvironment(session, false)).toBe(false);
    expect(canMaintainEnvironment({ ...session, authenticated: false }, true)).toBe(false);
    expect(canMaintainEnvironment({ ...session, scopes: [] }, true)).toBe(false);
    const { scopes: _, ...legacy } = session;
    expect(canMaintainEnvironment(legacy, true)).toBe(false);
    expect(canMaintainEnvironment(null, true)).toBe(false);
  });

  it.each([
    { permissions: ["environment:maintain"], expected: true },
    { permissions: ["providers:manage"], expected: false },
    { permissions: [], expected: false },
  ] as const)(
    "honors exact permissions over legacy scopes: $permissions",
    ({ permissions, expected }) => {
      expect(
        canMaintainEnvironment(
          {
            authenticated: true,
            auth: {
              policy: "remote-reachable",
              bootstrapMethods: [],
              serverUpdateScope: "environment:maintain",
            },
            scopes: ["orchestration:operate"],
            permissions,
          },
          true,
        ),
      ).toBe(expected);
    },
  );
});

describe("environment provider actions", () => {
  const advisory = {
    status: "behind_latest" as const,
    currentVersion: "0.1.0",
    latestVersion: "0.2.0",
    updateCommand: "npm install -g @openai/codex@latest",
    canUpdate: true,
    checkedAt: "2026-08-23T00:00:00.000Z",
    message: null,
  };
  const provider: ServerProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "0.1.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-08-23T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    versionAdvisory: advisory,
  };
  // The launcher installed without its platform package, so it cannot report a version.
  const broken: ServerProvider = {
    ...provider,
    version: null,
    status: "error",
    message: "Codex app-server provider probe failed: Missing optional dependency @openai/codex-x.",
    versionAdvisory: { ...advisory, status: "unknown", currentVersion: null, latestVersion: null },
  };

  it("offers an update when behind, and a reinstall for an install that cannot start", () => {
    expect(environmentProviderAction(provider)).toBe("update");
    expect(environmentProviderAction(broken)).toBe("reinstall");
    expect(environmentProviderAction({ ...broken, message: "spawn codex EACCES" })).toBeNull();
    const current = { ...provider, versionAdvisory: { ...advisory, status: "current" as const } };
    expect(environmentProviderAction(current)).toBeNull();
    for (const status of ["queued", "running"] as const) {
      const updateState = {
        status,
        startedAt: null,
        finishedAt: null,
        message: null,
        output: null,
      };
      expect(environmentProviderAction({ ...provider, updateState })).toBeNull();
      expect(environmentProviderAction({ ...broken, updateState })).toBeNull();
    }
  });
});

describe("environment release checks", () => {
  const signal = new AbortController().signal;

  it("offers the latest release when it is newer than the host", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url === "https://github.com/aislopware/onicode/releases/latest"
          ? Response.json({ tag_name: "v1.0.1" })
          : new Response(null, { status: 403 }),
      ),
    );
    expect(await findEnvironmentUpdate("1.0.0", signal)).toBe("1.0.1");
    expect(await findEnvironmentUpdate("1.0.1", signal)).toBeNull();
  });

  it("reports failed checks instead of claiming the server is current", async () => {
    for (const status of [403, 429]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status })));
      await expect(findEnvironmentUpdate("1.0.0", signal)).rejects.toThrow(String(status));
    }
    // Brackets show the failure is resolved where it is shown, so it follows a language switch.
    const resolve = ((message, options) => `[${mFallback(message, options)}]`) as MessageResolver;
    const failure = await findEnvironmentUpdate("1.0.0", signal).catch((error: unknown) => error);
    expect(errorDisplayMessage(failure, resolve)).toBe(
      "[Could not check releases (429). Try again.]",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ tag_name: "desktop-preview" })),
    );
    await expect(findEnvironmentUpdate("1.0.0", signal)).rejects.toThrow("No release");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: "invalid" })));
    await expect(findEnvironmentUpdate("1.0.0", signal)).rejects.toThrow();
  });
});
