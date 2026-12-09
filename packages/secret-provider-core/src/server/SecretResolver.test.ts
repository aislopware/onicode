import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  SecretProviderId,
  SecretProviderKind,
  type SecretReference,
  type ServerSettings,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { defineSecretProviderDriver, type DriverInvocationContext } from "./driver.ts";
import * as SecretResolver from "./SecretResolver.ts";
import { defineSecretProvider } from "../shared/definition.ts";

const FAKE_KIND = SecretProviderKind.make("fake");
const FakeConfig = Schema.Struct({ account: Schema.String });

const personal = SecretProviderId.make("personal");
const work = SecretProviderId.make("work");
const fake = (account: string) => ({
  kind: FAKE_KIND,
  label: account,
  config: { account },
});
const ref = (reference: string, provider = personal): SecretReference => ({ provider, reference });

function fakeDriver(
  answer: (account: string, reference: string) => string | undefined,
  wait: (references: ReadonlyArray<string>) => Effect.Effect<void> = () => Effect.void,
) {
  const reads: Array<{ readonly account: string; readonly references: ReadonlyArray<string> }> = [];
  const driver = defineSecretProviderDriver({
    kind: FAKE_KIND,
    definition: defineSecretProvider({
      kind: FAKE_KIND,
      label: "Fake",
      configSchema: FakeConfig,
      isReference: (reference) => reference.startsWith("fake://"),
      referencePlaceholder: "fake://item",
      invalidReferenceMessage: "Use fake://item.",
    }),
    read: ({ account }, references) =>
      wait(references).pipe(
        Effect.andThen(
          Effect.sync(() => {
            reads.push({ account, references });
            return references.map((reference) => answer(account, reference));
          }),
        ),
      ),
  });
  return { driver, reads };
}

const resolverLayer = (
  driver: ReturnType<typeof fakeDriver>["driver"],
  secretProviders: () => ServerSettings["secretProviders"] = () => ({ [personal]: fake("a") }),
) =>
  SecretResolver.layer({
    drivers: [driver],
    secretProviders: Effect.sync(secretProviders),
  }).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

