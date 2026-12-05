import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Tracer from "effect/Tracer";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";

import * as HttpObservability from "./httpObservability.ts";

describe("HttpObservability", () => {
  it.effect("redacts credential query parameters on HTTP client spans", () => {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const client = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response("ok"))),
    );
    return Effect.gen(function* () {
      yield* client.get("https://example.com/ws?wsTicket=secret&clientOs=linux&dpop=proof");
      const span = spans.find((candidate) => candidate.kind === "client")!;
      expect(span.attributes.get("url.full")).toBe(
        "https://example.com/ws?wsTicket=REDACTED&clientOs=linux&dpop=REDACTED",
      );
      expect(span.attributes.get("url.query")).toBe(
        "wsTicket=REDACTED&clientOs=linux&dpop=REDACTED",
      );
    }).pipe(Effect.provide(HttpObservability.layer), Effect.withTracer(tracer));
  });

  it("redacts the userinfo and every query value of a configured URL", () => {
    assert.strictEqual(
      HttpObservability.redactConfiguredUrl(
        "https://user:pass@collector.example/v1/traces?tenant=a&auth=secret#x",
      ),
      "https://REDACTED:REDACTED@collector.example/v1/traces?tenant=REDACTED&auth=REDACTED#x",
    );
    assert.strictEqual(
      HttpObservability.redactConfiguredUrl("http://localhost:4318/v1/traces"),
      "http://localhost:4318/v1/traces",
    );
  });

  it.effect("keeps any query value out of the errors of a request it wraps", () =>
    Effect.gen(function* () {
      const client = HttpClient.make((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request }),
          }),
        ),
      );
      const error = yield* client
        .post("https://collector.example/v1/traces?auth=secret")
        .pipe(HttpObservability.redactingEveryUrlParam, Effect.flip);
      assert.include(error.message, "collector.example/v1/traces");
      assert.notInclude(error.message, "secret");
    }),
  );
});
