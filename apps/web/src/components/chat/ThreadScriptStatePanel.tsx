import { useAtomValue } from "@effect/atom-react";
import { formatBytes } from "@onicode/client-runtime/byteSize";
import type { EnvironmentServerConfig } from "@onicode/client-runtime/connection";
import type { EnvironmentId, ThreadId } from "@onicode/contracts";
import { T, useGT, useMessages } from "gt-react";

import { EraserIcon, PinIcon } from "~/icons";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { useServerConfig } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { scriptStateEnvironment } from "../../state/scriptState";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { clearThreadScriptState } from "./clearThreadScriptState";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS } from "./threadDetailsPanelStyles";

// State outlives the Labs switch, so the panel follows the server's support, not the setting.
const keepsScriptState = (config: EnvironmentServerConfig | undefined) =>
  config?.environment.capabilities.codeMode === true;

/** What the thread's scripts saved for later runs, and the way to drop it. */
export function ThreadScriptStatePanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const supported = useServerConfig(props.environmentId, keepsScriptState);
  const canClear = useAtomValue(scriptStateEnvironment.clear.permissionAtom(props.environmentId));
  const { data } = useEnvironmentQuery(
    supported
      ? scriptStateEnvironment.read({
          environmentId: props.environmentId,
          input: { threadId: props.threadId },
        })
      : null,
    m,
  );
  if (
    data === null ||
    (data.values.length === 0 && data.declarations.length === 0 && data.packages.length === 0)
  )
    return null;
  return (
    <ThreadDetailsSection
      headingId="thread-details-script-state-heading"
      title={gt`Script state · ${{ size: formatBytes(data.totalBytes, locale, m) }}`}
      data-thread-script-state-panel
      actions={
        <SharedTooltipTrigger
          render={
            <ThreadDetailsControl
              size="icon-xs"
              variant="ghost"
              part="icon"
              aria-label={gt`Clear script state`}
              disabled={!canClear}
              onClick={() =>
                void clearThreadScriptState({
                  environmentId: props.environmentId,
                  threadId: props.threadId,
                })
              }
            >
              <EraserIcon className="size-3.5" />
            </ThreadDetailsControl>
          }
          label={
            <>
              <T>Clear script state</T>
            </>
          }
        />
      }
    >
      <ul className="m-0 max-h-[13.5rem] list-none overflow-y-auto p-0 text-xs">
        {data.values.map((value) => (
          <li
            key={`value:${value.name}`}
            className={cn("flex min-w-0 items-center py-1", THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS)}
          >
            <code className="min-w-0 flex-1 truncate font-mono text-foreground/80">
              {value.name}
            </code>
            {value.pinned ? (
              <PinIcon aria-label={gt`Pinned`} className="size-3 shrink-0 text-muted-foreground" />
            ) : null}
            <span className="shrink-0 text-2xs text-muted-foreground">
              {value.type} · {formatBytes(value.size, locale, m)}
            </span>
          </li>
        ))}
        {data.declarations.map((declaration) => (
          <li
            key={`declaration:${declaration.name}`}
            className={cn("flex min-w-0 items-center py-1", THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS)}
          >
            <code className="min-w-0 flex-1 truncate font-mono text-foreground/80">
              {declaration.name}
            </code>
            <span className="shrink-0 text-2xs text-muted-foreground">
              <T context="a saved function or class a script declared">declaration</T>
            </span>
          </li>
        ))}
      </ul>
      {data.packages.length > 0 ? (
        <p className="truncate px-2.5 pt-1 text-2xs text-muted-foreground">
          {gt`npm: ${{ packages: data.packages.map((entry) => `${entry.name}@${entry.version}`).join(", ") }}`}
        </p>
      ) : null}
    </ThreadDetailsSection>
  );
}
