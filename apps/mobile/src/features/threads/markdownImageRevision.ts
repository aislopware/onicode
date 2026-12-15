import type { EnvironmentId, ThreadId } from "@onicode/contracts";
import { resolveFilesystemReadAccess } from "@onicode/client-runtime/state/filesystem";
import { useMessages } from "gt-react-native";
import { useContext, useMemo } from "react";

import { resolveMobileMarkdownMediaSource } from "../../lib/markdownMediaSource";
import type { MarkdownImageRevision } from "../../native/SelectableMarkdownText.types";
import { assetFileRevision } from "../../state/assets";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSession } from "../../state/session";
import {
  NO_WORKSPACE_MUTATION_ID_ATOM,
  WorkspaceMutationIdContext,
} from "./workspaceMutationIdContext";

/**
 * Inline workspace images follow the thread's workspace changes, as block images do: each
 * mounted one re-reads its file revision after every change, sharing block images' query.
 */
export function useMarkdownImageRevision(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly workspaceRoot: string | null;
  /** Captured bytes never resolve against the workspace. */
  readonly captured?: boolean;
}): MarkdownImageRevision | undefined {
  const { environmentId, threadId, workspaceRoot, captured } = props;
  const m = useMessages();
  const mutationIdAtom = useContext(WorkspaceMutationIdContext);
  const environment = useEnvironmentPresentation(environmentId);
  const session = useEnvironmentQuery(environmentSession.sessionStateAtom(environmentId));
  const { canReadFiles } = resolveFilesystemReadAccess(
    {
      isCatalogReady: environment.isReady,
      connection: environment.presentation?.connection ?? null,
      session: session.data,
      sessionError: session.error,
    },
    m,
  );
  return useMemo(() => {
    if (
      !canReadFiles ||
      mutationIdAtom === NO_WORKSPACE_MUTATION_ID_ATOM ||
      threadId === null ||
      captured
    ) {
      return undefined;
    }
    return (get, href) => {
      const media = resolveMobileMarkdownMediaSource(href, {
        threadId,
        workspaceRoot,
        imageEmbed: true,
      });
      if (media?.access !== "environment" || media.resource._tag !== "media-file") return null;
      const revision = get(mutationIdAtom);
      return revision === undefined
        ? null
        : assetFileRevision(get, environmentId, media.resource, revision);
    };
  }, [canReadFiles, captured, environmentId, mutationIdAtom, threadId, workspaceRoot]);
}
