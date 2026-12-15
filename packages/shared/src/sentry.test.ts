import { describe, expect, it } from "@effect/vitest";
import * as SentryCore from "@sentry/core";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";

import {
  makeSentryEffectInstrumentation,
  makeSentrySpanBridge,
  SEGMENT_MAX_PARENT_AGE_MS,
} from "./sentry.ts";
import { scrubSentryPayload } from "./sentryScrub.ts";

interface FakeSpan {
  readonly name: string;
  readonly parent: FakeSpan | undefined;
  readonly newTrace: boolean;
  ended: boolean;
  status: SentryCore.SpanStatus | undefined;
  readonly attributes: Record<string, unknown>;
}

function makeFakeSentry(options: { readonly sampleRoots: boolean }) {
  const started: Array<FakeSpan> = [];
  let inNewTrace = false;
  const toSentry = (span: FakeSpan) =>
    ({
      isRecording: () => !span.ended && (options.sampleRoots || !span.newTrace),
      setStatus: (status: SentryCore.SpanStatus) => {
        span.status = status;
      },
      setAttribute: (key: string, value: unknown) => {
        span.attributes[key] = value;
      },
      end: () => {
        span.ended = true;
      },
      fake: span,
    }) as unknown as SentryCore.Span & { readonly fake: FakeSpan };
  const api = {
    startNewTrace: <T>(callback: () => T): T => {
      inNewTrace = true;
      try {
        return callback();
      } finally {
        inNewTrace = false;
      }
    },
    startInactiveSpan: (spanOptions: SentryCore.StartSpanOptions) => {
      const parent = spanOptions.parentSpan as (SentryCore.Span & { fake: FakeSpan }) | undefined;
      const span: FakeSpan = {
        name: spanOptions.name,
        parent: parent?.fake,
        newTrace: inNewTrace,
        ended: false,
        status: undefined,
        attributes: {},
      };
      started.push(span);
      return toSentry(span);
    },
  } as unknown as Pick<typeof SentryCore, "startInactiveSpan" | "startNewTrace">;
  return { api, started };
}

const nativeTracer = Tracer.make({ span: (options) => new Tracer.NativeSpan(options) });

