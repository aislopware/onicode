import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

const FakeObuRequest = Schema.Struct({
  id: Schema.optionalKey(Schema.Number),
  method: Schema.String,
  params: Schema.Unknown,
});
export type FakeObuRequest = typeof FakeObuRequest.Type;
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(FakeObuRequest));

export type FakeObuReply =
  | { readonly result: unknown }
  | { readonly error: { readonly code: number; readonly message: string; readonly data?: unknown } }
  /** Never answered (until the test answers it with `reply`). */
  | "pending"
  /** The child exits before answering. */
  | "exit";

export interface FakeObuChild {
  readonly index: number;
  /** Every frame the child received, in order. */
  readonly received: Array<FakeObuRequest>;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly exited: Deferred.Deferred<ChildProcessSpawner.ExitCode>;
  readonly reply: (
    id: number,
    reply: Exclude<FakeObuReply, "pending" | "exit">,
  ) => Effect.Effect<void>;
  readonly exit: Effect.Effect<void>;
}

/** Answers the handshake; everything else goes to `handle`. */
const defaultHandshake = (request: FakeObuRequest): FakeObuReply | undefined => {
  if (request.method === "hello")
    return { result: { protocol: 1, obu: "4.15.0", lane: "agent", activeTab: null } };
  if (request.method === "matcher.load") return { result: {} };
  return undefined;
};

/**
 * A ChildProcessSpawner whose children speak `obu data` from a script. `handle` answers each
 * request (after `defaultHandshake`, unless it answers the handshake itself); `children` lists
 * every spawn and `requests` streams every received frame with its child.
 */
export const makeFakeObu = Effect.fn("makeFakeObu")(function* (
  handle: (request: FakeObuRequest, child: FakeObuChild) => Effect.Effect<FakeObuReply>,
  options: { readonly handshake?: (request: FakeObuRequest) => FakeObuReply | undefined } = {},
) {
  const children: Array<FakeObuChild> = [];
  const requests = yield* Queue.unbounded<{
    readonly child: FakeObuChild;
    readonly request: FakeObuRequest;
  }>();
  const handshake = options.handshake ?? defaultHandshake;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const commandOptions = command._tag === "StandardCommand" ? command.options : undefined;
      const exit = Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0)).pipe(
        Effect.andThen(Queue.end(stdout)),
        Effect.asVoid,
      );
      const write = (frame: unknown) =>
        Queue.offer(stdout, encoder.encode(`${JSON.stringify(frame)}\n`)).pipe(Effect.asVoid);
      const child: FakeObuChild = {
        index: children.length,
        received: [],
        args: command._tag === "StandardCommand" ? command.args.map(String) : [],
        env: (commandOptions?.env ?? {}) as Readonly<Record<string, string | undefined>>,
        exited,
        reply: (id, reply) => write({ jsonrpc: "2.0", id, ...reply }),
        exit,
      };
      children.push(child);
      let buffered = "";
      const onFrame = Effect.fnUntraced(function* (request: FakeObuRequest) {
        child.received.push(request);
        yield* Queue.offer(requests, { child, request });
        if (request.id === undefined) return;
        const reply = handshake(request) ?? (yield* handle(request, child));
        if (reply === "pending") return;
        if (reply === "exit") return yield* exit;
        yield* child.reply(request.id, reply);
      });
      yield* Effect.addFinalizer(() => exit);
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(40_000 + children.length),
        exitCode: Deferred.await(exited),
        exitStatus: Deferred.await(exited).pipe(
          Effect.map((code) => ({ _tag: "Exited", code }) as const),
        ),
        isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
        kill: () => exit,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: Uint8Array) =>
          Effect.gen(function* () {
            buffered += decoder.decode(chunk);
            let newline = buffered.indexOf("\n");
            while (newline >= 0) {
              const line = buffered.slice(0, newline);
              buffered = buffered.slice(newline + 1);
              if (line.trim() !== "") yield* onFrame(decodeRequest(line));
              newline = buffered.indexOf("\n");
            }
          }),
        ),
        stdout: Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.fromQueue(stdout),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return {
    layer: Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
    children,
    requests,
  };
});
