import {
  ONICODE_PROJECT_FILE_NAME,
  type EnvironmentId,
  type ProjectReadFileResult,
  type OniProjectFile,
} from "@onicode/contracts";
import { parseOniProjectFile } from "@onicode/shared/oniProjectFile";
import { executeAtomQuery } from "@onicode/client-runtime/state/runtime";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import {
  getProjectFileQueryAtom,
  resolveProjectFileQueryData,
} from "~/components/files/projectFilesQueryState";
import { appAtomRegistry } from "~/rpc/atomRegistry";

function toOniProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  result: ProjectReadFileResult | null,
): OniProjectFile | null {
  const data = resolveProjectFileQueryData(
    environmentId,
    workspaceRoot,
    ONICODE_PROJECT_FILE_NAME,
    result,
  );
  if (data === null || data.exists === false || data.truncated) return null;
  return parseOniProjectFile(data.contents);
}

// Matches the destination read bound used when a draft changes project or machine.
const REFRESH_WAIT_MS = 5_000;

/** With `refresh`, a cached copy does not answer: the read waits for the file again. */
export async function readOniProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  options: { readonly refresh?: boolean; readonly signal?: AbortSignal | undefined } = {},
): Promise<OniProjectFile | null> {
  const query = getProjectFileQueryAtom(environmentId, workspaceRoot, ONICODE_PROJECT_FILE_NAME);
  // A refresh that fails, or stalls on a reconnecting host, keeps the last file read.
  const lastRead = Option.getOrNull(AsyncResult.value(appAtomRegistry.get(query)));
  const refreshWait = AbortSignal.timeout(REFRESH_WAIT_MS);
  const result = await executeAtomQuery(appAtomRegistry, query, {
    reportDefect: false,
    reportFailure: false,
    refresh: options.refresh ?? false,
    signal:
      lastRead === null
        ? options.signal
        : AbortSignal.any(options.signal ? [options.signal, refreshWait] : [refreshWait]),
  });
  return toOniProjectFile(
    environmentId,
    workspaceRoot,
    result._tag === "Success" ? result.value : lastRead,
  );
}

const PROJECT_FILE_CURRENT_MS = 30_000;

/**
 * The project's onicode.json from an earlier read, or `undefined` when none has loaded yet. A
 * copy that is refetching or older than `PROJECT_FILE_CURRENT_MS`, so the file may have changed, is
 * not `current`.
 */
export function peekOniProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): { readonly projectFile: OniProjectFile | null; readonly current: boolean } | undefined {
  const result = appAtomRegistry.get(
    getProjectFileQueryAtom(environmentId, workspaceRoot, ONICODE_PROJECT_FILE_NAME),
  );
  return AsyncResult.isSuccess(result)
    ? {
        projectFile: toOniProjectFile(environmentId, workspaceRoot, result.value),
        current: !result.waiting && Date.now() - result.timestamp < PROJECT_FILE_CURRENT_MS,
      }
    : undefined;
}