describe("makeSentrySpanBridge", () => {
  it.effect("nests children under their parent and skips ignored spans", () =>
    Effect.gen(function* () {
      const fake = makeFakeSentry({ sampleRoots: true });
      const bridge = makeSentrySpanBridge(nativeTracer, {
        api: fake.api,
        now: () => 0,
        ignoredSpanNames: new Set(["noise"]),
      });
      yield* Effect.void.pipe(
        Effect.withSpan("leaf"),
        Effect.withSpan("noise"),
        Effect.withSpan("root"),
        Effect.withTracer(bridge.tracer),
      );
      expect(fake.started.map((span) => [span.name, span.parent?.name, span.newTrace])).toEqual([
        ["root", undefined, true],
        ["leaf", "root", false],
      ]);
      expect(fake.started.every((span) => span.ended)).toBe(true);
    }),
  );

  it.effect("starts a new trace under a long-lived parent", () =>
    Effect.gen(function* () {
      const fake = makeFakeSentry({ sampleRoots: true });
      let now = 0;
      const bridge = makeSentrySpanBridge(nativeTracer, { api: fake.api, now: () => now });
      yield* Effect.sync(() => {
        now = SEGMENT_MAX_PARENT_AGE_MS + 1;
      }).pipe(
        Effect.andThen(Effect.void.pipe(Effect.withSpan("late-child"))),
        Effect.withSpan("subscription"),
        Effect.withTracer(bridge.tracer),
      );
      expect(fake.started.map((span) => [span.name, span.parent?.name, span.newTrace])).toEqual([
        ["subscription", undefined, true],
        ["late-child", undefined, true],
      ]);
    }),
  );

  it("starts a new trace below a span whose recorded parent already ended", () => {
    const fake = makeFakeSentry({ sampleRoots: true });
    const bridge = makeSentrySpanBridge(nativeTracer, {
      api: fake.api,
      now: () => 0,
      ignoredSpanNames: new Set(["forked"]),
    });
    const start = (name: string, parent?: Tracer.AnySpan) =>
      bridge.tracer.span({
        name,
        parent: Option.fromNullishOr(parent),
        annotations: Context.empty(),
        links: [],
        startTime: 0n,
        kind: "internal",
        root: parent === undefined,
        sampled: true,
      });
    const root = start("root");
    const forked = start("forked", root);
    root.end(0n, Exit.void);
    start("late", forked);
    expect(fake.started.map((span) => [span.name, span.parent?.name, span.newTrace])).toEqual([
      ["root", undefined, true],
      ["late", undefined, true],
    ]);
  });

  it.effect("records nothing below a root Sentry sampled out", () =>
    Effect.gen(function* () {
      const fake = makeFakeSentry({ sampleRoots: false });
      const bridge = makeSentrySpanBridge(nativeTracer, { api: fake.api, now: () => 0 });
      yield* Effect.void.pipe(
        Effect.withSpan("grandchild"),
        Effect.withSpan("child"),
        Effect.withSpan("root"),
        Effect.withTracer(bridge.tracer),
      );
      expect(fake.started.map((span) => span.name)).toEqual(["root"]);
    }),
  );

  it.effect(
    "marks expected failures as OK across ancestor chains (including aged segments) and guards throwing predicates",
    () =>
      Effect.gen(function* () {
        const fake = makeFakeSentry({ sampleRoots: true });
        let now = 0;
        const bridge = makeSentrySpanBridge(nativeTracer, {
          api: fake.api,
          now: () => now,
          isExpectedFailure: (spanName, cause, ancestors) => {
            if (spanName === "throwing-check") throw new Error("predicate threw");
            return (
              ancestors.includes("expected-probe") &&
              cause.reasons.every(
                (reason) =>
                  reason._tag === "Fail" &&
                  typeof reason.error === "object" &&
                  reason.error !== null &&
                  "_tag" in reason.error &&
                  reason.error._tag === "NotFound",
              )
            );
          },
        });
        yield* Effect.fail({ _tag: "NotFound" }).pipe(
          Effect.withSpan("sql.transaction"),
          Effect.withSpan("expected-probe"),
          Effect.withTracer(bridge.tracer),
          Effect.ignore,
        );
        // Even after SEGMENT_MAX_PARENT_AGE_MS starts a fresh Sentry segment, ancestor chain persists.
        yield* Effect.sync(() => {
          now = SEGMENT_MAX_PARENT_AGE_MS + 1;
        }).pipe(
          Effect.andThen(Effect.fail({ _tag: "NotFound" }).pipe(Effect.withSpan("late-child"))),
          Effect.withSpan("expected-probe"),
          Effect.withTracer(bridge.tracer),
          Effect.ignore,
        );
        now = 0;
        yield* Effect.fail({ _tag: "NotFound" }).pipe(
          Effect.withSpan("sql.transaction"),
          Effect.withSpan("write-mutation"),
          Effect.withTracer(bridge.tracer),
          Effect.ignore,
        );
        yield* Effect.fail({ _tag: "NotFound" }).pipe(
          Effect.withSpan("throwing-check"),
          Effect.withTracer(bridge.tracer),
          Effect.ignore,
        );
        // Both root and child span under expected-probe stay OK with expected_outcome.
        expect(fake.started[0]?.name).toBe("expected-probe");
        expect(fake.started[0]?.status).toEqual({ code: SentryCore.SPAN_STATUS_OK });
        expect(fake.started[0]?.attributes["onicode.expected_outcome"]).toBe(true);
        expect(fake.started[1]?.name).toBe("sql.transaction");
        expect(fake.started[1]?.status).toEqual({ code: SentryCore.SPAN_STATUS_OK });
        expect(fake.started[1]?.attributes["onicode.expected_outcome"]).toBe(true);
        // Aged segment child also preserves ancestor chain and stays OK.
        expect(fake.started[3]?.name).toBe("late-child");
        expect(fake.started[3]?.newTrace).toBe(true);
        expect(fake.started[3]?.status).toEqual({ code: SentryCore.SPAN_STATUS_OK });
        expect(fake.started[3]?.attributes["onicode.expected_outcome"]).toBe(true);
        // Same child span under a write mutation stays ERROR.
        expect(fake.started[4]?.name).toBe("write-mutation");
        expect(fake.started[4]?.status).toEqual({
          code: SentryCore.SPAN_STATUS_ERROR,
          message: "NotFound",
        });
        expect(fake.started[5]?.name).toBe("sql.transaction");
        expect(fake.started[5]?.status).toEqual({
          code: SentryCore.SPAN_STATUS_ERROR,
          message: "NotFound",
        });
        // A throwing predicate still ends the span with ERROR status.
        expect(fake.started[6]?.name).toBe("throwing-check");
        expect(fake.started[6]?.ended).toBe(true);
        expect(fake.started[6]?.status).toEqual({
          code: SentryCore.SPAN_STATUS_ERROR,
          message: "NotFound",
        });
      }),
  );
});

