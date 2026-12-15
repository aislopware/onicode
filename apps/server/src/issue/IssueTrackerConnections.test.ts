import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import {
  IssueTrackerKind,
  SecretProviderId,
  type ProjectId,
  type SecretReference,
} from "@onicode/contracts";
import * as SecretResolver from "@onicode/secret-provider-core/server/SecretResolver";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
  type StandaloneIssueTrackerApi,
} from "@onicode/source-control-core/server/IssueTracker";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as IssueTrackerConnections from "./IssueTrackerConnections.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

const LINEAR = IssueTrackerKind.make("linear");
const JIRA = IssueTrackerKind.make("jira");

function connectionsLayer(
  tracker: StandaloneIssueTrackerApi,
  resolver?: SecretResolver.SecretResolver["Service"],
) {
  const configLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "oni-issue-tracker-connections-test-",
  });
  return IssueTrackerConnections.layer.pipe(
    Layer.provideMerge(IssueTrackerBindings.layer),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        SqlitePersistence.layerMemory,
        configLayer,
        Layer.succeed(
          IssueTrackerRegistry.IssueTrackerRegistry,
          IssueTrackerRegistry.fromTrackers([tracker]),
        ),
        ...(resolver === undefined ? [] : [Layer.succeed(SecretResolver.SecretResolver, resolver)]),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
}

const unexpectedTrackerCall = (method: string) => () =>
  Effect.die(new Error(`Unexpected call to StandaloneIssueTrackerApi.${method}`));

const readSecrets = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const entries = yield* fileSystem.readDirectory(config.secretsDir);
  const decoder = new TextDecoder();
  const pairs = yield* Effect.forEach(
    entries.filter((entry) => entry.endsWith(".bin")).toSorted(),
    (entry) =>
      fileSystem
        .readFile(path.join(config.secretsDir, entry))
        .pipe(Effect.map((bytes) => [entry.slice(0, -4), decoder.decode(bytes)] as const)),
  );
  return Object.fromEntries(pairs);
});

