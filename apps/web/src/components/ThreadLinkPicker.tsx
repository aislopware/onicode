import { scopedProjectKey, scopeProjectRef } from "@onicode/client-runtime/environment";
import { threadTitleText } from "@onicode/client-runtime/operations";
import { filterSearchableThreads } from "@onicode/client-runtime/state/thread-search";
import type { EnvironmentId, ThreadId } from "@onicode/contracts";
import { CheckIcon, MessageSquareIcon } from "~/icons";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";
import { useState } from "react";

import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { useConnectedEnvironmentIds, useEnvironment } from "~/state/environments";
import { useThreadSearch } from "~/state/queries";
import { textDirection } from "~/textDirection";

import { threadLinkCandidates, threadLinkMatcher } from "./ThreadLinkPicker.logic";
import { Command, CommandInput, CommandItem, CommandList } from "./ui/command";
import { PickerRowContent } from "./ui/picker-row-content";

type ThreadShell = ReturnType<typeof useVisibleThreadShells>[number];

/** Search over an environment's unarchived threads, to link one to a pull request or an issue. */
export function ThreadLinkPicker({
  environmentId,
  pending,
  isLinked,
  onSelect,
}: {
  environmentId: EnvironmentId;
  pending: boolean;
  isLinked: (thread: ThreadShell) => boolean;
  onSelect: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const threads = useVisibleThreadShells();
  const projects = useProjects();
  const otherEnvironmentIds = useConnectedEnvironmentIds().filter((id) => id !== environmentId);
  const environmentLabel = useEnvironment(environmentId)?.label ?? gt`this environment`;
  const [query, setQuery] = useState("");
  // Mounts older settled threads matching the query, which shells may leave out.
  const localSearch = useThreadSearch([environmentId], query, { titlesOnly: true });
  const otherSearch = useThreadSearch(otherEnvironmentIds, query, { titlesOnly: true });
  const projectNames = new Map(
    projects.map((project) => [
      scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
      project.title,
    ]),
  );
  const projectNameFor = (thread: ThreadShell) =>
    projectNames.get(scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)));
  const matches = threadLinkMatcher(query, locale);
  const { candidates, matchesElsewhere } = threadLinkCandidates(
    filterSearchableThreads(threads),
    environmentId,
    (thread) => matches(`${threadTitleText(thread.title, m)} ${projectNameFor(thread) ?? ""}`),
  );
  // An older match elsewhere only reaches the shells once its environment's search answers.
  const searchStatus = localSearch.isPending
    ? gt`Searching…`
    : localSearch.failed
      ? gt`Search failed`
      : otherSearch.isPending && !matchesElsewhere
        ? gt`Searching…`
        : null;
  return (
    <Command mode="none" value={query} onValueChange={setQuery} aria-label={gt`Choose a thread`}>
      <CommandInput placeholder={gt`Search threads or projects…`} disabled={pending} />
      <CommandList className="max-h-80 overflow-y-auto">
        {candidates.length === 0 ? (
          <div role="status" className="px-3 py-6 text-center text-sm text-muted-foreground">
            {searchStatus ??
              (matchesElsewhere ? (
                query.trim() === "" ? (
                  <T>
                    No active threads on <Var>{environmentLabel}</Var>. Threads on other
                    environments can't be linked here.
                  </T>
                ) : (
                  <T>
                    No matching active threads on <Var>{environmentLabel}</Var>. Threads on other
                    environments can't be linked here.
                  </T>
                )
              ) : (
                <T>No active threads found.</T>
              ))}
          </div>
        ) : (
          candidates.map((thread) => {
            const linked = isLinked(thread);
            const projectName = projectNameFor(thread);
            const title = threadTitleText(thread.title, m);
            return (
              <CommandItem
                key={thread.id}
                value={thread.id}
                disabled={pending || linked}
                onClick={() => onSelect(thread.id)}
              >
                <PickerRowContent
                  icon={<MessageSquareIcon aria-hidden className="size-4 shrink-0" />}
                  title={
                    <span className="truncate" dir={textDirection(title)}>
                      {title}
                    </span>
                  }
                  description={
                    projectName ? (
                      <span
                        className="truncate text-xs text-muted-foreground"
                        dir={textDirection(projectName)}
                      >
                        {projectName}
                      </span>
                    ) : null
                  }
                />
                {linked ? (
                  <>
                    <CheckIcon aria-hidden className="size-3.5" />
                    <span className="text-xs text-muted-foreground">
                      <T context="thread is linked">Linked</T>
                    </span>
                  </>
                ) : null}
              </CommandItem>
            );
          })
        )}
      </CommandList>
    </Command>
  );
}