describe("makeSentryEffectInstrumentation logger", () => {
  it.effect("sends only Error instances, reporting other defects by their kind", () =>
    Effect.gen(function* () {
      const captured: Array<{ readonly exception: unknown; readonly handled: unknown }> = [];
      const scope = SentryCore.getCurrentScope();
      const previous = scope.getClient();
      scope.setClient({
        captureException: (exception: unknown, hint: SentryCore.EventHint) =>
          captured.push({ exception, handled: hint.mechanism?.handled }),
        captureMessage: () => {},
        getOptions: () => ({}),
      } as unknown as SentryCore.Client);
      const thrown = new Error("boom");
      yield* Effect.gen(function* () {
        yield* Effect.logError("Unhandled defect", { cause: Cause.die({ path: "/Users/ada" }) });
        yield* Effect.logError("Request failed", thrown);
        yield* Effect.logError("Unhandled defect", { cause: Cause.die({ _tag: "Parsed" }) });
        yield* Effect.logError("Unhandled defect", { cause: Cause.die({ _tag: "/Users/ada" }) });
      }).pipe(
        Effect.provide(Logger.layer([makeSentryEffectInstrumentation().logger])),
        Effect.ensuring(Effect.sync(() => scope.setClient(previous))),
      );
      expect(
        captured.map(({ exception, handled }) => {
          const error = exception as Error;
          return [error === thrown ? "thrown" : `${error.name}: ${error.message}`, handled];
        }),
      ).toEqual([
        ["NonErrorDefect: Defect that is not an Error: object", false],
        ["thrown", true],
        ["NonErrorDefect: Defect that is not an Error: Parsed", false],
        ["NonErrorDefect: Defect that is not an Error: object", false],
      ]);
    }),
  );
});