describe("SecretResolver", () => {
  it.effect("reads a reference once and holds it", () => {
    const { driver, reads } = fakeDriver(() => "sk-live");
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;
      const token = ref("fake://openai");

      assert.deepStrictEqual(yield* resolver.read([token]), ["sk-live"]);
      assert.deepStrictEqual(yield* resolver.read([token]), ["sk-live"]);
      assert.deepStrictEqual(reads, [{ account: "a", references: ["fake://openai"] }]);
    }).pipe(Effect.provide(resolverLayer(driver)));
  });

  it.effect("holds a failed read until invalidated, then reads again", () => {
    let locked = true;
    const { driver, reads } = fakeDriver(() => (locked ? undefined : "sk-live"));
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;
      const token = ref("fake://openai");

      assert.deepStrictEqual(yield* resolver.read([token]), [undefined]);
      locked = false;
      assert.deepStrictEqual(yield* resolver.read([token]), [undefined]);
      assert.strictEqual(reads.length, 1);

      yield* resolver.invalidate([token]);
      assert.deepStrictEqual(yield* resolver.read([token]), ["sk-live"]);
      assert.strictEqual(reads.length, 2);
    }).pipe(Effect.provide(resolverLayer(driver)));
  });

  it.effect("invalidates every reference when none are named", () => {
    const { driver, reads } = fakeDriver(() => "sk-live");
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;
      const token = ref("fake://openai");

      yield* resolver.read([token]);
      yield* resolver.invalidate();
      yield* resolver.read([token]);
      assert.strictEqual(reads.length, 2);
    }).pipe(Effect.provide(resolverLayer(driver)));
  });

  it.effect("reads each distinct reference of a provider in one call, in input order", () => {
    const { driver, reads } = fakeDriver((_, reference) => reference.toUpperCase());
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;

      const values = yield* resolver.read([ref("fake://a"), ref("fake://b"), ref("fake://a")]);

      assert.deepStrictEqual(values, ["FAKE://A", "FAKE://B", "FAKE://A"]);
      assert.deepStrictEqual(reads, [{ account: "a", references: ["fake://a", "fake://b"] }]);
    }).pipe(Effect.provide(resolverLayer(driver)));
  });

  it.effect("reads each provider separately", () => {
    const { driver, reads } = fakeDriver((account, reference) => `${account}:${reference}`);
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;

      const values = yield* resolver.read([ref("fake://a"), ref("fake://a", work)]);

      assert.deepStrictEqual(values, ["a:fake://a", "b:fake://a"]);
      assert.strictEqual(reads.length, 2);
    }).pipe(
      Effect.provide(resolverLayer(driver, () => ({ [personal]: fake("a"), [work]: fake("b") }))),
    );
  });

  it.effect("reads again when the provider's config changes", () => {
    let account = "a";
    const { driver, reads } = fakeDriver((account, reference) => `${account}:${reference}`);
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;
      const token = ref("fake://openai");

      assert.deepStrictEqual(yield* resolver.read([token]), ["a:fake://openai"]);
      account = "b";
      assert.deepStrictEqual(yield* resolver.read([token]), ["b:fake://openai"]);
      assert.deepStrictEqual(
        reads.map((read) => read.account),
        ["a", "b"],
      );
    }).pipe(Effect.provide(resolverLayer(driver, () => ({ [personal]: fake(account) }))));
  });

  it.effect("does not call a driver for what it cannot read, and reads it later", () => {
    const { driver, reads } = fakeDriver(() => "sk-live");
    const providers: ServerSettings["secretProviders"] = {
      [personal]: fake("a"),
      [SecretProviderId.make("vault")]: {
        kind: SecretProviderKind.make("openbao"),
        label: "Vault",
      },
      [SecretProviderId.make("broken")]: { kind: FAKE_KIND, label: "Broken", config: {} },
    };
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;

      const values = yield* resolver.read([
        ref("fake://openai", SecretProviderId.make("missing")),
        ref("fake://openai", SecretProviderId.make("vault")),
        ref("fake://openai", SecretProviderId.make("broken")),
        ref("openai"),
      ]);

      assert.deepStrictEqual(values, [undefined, undefined, undefined, undefined]);
      assert.strictEqual(reads.length, 0);
    }).pipe(Effect.provide(resolverLayer(driver, () => providers)));
  });

  it.effect("invalidates only the requested providerId without evicting other providers", () => {
    const { driver, reads } = fakeDriver((account, reference) => `${account}:${reference}`);
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;
      const personalRef = ref("fake://onepass", personal);
      const workRef = ref("fake://bitwarden", work);

      assert.deepStrictEqual(yield* resolver.read([personalRef, workRef]), [
        "a:fake://onepass",
        "b:fake://bitwarden",
      ]);
      assert.strictEqual(reads.length, 2);

      yield* resolver.invalidate({ providerId: work });
      assert.deepStrictEqual(yield* resolver.read([personalRef, workRef]), [
        "a:fake://onepass",
        "b:fake://bitwarden",
      ]);
      assert.deepStrictEqual(
        reads.slice(2).map((entry) => entry.account),
        ["b"],
      );
    }).pipe(
      Effect.provide(resolverLayer(driver, () => ({ [personal]: fake("a"), [work]: fake("b") }))),
    );
  });

  it.effect(
    "forwards appDataDir and lifecycle operations, invalidates only unlocked provider, and locks on shutdown",
    () => {
      const events: Array<string> = [];
      const contexts: Array<DriverInvocationContext> = [];
      let unlocked = false;
      const lifecycleDriver = defineSecretProviderDriver({
        kind: FAKE_KIND,
        definition: defineSecretProvider({
          kind: FAKE_KIND,
          label: "Fake",
          configSchema: FakeConfig,
          isReference: (reference) => reference.startsWith("fake://"),
          referencePlaceholder: "fake://item",
          invalidReferenceMessage: "Use fake://item.",
        }),
        read: ({ account }, references, ctx) =>
          Effect.sync(() => {
            if (ctx !== undefined) contexts.push(ctx);
            events.push(`read:${ctx?.providerId ?? account}`);
            return references.map((reference) =>
              ctx?.providerId === work && !unlocked ? undefined : `${account}:${reference}`,
            );
          }),
        status: ({ account }, ctx) =>
          Effect.sync(() => {
            contexts.push(ctx);
            return { state: unlocked ? "ready" : "locked", account };
          }),
        authenticate: (_config, credentials, ctx) =>
          Effect.sync(() => {
            contexts.push(ctx);
            events.push(`auth:${ctx.providerId}:${credentials.clientId ?? ""}`);
          }),
        unlock: (_config, _masterPassword, ctx) =>
          Effect.sync(() => {
            contexts.push(ctx);
            unlocked = true;
            events.push(`unlock:${ctx.providerId}`);
          }),
        lock: (_config, ctx) =>
          Effect.sync(() => {
            contexts.push(ctx);
            unlocked = false;
            events.push(`lock:${ctx.providerId}`);
          }),
        searchItems: (_config, query, ctx) =>
          Effect.sync(() => {
            contexts.push(ctx);
            return [{ id: "item-1", name: `Match ${query}`, fields: ["password"] }];
          }),
      });
      return Effect.gen(function* () {
        const resolverScope = yield* Scope.make();
        const built = yield* Layer.buildWithScope(
          SecretResolver.layer({
            drivers: [lifecycleDriver],
            secretProviders: Effect.succeed({ [personal]: fake("a"), [work]: fake("b") }),
            appDataDir: "/var/oni/secrets",
          }).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
          resolverScope,
        );
        const resolver = yield* SecretResolver.SecretResolver.pipe(Effect.provide(built));

        assert.deepStrictEqual(
          yield* resolver.read([ref("fake://a", personal), ref("fake://b", work)]),
          ["a:fake://a", undefined],
        );
        assert.deepStrictEqual(yield* resolver.status!(work), { state: "locked", account: "b" });

        yield* resolver.authenticate!(work, { clientId: "cid", clientSecret: "csec" });
        yield* resolver.unlock!(work, "master");
        assert.deepStrictEqual(yield* resolver.status!(work), { state: "ready", account: "b" });
        assert.deepStrictEqual(yield* resolver.searchItems!(work, "api"), [
          { id: "item-1", name: "Match api", fields: ["password"] },
        ]);

        // Unlocking `work` only evicted `work`'s cache, never re-reading `personal`.
        assert.deepStrictEqual(
          yield* resolver.read([ref("fake://a", personal), ref("fake://b", work)]),
          ["a:fake://a", "b:fake://b"],
        );
        assert.deepStrictEqual(events, [
          "read:personal",
          "read:work",
          "auth:work:cid",
          "unlock:work",
          "read:work",
        ]);
        assert.isTrue(contexts.every((ctx) => ctx.appDataDir === "/var/oni/secrets"));

        // Closing the server scope locks every unlocked provider.
        yield* Scope.close(resolverScope, Exit.void);
        assert.deepStrictEqual(events.at(-1), "lock:work");
        assert.isFalse(unlocked);
      });
    },
  );
});
