import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { oniError, type OniError } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { cellReaders, makeCells } from "../CodeModeContext.ts";
import { laneOf } from "../CodeModeInterpreter.ts";
import * as CodeModeSpills from "../CodeModeSpills.ts";
import { testExecContext, testScope } from "../codeModeTestkit.ts";
import * as CodeModeVmRunner from "../CodeModeVmRunner.ts";
import { ClaudeRuleCache } from "../../orchestration-v2/Adapters/ClaudeRuleCache.ts";
import { PublicAccess } from "../../publicAccess/PublicAccess.ts";
import { SafeHttpFetch, type SafeFetchInput } from "../SafeHttpFetch.ts";
import * as FetchOpRuns from "./fetchOpRuns.ts";
import { FETCH_OPS } from "./fetchOps.ts";

const encoder = new TextEncoder();

/** A fake network: answers by URL, records what it was asked. */
const network = (answer: (input: SafeFetchInput) => Effect.Effect<string, OniError>) => {
  const requests: Array<SafeFetchInput> = [];
  const layer = Layer.mock(SafeHttpFetch)({
    httpClient: () => assert.fail("the fetch ops use fetch, not a client"),
    fetch: (input) => {
      requests.push(input);
      return answer(input).pipe(
        Effect.map((text) => ({
          status: 200,
          statusText: "OK",
          url: input.url,
          redirected: false,
          headers: [["content-type", "text/plain"]] as const,
          body: encoder.encode(text),
        })),
      );
    },
  });
  return { requests, layer };
};

/** Runs `code` in the in-process VM with the fetch runs behind the gate; returns the exec's cells. */
const runScript = Effect.fnUntraced(function* (code: string) {
  const runs = yield* FetchOpRuns.makeRuns;
  const runner = yield* CodeModeVmRunner.CodeModeVmRunner;
  const cells = makeCells({ background: false, capabilities: testScope.capabilities });
  const ctx = testExecContext(code, cellReaders(cells));
  const exit = yield* runner
    .run({
      execId: ctx.execId,
      source: ctx.manifest.source,
      limits: { ...CodeModeVmRunner.CODE_MODE_VM_LIMITS, endAt: Number.MAX_SAFE_INTEGER },
      gate: (message) => {
        const run = runs[message.op as keyof typeof runs];
        return run(ctx, message.args).pipe(
          Effect.map((value) =>
            value instanceof Uint8Array
              ? { _tag: "Bytes" as const, value }
              : { _tag: "Json" as const, value },
          ),
        );
      },
    })
    .pipe(Effect.scoped, Effect.exit);
  return { exit, tainted: cells.tainted.value, manifest: ctx.manifest };
});

const layerWith = (net: ReturnType<typeof network>) =>
  Layer.mergeAll(
    net.layer,
    Layer.mock(CodeModeSpills.CodeModeSpills)({
      admit: () => ({ admitted: true, estimate: 0 }),
      spill: () => Effect.succeed({ path: "/spills/body.json", bytes: 1, format: "json" as const }),
      reserve: () => Effect.succeed("/spills/body"),
    }),
    CodeModeVmRunner.layerInProcessWith(FETCH_OPS.map((op) => op.op)).pipe(
      Layer.provide(NodeServices.layer),
    ),
  );