describe("scrubSentryPayload", () => {
  it("replaces the home directory in every nested string", () => {
    expect(
      scrubSentryPayload(
        { message: "ENOENT /Users/ada/project", frames: [{ filename: "/Users/ada/a.ts" }] },
        "/Users/ada",
      ),
    ).toEqual({ message: "ENOENT ~/project", frames: [{ filename: "~/a.ts" }] });
    expect(scrubSentryPayload({ path: "C:\\Users\\ada\\x" }, "C:\\Users\\ada")).toEqual({
      path: "~\\x",
    });
  });

  it("drops URL queries and fragments, which can carry tickets", () => {
    expect(
      scrubSentryPayload(
        {
          url: "wss://box.tailnet.ts.net:3773/ws?wsTicket=secret&x=1",
          message: 'fetch "https://api.example.com/v1/a#token=abc" failed',
          page: "onicode://app/#/new?prompt=secret",
          data: { from: "/#/threads/1", to: "/#/new?prompt=secret" },
          plain: "a?b",
        },
        "",
      ),
    ).toEqual({
      url: "wss://box.tailnet.ts.net:3773/ws",
      message: 'fetch "https://api.example.com/v1/a" failed',
      page: "onicode://app/",
      data: { from: "/#/threads/1", to: "/#/new" },
      plain: "a?b",
    });
  });

  it("shares untouched subtrees by reference and handles keys, toJSON, dates, and cycles", () => {
    const largeStylesheet = {
      type: 2,
      tagName: "style",
      textContent:
        'svg { background: url("http://www.w3.org/2000/svg"); color: #fff; content: "?"; }',
    };
    const clean = { meta: largeStylesheet, values: [1, true, null, "ok"] };
    expect(scrubSentryPayload(clean, "")).toBe(clean);

    const snapshot = {
      type: 4,
      data: { href: "onicode://app/#/threads/1?prompt=secret" },
      node: largeStylesheet,
    };
    const scrubbedSnapshot = scrubSentryPayload(snapshot, "");
    expect(scrubbedSnapshot).not.toBe(snapshot);
    expect(scrubbedSnapshot.data.href).toBe("onicode://app/");
    expect(scrubbedSnapshot.node).toBe(largeStylesheet);

    const date = DateTime.toDate(DateTime.makeUnsafe("2026-12-15T00:00:00.000Z"));
    const bytes = new Uint8Array([1, 2, 3]);
    const keyed = {
      "/Users/ada/repo": new URL("https://example.com/a?token=secret"),
      date,
      bytes,
    };
    const scrubbedKeyed = scrubSentryPayload(keyed, "/Users/ada");
    expect(scrubbedKeyed).toEqual({
      "~/repo": "https://example.com/a",
      date,
      bytes,
    });
    expect(scrubbedKeyed.date).toBe(date);
    expect(scrubbedKeyed.bytes).toBe(bytes);

    const cyclic: { self?: unknown; url: string } = { url: "https://example.com/p?x=1" };
    cyclic.self = cyclic;
    const scrubbedCyclic = scrubSentryPayload(cyclic, "");
    expect(scrubbedCyclic.url).toBe("https://example.com/p");
    expect(scrubbedCyclic.self).toBe(scrubbedCyclic);
    expect(cyclic.url).toBe("https://example.com/p?x=1");

    // Nested cycle visited BEFORE the scrubbed sibling field must still relink to the scrubbed copy.
    const nested: { child?: { back: unknown }; secret: string } = {
      secret: "/Users/ada/token",
    };
    nested.child = { back: nested };
    const scrubbedNested = scrubSentryPayload(nested, "/Users/ada");
    expect(scrubbedNested.secret).toBe("~/token");
    expect(scrubbedNested.child?.back).toBe(scrubbedNested);
    expect(nested.secret).toBe("/Users/ada/token");

    // Array cycle and self-returning toJSON() must both be scrubbed without leaking originals.
    const cyclicArray: unknown[] = ["https://example.com/q?k=1"];
    cyclicArray.push(cyclicArray);
    const scrubbedArray = scrubSentryPayload(cyclicArray, "");
    expect(scrubbedArray[0]).toBe("https://example.com/q");
    expect(scrubbedArray[1]).toBe(scrubbedArray);

    const selfToJson = {
      url: "https://example.com/self?token=secret",
      toJSON() {
        return this;
      },
    };
    expect(scrubSentryPayload(selfToJson, "").url).toBe("https://example.com/self");

    // Prefix digits, non-scheme `://`, and adversarial repetitions remain linear and accurate.
    expect(
      scrubSentryPayload(
        {
          prefixed: "123https://example.com/a?secret=1",
          numericScheme: "123://not-a-scheme?keep=1",
          repeated: `${"a://".repeat(2_000)}?tail=secret`,
        },
        "",
      ),
    ).toEqual({
      prefixed: "123https://example.com/a",
      numericScheme: "123://not-a-scheme?keep=1",
      repeated: "a://".repeat(2_000),
    });
  });
});
