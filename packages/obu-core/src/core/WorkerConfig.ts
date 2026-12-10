import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

import type {
  BrowserTarget,
  InitPayload,
  PersonalBrowserSpec,
  WorkerLane,
} from "../rpc/schemas.ts";

/** The ambient `OBU_*` knobs, raw: unset is `undefined`, set-but-empty is `""`. */
export interface ObuEnv {
  readonly proxy: string | undefined;
  readonly timezone: string | undefined;
  readonly locale: string | undefined;
  readonly chromeFlags: string | undefined;
  readonly consent: string | undefined;
  readonly webgl: string | undefined;
  readonly gpu: string | undefined;
  readonly media: string | undefined;
  readonly noise: string | undefined;
  readonly perms: string | undefined;
  readonly audio: string | undefined;
  readonly fresh: string | undefined;
  readonly profileDir: string | undefined;
  readonly incognito: string | undefined;
  readonly noWarming: string | undefined;
  readonly endpointPath: string | undefined;
  readonly dbgOwnership: string | undefined;
  readonly dbgWorkers: string | undefined;
  readonly dumpInject: string | undefined;
  readonly rbDebug: string | undefined;
  readonly chromePath: string | undefined;
}

export const DEFAULT_IDLE_TIMEOUT_SECS = 600;

export class WorkerConfig extends Context.Service<
  WorkerConfig,
  {
    readonly buildHash: string;
    readonly home: string;
    readonly sessionName: string;
    readonly target: BrowserTarget;
    /** `real` drives a browser a person uses (panel, personal); `agent` one of the worker's own. */
    readonly lane: WorkerLane;
    readonly personal: PersonalBrowserSpec | undefined;
    readonly chromePath: string | undefined;
    readonly env: ObuEnv;
    readonly idleTimeoutSecs: number;
    /** `OBU_MAIN_WORLD=1`: every driver read stays in the page's world. */
    readonly mainWorld: boolean;
  }
>()("@onicode/obu-core/core/WorkerConfig") {}

type Environment = Readonly<Record<string, string | undefined>>;

const readEnv = (env: Environment): ObuEnv => ({
  proxy: env.OBU_PROXY,
  timezone: env.OBU_TZ,
  locale: env.OBU_LOCALE,
  chromeFlags: env.OBU_CHROME_FLAGS,
  consent: env.OBU_CONSENT,
  webgl: env.OBU_WEBGL,
  gpu: env.OBU_GPU,
  media: env.OBU_MEDIA,
  noise: env.OBU_NOISE,
  perms: env.OBU_PERMS,
  audio: env.OBU_AUDIO,
  fresh: env.OBU_FRESH,
  profileDir: env.OBU_PROFILE_DIR,
  incognito: env.OBU_INCOGNITO,
  noWarming: env.OBU_NO_WARMING,
  endpointPath: env.OBU_ENDPOINT_PATH,
  dbgOwnership: env.OBU_DBG_OWNERSHIP,
  dbgWorkers: env.OBU_DBG_WORKERS,
  dumpInject: env.OBU_DUMP_INJECT,
  rbDebug: env.OBU_RB_DEBUG,
  chromePath: env.CHROME_PATH,
});

const parseIdleTimeout = (raw: string | undefined): number => {
  const trimmed = raw?.trim() ?? "";
  return /^\d+$/.test(trimmed) && Number.isSafeInteger(Number(trimmed))
    ? Number(trimmed)
    : DEFAULT_IDLE_TIMEOUT_SECS;
};

/** The worker's configuration from its `Init` and the environment it was started with, read once. */
export const fromInit = (init: InitPayload, env: Environment): WorkerConfig["Service"] =>
  WorkerConfig.of({
    buildHash: init.buildHash,
    home: init.home,
    sessionName: init.sessionName,
    target: init.target,
    lane: init.target === "isolated" ? "agent" : "real",
    personal: init.personal,
    chromePath: init.chromePath,
    env: readEnv(env),
    idleTimeoutSecs: parseIdleTimeout(env.OBU_IDLE_TIMEOUT),
    mainWorld: env.OBU_MAIN_WORLD === "1",
  });

export const layer = (init: InitPayload, env: Environment) =>
  Layer.succeed(WorkerConfig, fromInit(init, env));
