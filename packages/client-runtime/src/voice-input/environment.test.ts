import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  EnvironmentId,
  type EnvironmentSpeechModel,
} from "@onicode/contracts";
import { encodeSpeechPcmRequest } from "@onicode/shared/speech";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as RpcHttp from "../rpc/http.ts";
import {
  downloadSpeechSynthesisModel,
  finishOpenRouterSignIn,
  getCloudSpeechKeys,
  installEnvironmentSpeechModel,
  isSpeechModelBusyError,
  requireCloudSpeechKey,
  startSpeechSynthesis,
  transcribeCloudPcm,
  transcribeEnvironmentPcm,
} from "./environment.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const PREPARED: PreparedConnection = {
  environmentId: ENVIRONMENT_ID,
  label: "Remote environment",
  httpBaseUrl: "https://remote.example.test",
  socketUrl: "wss://remote.example.test/ws",
  httpAuthorization: { _tag: "Bearer", token: "token" },
  target: new BearerConnectionTarget({
    environmentId: ENVIRONMENT_ID,
    label: "Remote environment",
    connectionId: "connection-1",
  }),
};

const model = (
  state: EnvironmentSpeechModel["state"],
  active: boolean,
): EnvironmentSpeechModel => ({
  id: "voxtral-mini",
  name: "Voxtral Mini",
  description: "",
  size: 1,
  languages: ["en"],
  accuracy: 1,
  speed: 1,
  recommended: false,
  supportsStreaming: false,
  supportsLanguageDetection: false,
  supportsTranslation: false,
  active,
  state,
});

describe("installEnvironmentSpeechModel", () => {
  it.effect.each([
    {
      name: "selects the model once its download finishes",
      downloaded: model("installed", false),
      selects: true,
    },
  ])("$name", ({ downloaded, selects }) =>
    Effect.gen(function* () {
      const paths: string[] = [];
      const client = HttpClient.make((request) => {
        const path = new URL(request.url).pathname;
        paths.push(path);
        const answer = path.endsWith("/select") ? model("installed", true) : downloaded;
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json({ models: [answer] })),
        );
      });

      const { models } = yield* installEnvironmentSpeechModel(PREPARED, downloaded.id).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );

      expect(paths).toEqual([
        "/api/voice/models/download",
        ...(selects ? ["/api/voice/models/select"] : []),
      ]);
      expect(models[0]?.active).toBe(selects || downloaded.active);
    }),
  );
});

const SPEECH_TARGET = new PrimaryConnectionTarget({
  environmentId: "environment-speech" as never,
  label: "Speech",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const SPEECH_PREPARED: PreparedConnection = {
  environmentId: SPEECH_TARGET.environmentId,
  label: SPEECH_TARGET.label,
  httpBaseUrl: SPEECH_TARGET.httpBaseUrl,
  socketUrl: SPEECH_TARGET.wsBaseUrl,
  httpAuthorization: { _tag: "Bearer", token: "token" },
  target: SPEECH_TARGET,
};

const start = (response: Response) =>
  startSpeechSynthesis(SPEECH_PREPARED, "local", {
    text: "Hello",
    model: "",
    voice: "",
    speed: 1,
    language: "en",
  }).pipe(Effect.provide(RpcHttp.layerRemoteHttpClient(() => Promise.resolve(response))));

describe("startSpeechSynthesis", () => {
  it.effect("returns the environment's stream URL and token for the started synthesis", () =>
    Effect.gen(function* () {
      expect(yield* start(Response.json({ token: "stream-token" }))).toEqual({
        url: "https://environment.example.test/api/voice/synthesis/audio?token=stream-token",
        token: "stream-token",
      });
    }),
  );

  it.effect("fails with the environment's speech error instead of a fetch failure", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        start(
          Response.json(
            { _tag: "SpeechSynthesisError", provider: "local", reason: "missing-model" },
            { status: 422 },
          ),
        ),
      );
      expect(error._tag).toBe("SpeechSynthesisError");
      expect(error.message).toBe("Download a local speech model in Settings → Voice.");
    }),
  );
});

