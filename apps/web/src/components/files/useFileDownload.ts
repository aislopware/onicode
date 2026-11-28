import { scopeThreadRef } from "@onicode/client-runtime/environment";
import { thrownErrorMessage } from "@onicode/client-runtime/errors";
import { squashAtomCommandFailure } from "@onicode/client-runtime/state/runtime";
import { AuthFilesystemReadScope, type EnvironmentId, type ThreadId } from "@onicode/contracts";
import { useGT } from "gt-react";

import { resolveAssetUrl } from "~/assets/assetUrls";
import { useComposerDraftStore } from "~/composerDraftStore";
import { m } from "~/i18n/messages";
import { assetEnvironment } from "~/state/assets";
import { readPreparedConnection, useEnvironmentScope } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

import { downloadMedia } from "../media/mediaContent";
import { toastManager } from "../ui/toast";

// A slow remote download can be pressed again before it lands; one per file is enough.
const downloading = new Set<string>();

/**
 * Saves a host file by its absolute path. A draft, null or still in the draft store, has no thread
 * yet; servers older than draft downloads sign a draft's file only for previewable types.
 */
export function useFileDownload(environmentId: EnvironmentId | null, threadId: ThreadId | null) {
  const gt = useGT();
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  if (!canReadFiles || environmentId === null) return null;
  return (cwd: string, filePath: string | Promise<string>): Promise<void> => {
    let key: string | null = null;
    return (async () => {
      const path = await filePath;
      const pathKey = JSON.stringify([environmentId, path]);
      if (downloading.has(pathKey)) return;
      key = pathKey;
      downloading.add(key);
      const httpBaseUrl = readPreparedConnection(environmentId)?.httpBaseUrl;
      if (!httpBaseUrl) throw new Error(gt("Reconnect to the environment and try again."));
      const liveThreadId =
        threadId !== null &&
        useComposerDraftStore
          .getState()
          .getDraftThreadByRef(scopeThreadRef(environmentId, threadId)) === null
          ? threadId
          : null;
      const result = await createUrl({
        environmentId,
        input: {
          resource:
            liveThreadId === null
              ? { _tag: "draft-workspace-file", cwd, path, disposition: "attachment" }
              : { _tag: "media-file", threadId: liveThreadId, path, disposition: "attachment" },
        },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      const url = resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
      if (!url) throw new Error(gt("The file could not be loaded. Try again."));
      await downloadMedia(url, path.split(/[\\/]/).at(-1) || path);
    })()
      .catch((cause: unknown) => {
        toastManager.add({
          type: "error",
          title: gt("Could not download file"),
          description: thrownErrorMessage(cause, m) ?? gt("Please try again."),
        });
      })
      .finally(() => {
        if (key !== null) downloading.delete(key);
      });
  };
}