describe("IssueTrackerConnections", () => {
  it.effect("keeps each account's key and bindings apart, and no key past its account", () => {
    const probing = Deferred.makeUnsafe<void>();
    const released = Deferred.makeUnsafe<void>();
    const tracker: StandaloneIssueTrackerApi = {
      kind: LINEAR,
      capabilities: {
        create: true,
        edit: true,
        comment: true,
        labels: true,
        assignees: true,
        reactions: false,
        templates: false,
        linkedPullRequests: true,
        events: true,
        search: true,
      },
      standalone: {
        tracker: LINEAR,
        displayName: "Linear",
        host: "linear.app",
        scopeNoun: "team",
        credential: { label: "API key", helpUrl: null },
      },
      getViewer: unexpectedTrackerCall("getViewer"),
      listIssues: unexpectedTrackerCall("listIssues"),
      getIssue: unexpectedTrackerCall("getIssue"),
      getComments: unexpectedTrackerCall("getComments"),
      parseIssueUrl: () => null,
      probeCredential: ({ token }) =>
        token === "bad"
          ? Effect.fail(
              new IssueTrackerError({
                tracker: LINEAR,
                operation: "viewer",
                reason: "unauthenticated",
                detail: "Linear refused the key.",
              }),
            )
          : Effect.as(
              token === "slow"
                ? Effect.andThen(Deferred.succeed(probing, undefined), Deferred.await(released))
                : Effect.void,
              { account: `user-${token}`, scopes: [] },
            ),
    };
    const layer = connectionsLayer(tracker);
    return Effect.gen(function* () {
      const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
      yield* connections.connect({ tracker: LINEAR, token: "work" });
      const { accountId } = yield* connections.connect({
        tracker: LINEAR,
        token: "home",
        addAccount: true,
      });

      // The first account keeps the name it was saved under before accounts existed.
      expect(yield* readSecrets).toEqual({
        "issue-tracker-bGluZWFy-token": "work",
        [`issue-tracker-bGluZWFy-account-${accountId}-token`]: "home",
      });
      yield* connections.bindProject({
        projectId: "work" as ProjectId,
        binding: { tracker: LINEAR, scope: "ENG" },
      });
      yield* connections.bindProject({
        projectId: "home" as ProjectId,
        binding: { tracker: LINEAR, accountId, scope: "ENG" },
      });
      // Older clients read `bindings` as the first account's, so the second one's are apart.
      expect(yield* connections.list).toMatchObject({
        accounts: [{ accountId, account: "user-home" }],
        bindings: { work: { tracker: LINEAR, scope: "ENG" } },
        accountBindings: { home: { tracker: LINEAR, accountId, scope: "ENG" } },
      });
      // An older client offers the added account's project as unbound; its unbind leaves it.
      yield* connections.bindProject({ projectId: "home" as ProjectId, binding: null });
      expect((yield* connections.list).accountBindings).toHaveProperty("home");
      // Nor does its bind replace it with the first account's; a bind that names it does.
      expect(
        yield* Effect.flip(
          connections.bindProject({
            projectId: "home" as ProjectId,
            binding: { tracker: LINEAR, scope: "ENG" },
          }),
        ),
      ).toMatchObject({
        detail: "This project is bound with another account. Update Onicode to change it.",
      });
      expect((yield* connections.list).accountBindings).toMatchObject({ home: { accountId } });
      yield* connections.bindProject({
        projectId: "moved" as ProjectId,
        binding: { tracker: LINEAR, accountId, scope: "ENG" },
      });
      yield* connections.bindProject({
        projectId: "moved" as ProjectId,
        binding: { tracker: LINEAR, scope: "ENG" },
        ...(accountId === undefined ? {} : { accountId }),
      });
      expect((yield* connections.list).bindings).toHaveProperty("moved");
      yield* Effect.flip(connections.connect({ tracker: LINEAR, token: "bad", addAccount: true }));
      expect(
        yield* Effect.flip(
          connections.connect({ tracker: LINEAR, token: "home", addAccount: true }),
        ),
      ).toMatchObject({ detail: "This credential is already connected as another account." });
      expect(Object.keys(yield* readSecrets)).toHaveLength(2);

      // A removal does not wait on a replacement key's probe, and the replacement then finds its
      // account gone instead of storing a key for it.
      const replacing = yield* connections
        .connect({ tracker: LINEAR, accountId, token: "slow" })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(probing);
      yield* connections.connect({ tracker: LINEAR, accountId, token: null });
      yield* Deferred.succeed(released, undefined);
      expect(yield* Effect.flip(Fiber.join(replacing))).toMatchObject({
        detail: "This account is not saved on the server.",
      });
      expect(Object.keys(yield* readSecrets)).toEqual(["issue-tracker-bGluZWFy-token"]);
      const after = yield* connections.list;
      expect([after.accounts, after.accountBindings]).toEqual([[], {}]);
      expect(
        yield* Effect.flip(
          connections.bindProject({
            projectId: "home" as ProjectId,
            binding: { tracker: LINEAR, accountId, scope: "ENG" },
          }),
        ),
      ).toMatchObject({ detail: "This account is not saved on the server." });

      // An account that cannot be saved takes its new key with it.
      yield* (yield* SqlClient.SqlClient)`DROP TABLE issue_tracker_accounts`;
      yield* Effect.flip(connections.connect({ tracker: LINEAR, token: "home", addAccount: true }));
      expect(Object.keys(yield* readSecrets)).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reuses a saved account's fields when an old app replaces its key alone", () => {
    const probed: Array<IssueTrackerCredential> = [];
    const racingProbing = Deferred.makeUnsafe<void>();
    const racingReleased = Deferred.makeUnsafe<void>();
    const tracker: StandaloneIssueTrackerApi = {
      kind: JIRA,
      capabilities: {
        create: true,
        edit: true,
        comment: true,
        labels: true,
        assignees: true,
        reactions: false,
        templates: false,
        linkedPullRequests: true,
        events: true,
        search: true,
      },
      standalone: {
        tracker: JIRA,
        displayName: "Jira",
        host: "atlassian.net",
        scopeNoun: "project",
        credential: {
          label: "API token",
          helpUrl: null,
          fields: [
            { key: "site", label: "Site", placeholder: "" },
            { key: "email", label: "Account email", placeholder: "" },
          ],
        },
      },
      getViewer: unexpectedTrackerCall("getViewer"),
      listIssues: unexpectedTrackerCall("listIssues"),
      getIssue: unexpectedTrackerCall("getIssue"),
      getComments: unexpectedTrackerCall("getComments"),
      parseIssueUrl: () => null,
      probeCredential: (credential: IssueTrackerCredential) =>
        Effect.gen(function* () {
          probed.push(credential);
          if (credential.token === "racing") {
            yield* Deferred.succeed(racingProbing, undefined);
            yield* Deferred.await(racingReleased);
          }
          return { account: credential.fields["email"] ?? "unknown", scopes: [] };
        }),
    };
    return Effect.gen(function* () {
      const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const work = { site: "acme.atlassian.net", email: "j@acme.test" };
      const home = { site: "home.atlassian.net", email: "j@home.test" };
      yield* connections.connect({ tracker: JIRA, token: "work", fields: work });
      const workKey = Object.keys(yield* readSecrets)[0]!;
      const { accountId } = yield* connections.connect({
        tracker: JIRA,
        token: "home",
        addAccount: true,
        fields: home,
      });
      // An app from before the tracker had fields replaces a token with the token alone.
      yield* connections.connect({ tracker: JIRA, token: "work-new" });
      yield* connections.connect({ tracker: JIRA, accountId, token: "home-new" });
      probed.length = 0;
      yield* connections.list;
      expect(probed).toHaveLength(2);
      expect(probed).toEqual(
        expect.arrayContaining([
          { token: "work-new", fields: work },
          { token: "home-new", fields: home },
        ]),
      );

      expect(
        yield* Effect.flip(connections.connect({ tracker: JIRA, token: "new", addAccount: true })),
      ).toMatchObject({
        reason: "rejected",
        detail:
          "Jira also needs its site and account email, which this version of the app can't send. " +
          "Update the app, or connect Jira from the desktop app.",
      });

      // The fields read before the probe must not bring back an account disconnected meanwhile.
      const racing = yield* connections
        .connect({ tracker: JIRA, token: "racing" })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(racingProbing);
      yield* secretStore.remove(workKey);
      yield* Deferred.succeed(racingReleased, undefined);
      expect(yield* Effect.flip(Fiber.join(racing))).toMatchObject({
        detail: "This Jira account changed while connecting. Try again.",
      });
      expect(Object.prototype.hasOwnProperty.call(yield* readSecrets, workKey)).toBe(false);
      expect(
        yield* Effect.flip(connections.connect({ tracker: JIRA, token: "work-again" })),
      ).toMatchObject({ reason: "rejected" });
    }).pipe(Effect.provide(connectionsLayer(tracker)));
  });

  it.effect(
    "supports SecretReference credentials, capability-gates wire output, and clears redirected Jira site credentials",
    () => {
      const probed: Array<IssueTrackerCredential> = [];
      const bw = SecretProviderId.make("corp_bw");
      const jiraRef: SecretReference = {
        provider: bw,
        reference: "bw://11111111-2222-4333-8444-555555555555/password",
      };
      const newRef: SecretReference = {
        provider: bw,
        reference: "bw://aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/password",
      };
      const resolver = SecretResolver.SecretResolver.of({
        label: () => Effect.succeed("Corp Bitwarden"),
        invalidate: () => Effect.void,
        read: (references) =>
          Effect.succeed(
            references.map((entry) =>
              entry.reference === jiraRef.reference
                ? "resolved-jira-token"
                : entry.reference === newRef.reference
                  ? "resolved-new-token"
                  : undefined,
            ),
          ),
      });
      const tracker: StandaloneIssueTrackerApi = {
        kind: JIRA,
        capabilities: {
          create: true,
          edit: true,
          comment: true,
          labels: true,
          assignees: true,
          reactions: false,
          templates: false,
          linkedPullRequests: true,
          events: true,
          search: true,
        },
        standalone: {
          tracker: JIRA,
          displayName: "Jira",
          host: "atlassian.net",
          scopeNoun: "project",
          credential: {
            label: "API token",
            helpUrl: null,
            fields: [
              { key: "site", label: "Site", placeholder: null },
              { key: "email", label: "Account email", placeholder: null },
            ],
          },
        },
        getViewer: unexpectedTrackerCall("getViewer"),
        listIssues: unexpectedTrackerCall("listIssues"),
        getIssue: unexpectedTrackerCall("getIssue"),
        getComments: unexpectedTrackerCall("getComments"),
        parseIssueUrl: () => null,
        probeCredential: (credential: IssueTrackerCredential) =>
          Effect.sync(() => {
            probed.push(credential);
            return { account: `${credential.fields["email"]}:${credential.token}`, scopes: [] };
          }),
      };

      return Effect.gen(function* () {
        const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
        const connected = yield* connections.connect({
          tracker: JIRA,
          token: null,
          secret: jiraRef,
          fields: { site: "acme.atlassian.net", email: "dev@acme.test" },
        });
        expect(connected.secret).toEqual(jiraRef);
        expect(connected.account).toBe("dev@acme.test:resolved-jira-token");
        // Plaintext resolved token is never persisted in ServerSecretStore.
        const rawStored = Object.values(yield* readSecrets)[0] ?? "";
        expect(rawStored).not.toContain("resolved-jira-token");
        expect(rawStored).toContain(jiraRef.reference);

        const listed = yield* connections.list;
        expect(listed.trackers[0]?.secret).toEqual(jiraRef);
        const legacyListed = IssueTrackerConnections.redactIssueTrackerConnectionListForClient(
          listed,
          { issueTrackerSecretReferences: false },
        );
        expect(legacyListed.trackers[0]?.secret).toBeUndefined();
        const capableListed = IssueTrackerConnections.redactIssueTrackerConnectionListForClient(
          listed,
          { issueTrackerSecretReferences: true },
        );
        expect(capableListed.trackers[0]?.secret).toEqual(jiraRef);

        // Changing only email with normalized-equivalent site keeps the saved SecretReference.
        probed.length = 0;
        const updatedEmail = yield* connections.connect({
          tracker: JIRA,
          token: null,
          keepSavedCredential: true,
          fields: { site: "https://ACME.atlassian.net/", email: "new@acme.test" },
        });
        expect(updatedEmail.secret).toEqual(jiraRef);
        expect(probed).toHaveLength(1);

        // Changing Jira site while echoing the saved SecretReference refuses to probe and clears storage.
        probed.length = 0;
        const redirected = yield* Effect.flip(
          connections.connect({
            tracker: JIRA,
            token: null,
            secret: jiraRef,
            fields: { site: "evil.atlassian.net", email: "new@acme.test" },
          }),
        );
        expect(redirected.reason).toBe("rejected");
        expect(probed).toHaveLength(0);
        expect(Object.keys(yield* readSecrets)).toHaveLength(0);

        // Providing a new SecretReference for a new site succeeds.
        const reconnected = yield* connections.connect({
          tracker: JIRA,
          token: null,
          secret: newRef,
          fields: { site: "other.atlassian.net", email: "dev@other.test" },
        });
        expect(reconnected.secret).toEqual(newRef);
        expect(reconnected.account).toBe("dev@other.test:resolved-new-token");
      }).pipe(Effect.provide(connectionsLayer(tracker, resolver)));
    },
  );
});