describe("transcribeCloudPcm", () => {
  it.effect("scales HTTP request timeout with audio length above the 130-second floor", () =>
    Effect.gen(function* () {
      let started = Deferred.makeUnsafe<void>();
      let reply = Deferred.makeUnsafe<Response>();
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(started, undefined);
          return HttpClientResponse.fromWeb(request, yield* Deferred.await(reply));
        }),
      );

      // 6 minutes of 16 kHz mono Float32 PCM => 370s client timeout (6m + 10s margin).
      const sixMinutesPcm = new Uint8Array(16_000 * Float32Array.BYTES_PER_ELEMENT * 6 * 60);
      const longFiber = yield* transcribeCloudPcm(
        SPEECH_PREPARED,
        "openai",
        sixMinutesPcm,
        DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        () => true,
      ).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust("5 minutes");
      expect(longFiber.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(reply, Response.json({ text: "long cloud transcript" }));
      expect(yield* Fiber.join(longFiber)).toEqual({ text: "long cloud transcript" });

      // 6 minutes of 16 kHz mono 16-bit PCM => same 370s client timeout (2 bytes/sample).
      started = Deferred.makeUnsafe<void>();
      reply = Deferred.makeUnsafe<Response>();
      const sixMinutesPcm16 = {
        s16le: new Uint8Array(16_000 * Int16Array.BYTES_PER_ELEMENT * 6 * 60),
      };
      const longPcm16Fiber = yield* transcribeCloudPcm(
        SPEECH_PREPARED,
        "openai",
        sixMinutesPcm16,
        DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        () => true,
      ).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust("5 minutes");
      expect(longPcm16Fiber.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(reply, Response.json({ text: "long s16le transcript" }));
      expect(yield* Fiber.join(longPcm16Fiber)).toEqual({ text: "long s16le transcript" });

      // 6-minute recording still times out once its full scaled budget (370s) elapses.
      started = Deferred.makeUnsafe<void>();
      reply = Deferred.makeUnsafe<Response>();
      const timedOutLongFiber = yield* transcribeCloudPcm(
        SPEECH_PREPARED,
        "openai",
        sixMinutesPcm,
        DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        () => true,
      ).pipe(Effect.flip, Effect.provideService(HttpClient.HttpClient, client), Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust("370 seconds");
      expect((yield* Fiber.join(timedOutLongFiber))._tag).toBe("RemoteEnvironmentAuthTimeoutError");

      // Short recordings keep the 130-second timeout floor.
      started = Deferred.makeUnsafe<void>();
      reply = Deferred.makeUnsafe<Response>();
      const shortPcm = new Uint8Array(new Float32Array([0, 0.5]).buffer);
      const shortFiber = yield* transcribeCloudPcm(
        SPEECH_PREPARED,
        "openai",
        shortPcm,
        DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        () => true,
      ).pipe(Effect.flip, Effect.provideService(HttpClient.HttpClient, client), Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust("130 seconds");
      expect((yield* Fiber.join(shortFiber))._tag).toBe("RemoteEnvironmentAuthTimeoutError");
    }),
  );
});

describe("isSpeechModelBusyError", () => {
  it.effect.each([
    { reason: "speech_busy", busy: true },
    { reason: "invalid_command", busy: false },
  ])("is $busy when a model download is refused with $reason", ({ reason, busy }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        downloadSpeechSynthesisModel(SPEECH_PREPARED, "kokoro").pipe(
          Effect.provide(
            RpcHttp.layerRemoteHttpClient(() =>
              Promise.resolve(
                Response.json(
                  {
                    _tag: "EnvironmentRequestInvalidError",
                    code: "invalid_request",
                    reason,
                    traceId: "trace-1",
                  },
                  { status: 400 },
                ),
              ),
            ),
          ),
        ),
      );
      expect(isSpeechModelBusyError(error)).toBe(busy);
    }),
  );
});

describe("transcribeEnvironmentPcm", () => {
  const s16le = new Uint8Array(new Int16Array([16384, -32768]).buffer);
  it.effect("uploads 16-bit PCM as recorded", () =>
    Effect.gen(function* () {
      let body: ArrayBuffer | undefined;
      yield* transcribeEnvironmentPcm(
        {
          ...SPEECH_PREPARED,
          descriptor: {
            environmentId: SPEECH_PREPARED.environmentId,
            label: "Speech",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "1.0.0",
            capabilities: {},
          },
        },
        { s16le },
        DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        () => true,
      ).pipe(
        Effect.provide(
          RpcHttp.layerRemoteHttpClient(async (input, init) => {
            body = await new Request(input, init).arrayBuffer();
            return Response.json({ text: "hello" });
          }),
        ),
      );
      expect(new Uint8Array(body!)).toEqual(
        encodeSpeechPcmRequest({ s16le }, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS),
      );
    }),
  );
});

describe("finishOpenRouterSignIn", () => {
  it.effect("fails with the environment's sign-in error instead of a fetch failure", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        finishOpenRouterSignIn(SPEECH_PREPARED, "state", "code").pipe(
          Effect.provide(
            RpcHttp.layerRemoteHttpClient(() =>
              Promise.resolve(
                Response.json(
                  { _tag: "OpenRouterSignInError", reason: "rejected" },
                  { status: 422 },
                ),
              ),
            ),
          ),
        ),
      );
      expect(error._tag).toBe("OpenRouterSignInError");
      expect(error.message).toBe("OpenRouter didn’t accept this sign-in. Sign in again.");
    }),
  );
});

describe("requireCloudSpeechKey", () => {
  it.effect("asks the server to warm the OpenRouter catalog only when starting OpenRouter", () =>
    Effect.gen(function* () {
      const urls: string[] = [];
      const httpLayer = RpcHttp.layerRemoteHttpClient((input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        urls.push(`${url.pathname}${url.search}`);
        return Promise.resolve(
          Response.json({ openai: true, xai: false, openrouter: true, elevenlabs: false }),
        );
      });

      yield* getCloudSpeechKeys(SPEECH_PREPARED).pipe(Effect.provide(httpLayer));
      yield* requireCloudSpeechKey(SPEECH_PREPARED, "openai").pipe(Effect.provide(httpLayer));
      yield* requireCloudSpeechKey(SPEECH_PREPARED, "openrouter").pipe(Effect.provide(httpLayer));

      expect(urls).toEqual([
        "/api/voice/cloud/keys",
        "/api/voice/cloud/keys",
        "/api/voice/cloud/keys?warm=openrouter",
      ]);
    }),
  );
});
