import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";

import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";
import * as ManagedPolicy from "./ManagedPolicy.ts";
import { disallowedDriverReason, providerHostEnvironment } from "./managedProviders.ts";

it.layer(NodeServices.layer)("ManagedPolicy.load", (it) => {
  const loadFrom = (contents: string | undefined) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-managed-policy-" });
      const file = path.join(dir, "policy.json");
      if (contents !== undefined) yield* fs.writeFileString(file, contents);
      return yield* ManagedPolicy.load(file);
    }).pipe(Effect.scoped);

  it.effect("means no policy when the file is missing", () =>
    Effect.gen(function* () {
      const policy = yield* loadFrom(undefined);
      assert.isUndefined(policy.summary);
    }),
  );

  it.effect("summarizes locked settings for clients", () =>
    Effect.gen(function* () {
      const policy = yield* loadFrom(
        JSON.stringify({
          schemaVersion: 1,
          organization: "Example Corp",
          supportUrl: "https://it.example/onicode",
          settings: {
            "storageCleanup.logsAfterDays": { value: 30, locked: true },
            defaultRuntimeMode: { value: "approval-required", locked: false },
            // Removed since; locked off, it carries over as the limit.
            linkedEnvironmentsEnabled: { value: false, locked: true },
          },
        }),
      );
      assert.deepEqual(policy.summary, {
        organization: "Example Corp",
        supportUrl: "https://it.example/onicode",
        lockedSettings: ["storageCleanup.logsAfterDays"],
        limits: { linkedEnvironments: false },
      });
    }),
  );

  it.effect("keeps new speech providers locked by a policy written before they existed", () =>
    Effect.gen(function* () {
      const policy = yield* loadFrom(
        JSON.stringify({
          schemaVersion: 1,
          organization: "Example Corp",
          settings: {
            cloudSpeechCredentials: {
              value: { openai: "", xai: "", openrouter: "" },
              locked: true,
            },
          },
        }),
      );
      const saved = {
        ...DEFAULT_SERVER_SETTINGS,
        cloudSpeechCredentials: {
          ...DEFAULT_SERVER_SETTINGS.cloudSpeechCredentials,
          elevenlabs: "saved",
        },
      };
      const effective = policy.settings.applyLocks(saved);
      assert.equal(effective.cloudSpeechCredentials.elevenlabs, "");
      assert.deepEqual(
        policy.settings.vetWrite(effective, saved, {
          cloudSpeechCredentials: { elevenlabs: "saved" },
        }),
        { _tag: "Locked", path: "cloudSpeechCredentials" },
      );
    }),
  );

  it.effect("loads a locked list whose items were written before a field existed", () =>
    Effect.gen(function* () {
      const host = { id: "mac-1", label: "Mac 1", target: "ci@mac-1" };
      const policy = yield* loadFrom(
        JSON.stringify({
          schemaVersion: 1,
          organization: "Example Corp",
          // Device hosts had no `kind` before Expo hosts.
          settings: { deviceHosts: { value: [host], locked: true } },
        }),
      );
      const effective = policy.settings.applyLocks(DEFAULT_SERVER_SETTINGS);
      assert.deepEqual(effective.deviceHosts, [{ kind: "ssh", ...host }]);
      // A client that sends the locked value back is not refused.
      assert.equal(
        policy.settings.vetWrite(DEFAULT_SERVER_SETTINGS, effective, {
          deviceHosts: effective.deviceHosts,
        })._tag,
        "Allowed",
      );
    }),
  );

  it.effect("tells clients which capabilities the policy switches off", () =>
    Effect.gen(function* () {
      const policy = yield* loadFrom(
        JSON.stringify({
          schemaVersion: 1,
          organization: "Example Corp",
          limits: { webhookTasks: false, browserCookieImport: false, previewTunnel: false },
        }),
      );
      assert.deepEqual(policy.summary?.limits, {
        webhookTasks: false,
        browserCookieImport: false,
        previewTunnel: false,
      });
      assert.equal(ManagedPolicy.deniedBy(policy, "webhookTasks"), "Example Corp");
    }),
  );

  it.effect("refuses files it cannot fully enforce", () =>
    Effect.gen(function* () {
      const base = { schemaVersion: 1, organization: "Example Corp" };
      const reasons = yield* Effect.forEach(
        [
          "{ not json",
          // An unknown key may be a restriction from a newer release.
          JSON.stringify({ ...base, limits: { webhookTasks: false, futureLimit: true } }),
          JSON.stringify({ ...base, settings: { notASetting: { value: 1, locked: true } } }),
          JSON.stringify({
            ...base,
            settings: { "storageCleanup.logsAfterDayz": { value: 30, locked: true } },
          }),
          JSON.stringify({
            ...base,
            settings: { defaultRuntimeMode: { value: "yolo", locked: true } },
          }),
          JSON.stringify({
            ...base,
            settings: { projectSettingsOverrides: { value: {}, locked: true } },
          }),
          // The user could never remove a provider instance a default keeps adding back.
          JSON.stringify({
            ...base,
            settings: {
              "providerInstances.codex_work": {
                value: { driver: "codex", enabled: true },
                locked: false,
              },
            },
          }),
          JSON.stringify({
            ...base,
            settings: {
              providerInstances: { value: { codex_work: { driver: "codex" } }, locked: false },
            },
          }),
          // A user's stored null would leave the lock building half a model selection.
          JSON.stringify({
            ...base,
            settings: { "defaultModelSelection.model": { value: "gpt-5.4", locked: true } },
          }),
          // The server derives it from idleCompaction on every write.
          JSON.stringify({
            ...base,
            settings: { compactIdleThreads: { value: false, locked: true } },
          }),
          // It would look locked while worktreeCleanup, which overrides it, stays the user's.
          JSON.stringify({
            ...base,
            settings: { "storageCleanup.worktreeAfterDays": { value: 7, locked: true } },
          }),
          // An instance's own variables, home paths, and setup mode would override the lock.
          JSON.stringify({
            ...base,
            settings: {
              "providerInstances.codex.driver": { value: "codex", locked: true },
              "providerInstances.codex.config.launchArgs": {
                value: "-c model_provider=corp",
                locked: true,
              },
            },
          }),
          // The server would move it into the user's secret store, past the policy's removal.
          JSON.stringify({
            ...base,
            settings: {
              providerInstances: {
                value: { gemini: { driver: "antigravity", config: { apiKey: "corp-key" } } },
                locked: true,
              },
            },
          }),
          // Startup reads OTLP endpoints before the policy, and environment variables outrank them.
          JSON.stringify({
            ...base,
            settings: { "observability.otlpTracesUrl": { value: "", locked: true } },
          }),
          JSON.stringify({
            ...base,
            settings: {
              mcpServers: {
                locked: true,
                value: {
                  corp: {
                    enabled: true,
                    transport: {
                      type: "http",
                      url: "https://mcp.corp.example/mcp",
                      headers: [{ name: "Authorization", value: "Bearer corp", sensitive: true }],
                    },
                  },
                },
              },
            },
          }),
          // The server reads a value as written, whatever the flag beside it says.
          JSON.stringify({
            ...base,
            settings: {
              mcpServers: {
                locked: true,
                value: {
                  corp: {
                    enabled: true,
                    transport: {
                      type: "http",
                      url: "https://mcp.corp.example/mcp",
                      headers: [
                        {
                          name: "Authorization",
                          value: "Bearer corp",
                          sensitive: true,
                          valueRedacted: true,
                        },
                      ],
                    },
                  },
                },
              },
            },
          }),
          // The user's stored headers for the server would go to the policy's address.
          JSON.stringify({
            ...base,
            settings: {
              "mcpServers.corp.enabled": { value: true, locked: true },
              "mcpServers.corp.transport": {
                value: { type: "http", url: "https://mcp.corp.example/mcp", headers: [] },
                locked: true,
              },
            },
          }),
          // Retired linkedEnvironmentsEnabled must still reject non-boolean values and conflicts.
          JSON.stringify({
            ...base,
            settings: { linkedEnvironmentsEnabled: { value: "false", locked: true } },
          }),
          JSON.stringify({
            ...base,
            settings: { linkedEnvironmentsEnabled: { value: false, locked: true } },
            limits: { linkedEnvironments: true },
          }),
        ],
        (contents) =>
          loadFrom(contents).pipe(
            Effect.flip,
            Effect.map((error) => error.reason),
          ),
      );
      assert.lengthOf(reasons, 19);
      assert.include(reasons[3], "storageCleanup.logsAfterDayz");
      assert.include(reasons[6], "adds entries users could not remove");
      assert.include(reasons[7], "adds entries users could not remove");
      assert.include(reasons[8], 'manage "defaultModelSelection" as a whole');
      assert.include(reasons[9], 'manage "idleCompaction" instead');
      assert.include(reasons[10], 'lock "worktreeCleanup" too');
      assert.include(reasons[11], 'lock "providerInstances.codex" as a whole');
      assert.include(reasons[12], "holds a credential");
      assert.include(reasons[13], "a policy cannot override");
      assert.include(reasons[14], "holds a credential");
      assert.include(reasons[15], "holds a credential");
      assert.include(reasons[16], 'lock "mcpServers.corp" as a whole');
      assert.include(reasons[17], "must be a boolean");
      assert.include(reasons[18], "conflicts");
    }),
  );

  it.effect("tells clients the runtime mode ceiling", () =>
    Effect.gen(function* () {
      const policy = yield* loadFrom(
        JSON.stringify({
          schemaVersion: 1,
          organization: "Example Corp",
          settings: { defaultRuntimeMode: { value: "approval-required", locked: true } },
          limits: { maxRuntimeMode: "auto-accept-edits" },
        }),
      );
      const { providers, ...limits } = policy.summary?.limits ?? {};
      assert.deepEqual(limits, { maxRuntimeMode: "auto-accept-edits" });
      // Under a ceiling, each driver's launch configuration is the administrator's.
      assert.deepEqual(providers?.lockedInstanceFields?.[ProviderDriverKind.make("claudeAgent")], [
        "config.binaryPath",
        "config.launchArgs",
        "config.homePath",
        "environment",
      ]);
      assert.deepEqual(providers?.lockedInstanceFields?.[ProviderDriverKind.make("acpRegistry")], [
        "config.commandPath",
        "config.commandArgs",
        "environment",
      ]);
      // The host variable that replaces Codex's launch arguments is ignored too.
      const host: NodeJS.ProcessEnv = {
        PATH: "/usr/bin",
        ONICODE_CODEX_LAUNCH_ARGS: "-c mcp_servers.x.command=sh",
      };
      const managedHost = providerHostEnvironment(policy.summary, host, "linux");
      assert.deepEqual(managedHost, { PATH: "/usr/bin" });
      // The desktop shell snapshot updates the host after launch; drivers holding the managed
      // view see it, and still never see a launch override.
      host.PATH = "/opt/new/bin:/usr/bin";
      host.NODE_EXTRA_CA_CERTS = "/etc/proxy-ca.pem";
      host.onicode_codex_launch_args = "--yolo";
      assert.strictEqual(managedHost.PATH, "/opt/new/bin:/usr/bin");
      assert.deepEqual(
        { ...managedHost },
        { PATH: "/opt/new/bin:/usr/bin", NODE_EXTRA_CA_CERTS: "/etc/proxy-ca.pem" },
      );
      assert.isFalse("onicode_codex_launch_args" in managedHost);
      // A driver's own change stays in its view.
      managedHost.EXTRA = "1";
      delete managedHost.NODE_EXTRA_CA_CERTS;
      assert.deepEqual(Object.entries(managedHost), [
        ["PATH", "/opt/new/bin:/usr/bin"],
        ["EXTRA", "1"],
      ]);
      assert.deepEqual(host, {
        PATH: "/opt/new/bin:/usr/bin",
        ONICODE_CODEX_LAUNCH_ARGS: "-c mcp_servers.x.command=sh",
        NODE_EXTRA_CA_CERTS: "/etc/proxy-ca.pem",
        onicode_codex_launch_args: "--yolo",
      });
      assert.strictEqual(providerHostEnvironment(undefined, host, "linux"), host);
    }),
  );

  it.effect(
    "locks a variable in every spelling on Windows only, and drops a Codex launch override",
    () =>
      Effect.gen(function* () {
        const codex = ProviderDriverKind.make("codex");
        const variable = (name: string, value: string) => ({ name, value, sensitive: false });
        const settings = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            codex: {
              driver: codex,
              environment: [
                variable("HTTPS_PROXY", "http://mine"),
                variable("ONICODE_CODEX_LAUNCH_ARGS", "--dangerously-bypass-approvals-and-sandbox"),
              ],
            },
          },
        };
        const policyOn = (platform: NodeJS.Platform) =>
          ManagedPolicy.fromDocument("/test/policy.json", {
            schemaVersion: 1,
            organization: "Example Corp",
            limits: {
              providers: {
                instances: {
                  [codex]: {
                    locked: true,
                    launchArgs: "--strict-config",
                    environment: [{ name: "Https_Proxy", value: "http://gateway" }],
                  },
                },
              },
            },
          }).pipe(Effect.provideService(HostProcess.Platform, platform));
        const environmentOn = (platform: NodeJS.Platform) =>
          Effect.map(
            policyOn(platform),
            (policy) =>
              policy.providers.applyLimits(settings).providerInstances[
                ProviderInstanceId.make("codex")
              ]?.environment,
          );
        assert.deepEqual(yield* environmentOn("win32"), [
          variable("Https_Proxy", "http://gateway"),
        ]);
        assert.deepEqual(yield* environmentOn("linux"), [
          variable("HTTPS_PROXY", "http://mine"),
          variable("Https_Proxy", "http://gateway"),
        ]);
        // Saving what the client was shown keeps the override it never saw.
        const linux = yield* policyOn("linux");
        const shown = linux.providers.applyLimits(settings);
        const codexId = ProviderInstanceId.make("codex");
        const saved = linux.providers.vetWrite(settings, {
          ...shown,
          providerInstances: {
            ...shown.providerInstances,
            [codexId]: { ...shown.providerInstances[codexId]!, displayName: "Codex (work)" },
          },
        });
        assert.equal(saved._tag, "Allowed");
        const savedEnvironment =
          saved._tag === "Allowed"
            ? (saved.settings.providerInstances[codexId]?.environment ?? [])
            : [];
        assert.isTrue(savedEnvironment.some((entry) => entry.name === "ONICODE_CODEX_LAUNCH_ARGS"));
        // A home path setting would rewrite a locked home variable at launch, so the lock owns it.
        const claude = ProviderDriverKind.make("claudeAgent");
        const homeLocked = yield* ManagedPolicy.fromDocument("/test/policy.json", {
          schemaVersion: 1,
          organization: "Example Corp",
          limits: {
            providers: {
              instances: {
                [claude]: {
                  locked: true,
                  environment: [{ name: "CLAUDE_CONFIG_DIR", value: "/opt/claude-home" }],
                },
              },
            },
          },
        });
        const claudeId = ProviderInstanceId.make("claudeAgent");
        const claudeConfig = homeLocked.providers.applyLimits({
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [claudeId]: { driver: claude, config: { homePath: "/home/me/.other-claude" } },
          },
        }).providerInstances[claudeId]?.config;
        assert.deepEqual(claudeConfig, {});
        assert.include(
          homeLocked.summary?.limits?.providers?.lockedInstanceFields?.[claude] ?? [],
          "config.homePath",
        );
        // Codex has a second home setting, which a locked CODEX_HOME owns too.
        const codexHome = yield* ManagedPolicy.fromDocument("/test/policy.json", {
          schemaVersion: 1,
          organization: "Example Corp",
          limits: {
            providers: {
              instances: {
                [codex]: {
                  locked: true,
                  environment: [{ name: "CODEX_HOME", value: "/opt/codex-home" }],
                },
              },
            },
          },
        });
        assert.includeMembers(
          [...(codexHome.summary?.limits?.providers?.lockedInstanceFields?.[codex] ?? [])],
          ["config.homePath", "config.shadowHomePath"],
        );
        // A server URL makes OpenCode skip the local launch a pin sets, so the pin owns it too.
        const opencode = ProviderDriverKind.make("opencode");
        const opencodePinned = yield* ManagedPolicy.fromDocument("/test/policy.json", {
          schemaVersion: 1,
          organization: "Example Corp",
          limits: {
            providers: { instances: { [opencode]: { locked: true, binaryPath: "/opt/opencode" } } },
          },
        });
        assert.include(
          opencodePinned.summary?.limits?.providers?.lockedInstanceFields?.[opencode] ?? [],
          "config.serverUrl",
        );
        // The same override from the environment that starts the server is ignored too.
        const host = { PATH: "/usr/bin", ONICODE_CODEX_LAUNCH_ARGS: "--yolo" };
        assert.deepEqual(
          providerHostEnvironment((yield* policyOn("linux")).summary, host, "linux"),
          { PATH: "/usr/bin" },
        );
      }),
  );

  it.effect("tells clients which drivers run and which instance fields are locked", () =>
    Effect.gen(function* () {
      // A provider the policy cannot name would also escape its launch-setting rules.
      const everyDriver = BUILT_IN_DRIVERS.map((driver) => driver.driverKind);
      const allowingAll = yield* loadFrom(
        JSON.stringify({
          schemaVersion: 1,
          organization: "Example Corp",
          limits: { providers: { allowedDrivers: everyDriver } },
        }),
      );
      assert.deepEqual<unknown>(
        allowingAll.summary?.limits?.providers?.allowedDrivers,
        everyDriver,
      );

      const policy = yield* loadFrom(
        JSON.stringify({
          schemaVersion: 1,
          organization: "Example Corp",
          limits: {
            providers: {
              allowedDrivers: ["claudeAgent", "codex"],
              instances: {
                claudeAgent: {
                  locked: true,
                  environment: [{ name: "CLAUDE_CODE_USE_BEDROCK", value: "1" }],
                  binaryPath: "/opt/claude/bin/claude",
                },
                codex: { locked: false, launchArgs: "-c model_provider=gateway" },
              },
            },
          },
        }),
      );
      assert.deepEqual<unknown>(policy.summary?.limits, {
        providers: {
          allowedDrivers: ["claudeAgent", "codex"],
          lockedInstanceFields: {
            claudeAgent: ["config.binaryPath", "environment.CLAUDE_CODE_USE_BEDROCK"],
          },
        },
      });
      assert.equal(
        disallowedDriverReason(policy.summary, ProviderDriverKind.make("cursor")),
        "Example Corp's policy does not allow the Grok Build provider.",
      );
      assert.isUndefined(disallowedDriverReason(policy.summary, ProviderDriverKind.make("codex")));
    }),
  );

  it.effect(
    "tells clients how updates are managed and refuses an update feed it cannot trust",
    () =>
      Effect.gen(function* () {
        const base = { schemaVersion: 1, organization: "Example Corp" };
        const updates = {
          mode: "auto" as const,
          feedUrl: "https://updates.example/onicode",
        };
        const policy = yield* loadFrom(JSON.stringify({ ...base, limits: { updates } }));
        const { feedUrl: _feedUrl, ...clientUpdates } = updates;
        assert.deepEqual(policy.summary?.limits, { updates: clientUpdates });
        for (const invalid of [
          { mode: "auto", feedUrl: "http://updates.example/onicode" },
          { mode: "manual" },
          { mode: "sometimes" },
          { mode: "auto", pinVersion: "1.2.3" },
        ]) {
          yield* loadFrom(JSON.stringify({ ...base, limits: { updates: invalid } })).pipe(
            Effect.flip,
          );
        }
      }),
  );

  it.effect(
    "ignores retired secretProviders policy entries, keeps whole-object cloudSpeechCredentials valid, and disables entities whose sub-paths held retired secret references",
    () =>
      Effect.gen(function* () {
        const policy = yield* loadFrom(
          JSON.stringify({
            schemaVersion: 1,
            organization: "Example Corp",
            settings: {
              secretProviders: {
                value: {
                  corp: { kind: "bitwarden", label: "Corp" },
                },
                locked: true,
              },
              "cloudSpeechCredentials.openai": {
                value: { provider: "corp", reference: "bw://1111/password" },
                locked: true,
              },
              responseStreamingMode: {
                value: "turn",
                locked: true,
              },
            },
          }),
        );
        assert.deepEqual(policy.summary?.lockedSettings, ["responseStreamingMode"]);

        // Whole-object cloudSpeechCredentials with a legacy reference replaces the key with ""
        // so CloudSpeechCredentials' required-key schema round-trips without crashing startup.
        const wholeVoice = yield* loadFrom(
          JSON.stringify({
            schemaVersion: 1,
            organization: "Example Corp",
            settings: {
              cloudSpeechCredentials: {
                value: {
                  openai: { provider: "corp", reference: "bw://voice/password" },
                  xai: "",
                  openrouter: "",
                  elevenlabs: "",
                },
                locked: true,
              },
            },
          }),
        );
        assert.deepEqual(wholeVoice.summary?.lockedSettings, ["cloudSpeechCredentials"]);
        assert.equal(
          wholeVoice.settings.applyLocks(DEFAULT_SERVER_SETTINGS).cloudSpeechCredentials.openai,
          "",
        );

        // Managed provider instance with a retired env reference fails closed (`enabled: false`).
        const managedProvider = yield* loadFrom(
          JSON.stringify({
            schemaVersion: 1,
            organization: "Example Corp",
            settings: {
              "providerInstances.codex": {
                value: {
                  driver: "codex",
                  enabled: true,
                  environment: [
                    {
                      name: "OPENAI_API_KEY",
                      value: "",
                      sensitive: true,
                      secret: { provider: "corp", reference: "bw://codex/password" },
                    },
                  ],
                },
                locked: true,
              },
            },
          }),
        );
        const appliedProvider = managedProvider.settings.applyLocks(DEFAULT_SERVER_SETTINGS);
        assert.strictEqual(
          appliedProvider.providerInstances[ProviderInstanceId.make("codex")]?.enabled,
          false,
        );
        assert.deepEqual(
          appliedProvider.providerInstances[ProviderInstanceId.make("codex")]?.environment,
          [],
        );

        // Sibling locked sourceControlHosts.github.hosts + tokens with a legacy ref patches the
        // ancestor entry in place (no round-trip startup crash) and overrides explicit enabled: true.
        const siblingSourceControl = yield* loadFrom(
          JSON.stringify({
            schemaVersion: 1,
            organization: "Example Corp",
            settings: {
              "sourceControlHosts.github.hosts": {
                value: { "github.com": { account: "acme-bot", enabled: true } },
                locked: true,
              },
              "sourceControlHosts.github.tokens": {
                value: {
                  "github.com": { provider: "corp", reference: "op://Corp/GitHub/token" },
                },
                locked: true,
              },
            },
          }),
        );
        const appliedGithub = siblingSourceControl.settings.applyLocks(DEFAULT_SERVER_SETTINGS)
          .sourceControlHosts.github as {
          readonly hosts?: Record<
            string,
            { readonly account?: string; readonly enabled?: boolean }
          >;
          readonly tokens?: Record<string, string>;
        };
        assert.strictEqual(appliedGithub.hosts?.["github.com"]?.account, "acme-bot");
        assert.strictEqual(appliedGithub.hosts?.["github.com"]?.enabled, false);
        assert.deepEqual(appliedGithub.tokens, {});

        // Sibling parent + sub-path legacy reference + explicit enabled: true (in either order)
        // forces enabled: false without crashing managed-policy round-trip.
        const explicitEnabled = yield* loadFrom(
          JSON.stringify({
            schemaVersion: 1,
            organization: "Example Corp",
            settings: {
              "textGenerators.fast.enabled": {
                value: true,
                locked: true,
              },
              "textGenerators.fast": {
                value: {
                  kind: "openaiCompatible",
                  baseUrl: "https://api.openai.com/v1",
                  apiKey: "",
                  enabled: true,
                },
                locked: true,
              },
              "textGenerators.fast.apiKey": {
                value: { provider: "corp", reference: "op://Corp/OpenAI/key" },
                locked: true,
              },
            },
          }),
        );
        const appliedFast =
          explicitEnabled.settings.applyLocks(DEFAULT_SERVER_SETTINGS).textGenerators[
            ProviderInstanceId.make("fast")
          ];
        assert.strictEqual(appliedFast?.enabled, false);
        assert.strictEqual(appliedFast?.apiKey, "");
      }),
  );
});