describe("oni.fetch", () => {
  it.effect("a public read answers a Response and sets the exec's taint latch", () => {
    const net = network(() => Effect.succeed("hello"));
    return Effect.gen(function* () {
      const { exit, tainted } = yield* runScript(
        "const r = await oni.fetch('https://example.com/a');\nreturn { ok: r.ok, status: r.status, type: r.headers.get('content-type'), text: await r.text() };",
      );
      assert.deepEqual(Exit.isSuccess(exit) ? exit.value.value : exit, {
        ok: true,
        status: 200,
        type: "text/plain",
        text: "hello",
      });
      assert.isTrue(tainted);
      assert.deepEqual(
        net.requests.map((request) => [request.method, request.url]),
        [["GET", "https://example.com/a"]],
      );
    }).pipe(Effect.provide(layerWith(net)));
  });

  it.effect("a loopback-literal read and a failed read leave the latch alone", () => {
    const net = network((input) =>
      input.url.startsWith("https://")
        ? Effect.fail(oniError("unavailable", "refused", { reason: "fetch_blocked_address" }))
        : Effect.succeed('{"up":true}'),
    );
    return Effect.gen(function* () {
      const local = yield* runScript(
        "return await (await oni.fetch('http://localhost:3000/health')).json();",
      );
      assert.deepEqual(Exit.isSuccess(local.exit) ? local.exit.value.value : local.exit, {
        up: true,
      });
      assert.isFalse(local.tainted);
      const failed = yield* runScript("return await oni.fetch('https://10.0.0.1/');");
      assert.isTrue(Exit.isFailure(failed.exit));
      assert.isFalse(failed.tainted);
    }).pipe(Effect.provide(layerWith(net)));
  });

  it.effect("a write sends its method and body; bytes travel as base64", () => {
    const net = network(() => Effect.succeed(""));
    return Effect.gen(function* () {
      const { exit, manifest } = yield* runScript(
        "await oni.fetch('http://localhost:3000/a', { method: 'post', body: 'x=1', headers: { 'x-a': '1' } });\nawait oni.fetch('http://localhost:3000/b', { method: 'PUT', body: new Uint8Array([0, 255, 7]) });\nawait oni.fetch('http://localhost:3000/c', { __proto__: { method: 'DELETE' } });\nreturn 1;",
      );
      assert.isTrue(Exit.isSuccess(exit));
      assert.deepEqual(
        manifest.fetches.map((fetch) => [fetch.op, fetch.origin]),
        [["oni.fetch.write", "http://localhost:3000"]],
      );
      assert.deepEqual(
        net.requests.map((request) => [request.method, request.headers, [...(request.body ?? [])]]),
        [
          ["POST", [["x-a", "1"]], [...encoder.encode("x=1")]],
          ["PUT", [], [0, 255, 7]],
          ["DELETE", [], []],
        ],
      );
    }).pipe(Effect.provide(layerWith(net)));
  });

  it.effect("every redirect hop must be an origin the manifest named for the op", () => {
    const net = network(() => Effect.succeed(""));
    return Effect.gen(function* () {
      const runs = yield* FetchOpRuns.makeRuns;
      const named = testExecContext("return await oni.fetch('https://approved.example/a');");
      yield* runs["oni.fetch.read"](named, { url: "https://approved.example/a" });
      const admits = net.requests[0]?.admits;
      assert.isDefined(admits);
      assert.isTrue(admits(new URL("https://approved.example/b")));
      assert.isFalse(admits(new URL("http://192.168.1.1/cgi-bin/reboot")));
      assert.isFalse(admits(new URL("http://localhost:9200/")));

      const anyOrigin = testExecContext("const u = globalThis.u; return await oni.fetch(u);");
      yield* runs["oni.fetch.read"](anyOrigin, { url: "https://elsewhere.example/" });
      assert.isTrue(net.requests[1]?.admits?.(new URL("http://192.168.1.1/")));
    }).pipe(Effect.provide(layerWith(net)));
  });

  it("runs at most four fetches of one exec at a time", () => {
    for (const op of FETCH_OPS) assert.equal(laneOf(op, {}), "fetches");
  });

  it.effect("a Claude deny on WebFetch's domain refuses the URL and every hop to it", () => {
    const net = network(() => Effect.succeed(""));
    const rules = Layer.mock(ClaudeRuleCache)({
      managedOnly: () => false,
      get: () => [
        { behavior: "deny", rule: "WebFetch(domain:*.internal.example)" },
        { behavior: "deny", rule: "WebFetch(domain:blocked.example)" },
      ],
    });
    return Effect.gen(function* () {
      const runs = yield* FetchOpRuns.makeRuns;
      const anyOrigin = testExecContext("const u = globalThis.u; return await oni.fetch(u);");
      const refused = yield* runs["oni.fetch.read"](anyOrigin, {
        url: "https://Blocked.Example/a",
      }).pipe(Effect.flip);
      assert.strictEqual(refused.reason, "denied_by_rule");
      assert.lengthOf(net.requests, 0);
      yield* runs["oni.fetch.read"](anyOrigin, { url: "https://open.example/" });
      const admits = net.requests[0]?.admits;
      assert.isTrue(admits?.(new URL("https://open.example/next")));
      assert.isFalse(admits?.(new URL("https://blocked.example/")));
      assert.isFalse(admits?.(new URL("https://ci.internal.example/")));
    }).pipe(Effect.provide(Layer.merge(layerWith(net), rules)));
  });

  it.effect("the server's Funnel origin is refused, as a URL and as a hop", () => {
    const net = network(() => Effect.succeed(""));
    const funnel = Layer.mock(PublicAccess)({
      origin: Effect.succeed("https://node.tail1234.ts.net"),
      listenerPort: () => null,
    });
    return Effect.gen(function* () {
      const runs = yield* FetchOpRuns.makeRuns;
      const anyOrigin = testExecContext("const u = globalThis.u; return await oni.fetch(u);");
      const refused = yield* runs["oni.fetch.read"](anyOrigin, {
        url: "https://NODE.tail1234.ts.net:443/mcp",
      }).pipe(Effect.flip);
      assert.strictEqual(refused.reason, "fetch_own_server");
      assert.lengthOf(net.requests, 0);
      yield* runs["oni.fetch.read"](anyOrigin, { url: "https://open.example/" });
      assert.isFalse(net.requests[0]?.admits?.(new URL("https://node.tail1234.ts.net/oauth")));
      assert.isTrue(net.requests[0]?.admits?.(new URL("https://node.tail1234.ts.net:8443/")));
    }).pipe(Effect.provide(Layer.merge(layerWith(net), funnel)));
  });

  it.effect("an origin the manifest did not name is refused before any request", () => {
    const net = network(() => Effect.succeed(""));
    return Effect.gen(function* () {
      const runs = yield* FetchOpRuns.makeRuns;
      const ctx = testExecContext("return await oni.fetch('https://example.com/a');");
      const exit = yield* runs["oni.fetch.read"](ctx, { url: "https://other.example/" }).pipe(
        Effect.exit,
      );
      assert.isTrue(Exit.isFailure(exit));
      const mismatched = yield* runs["oni.fetch.read"](ctx, {
        url: "https://example.com/a",
        method: "DELETE",
      }).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(mismatched));
      assert.lengthOf(net.requests, 0);
    }).pipe(Effect.provide(layerWith(net)));
  });
});
