// oxlint-disable effecttsgo/node-builtin-import -- agent-tab.json lives inside the session directory under platform path rules.
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { CdpClient } from "../cdp/CdpClient.ts";
import { stringAt } from "../cdp/json.ts";
import * as ObuPaths from "../core/ObuPaths.ts";
import * as SecureFs from "../core/SecureFs.ts";

export const OWN_TAB_CAP = 16;
export const AGENT_TAB_FILE = "agent-tab.json";

export interface AgentTabRecord {
  readonly current?: string;
  readonly own: ReadonlyArray<string>;
}

const AgentTabSchema = Schema.Struct({
  current: Schema.optionalKey(Schema.String),
  own: Schema.optionalKey(Schema.Array(Schema.String)),
});

const decodeAgentTab = Schema.decodeEffect(Schema.fromJsonString(AgentTabSchema));
const encodeAgentTab = Schema.encodeEffect(Schema.fromJsonString(AgentTabSchema, { space: 2 }));

export const agentTabRecordPath = (sessionDir: string): string =>
  NodePath.join(sessionDir, AGENT_TAB_FILE);

export const emptyAgentTabRecord: AgentTabRecord = { own: [] };

const dedupeCap = (ids: ReadonlyArray<string>): ReadonlyArray<string> => {
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const id of ids) {
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.length <= OWN_TAB_CAP ? out : out.slice(out.length - OWN_TAB_CAP);
};

export const recordTab = (
  record: AgentTabRecord,
  targetId: string,
  owned: boolean,
): AgentTabRecord => {
  const nextOwn = owned ? dedupeCap([...record.own, targetId]) : dedupeCap(record.own);
  return {
    current: targetId,
    own: nextOwn,
  };
};

export const ownTabsOf = (record: AgentTabRecord): ReadonlyArray<string> => record.own;

export const pruneDeadTabs = (
  record: AgentTabRecord,
  liveTargetIds: ReadonlySet<string>,
): AgentTabRecord => {
  const own = record.own.filter((id) => liveTargetIds.has(id));
  const current =
    record.current !== undefined && liveTargetIds.has(record.current) ? record.current : undefined;
  return {
    ...(current === undefined ? {} : { current }),
    own,
  };
};

export const removeClosedTabs = (
  record: AgentTabRecord,
  closedIds: ReadonlySet<string>,
): AgentTabRecord => {
  const own = record.own.filter((id) => !closedIds.has(id));
  const current =
    record.current !== undefined && !closedIds.has(record.current) ? record.current : undefined;
  return {
    ...(current === undefined ? {} : { current }),
    own,
  };
};

export const readAgentTabRecord = Effect.fn("AgentTab.read")(function* () {
  const paths = yield* ObuPaths.ObuPaths;
  const fs = yield* SecureFs.SecureFs;
  const file = agentTabRecordPath(paths.sessionDir);
  const bytes = yield* Effect.result(fs.readFileNoFollow(file));
  if (Result.isFailure(bytes)) return emptyAgentTabRecord;
  const decoded = yield* Effect.result(decodeAgentTab(new TextDecoder().decode(bytes.success)));
  if (Result.isFailure(decoded)) return emptyAgentTabRecord;
  const raw = decoded.success;
  const own = dedupeCap(raw.own ?? []);
  const record: AgentTabRecord = {
    ...(raw.current === undefined ? {} : { current: raw.current }),
    own,
  };
  return record;
});

export const writeAgentTabRecord = Effect.fn("AgentTab.write")(function* (record: AgentTabRecord) {
  const paths = yield* ObuPaths.ObuPaths;
  const fs = yield* SecureFs.SecureFs;
  const file = agentTabRecordPath(paths.sessionDir);
  const encoded = yield* Effect.result(
    encodeAgentTab({
      ...(record.current === undefined ? {} : { current: record.current }),
      own: [...dedupeCap(record.own)],
    }),
  );
  if (Result.isFailure(encoded)) return false;
  yield* fs.createDirAll(paths.sessionDir).pipe(Effect.ignore);
  const written = yield* Effect.result(fs.writeFile(file, encoded.success));
  return Result.isSuccess(written);
});

export const forgetEmptyRecord = Effect.fn("AgentTab.forgetEmpty")(function* (
  record: AgentTabRecord,
) {
  if (record.current !== undefined || record.own.length > 0) return false;
  const paths = yield* ObuPaths.ObuPaths;
  const fs = yield* SecureFs.SecureFs;
  yield* fs.remove(agentTabRecordPath(paths.sessionDir)).pipe(Effect.ignore);
  return true;
});

export const rememberTab = Effect.fn("AgentTab.rememberTab")(function* (targetId: string) {
  const existing = yield* readAgentTabRecord();
  const next = recordTab(existing, targetId, false);
  yield* writeAgentTabRecord(next);
  return next;
});

export const rememberOpenedTab = Effect.fn("AgentTab.rememberOpenedTab")(function* (
  targetId: string,
) {
  const existing = yield* readAgentTabRecord();
  const next = recordTab(existing, targetId, true);
  yield* writeAgentTabRecord(next);
  return next;
});

export const createTargetTab = Effect.fn("AgentTab.createTargetTab")(function* (
  browser: CdpClient,
  url = "about:blank",
  browserContextId?: string,
) {
  const reply = yield* browser.send("Target.createTarget", {
    url,
    ...(browserContextId === undefined ? {} : { browserContextId }),
  });
  return stringAt(reply, "targetId");
});
