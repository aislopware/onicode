import type { ScopedThreadRef } from "@onicode/contracts";
import { T, useGT, plural, part } from "gt-react";
import { useFormattingLocale } from "~/i18n/I18nProvider";

import { anchorOpenHandlers, useOpenLink } from "~/browser/useOpenLink";

import type { PullRequestReplyAvailability } from "./pullRequestDetail.logic";

export function PullRequestMoreReplies({
  moreReplies,
  hasMoreReplies,
  url,
  threadRef,
}: PullRequestReplyAvailability & { readonly threadRef: ScopedThreadRef | null }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const openLink = useOpenLink(threadRef);
  if (!hasMoreReplies) return null;
  return (
    <div className="flex flex-wrap items-baseline gap-2 py-1 text-xs text-muted-foreground">
      <span>
        {moreReplies > 0
          ? gt`${plural({ count: moreReplies }, { one: part`${{ formatted: moreReplies.toLocaleString(locale) }} more reply`, other: part`${{ formatted: moreReplies.toLocaleString(locale) }} more replies` })}`
          : gt`More replies`}
      </span>
      {url ? (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="hover:text-foreground hover:underline"
          {...anchorOpenHandlers(openLink, url)}
        >
          <T>View on host</T>
        </a>
      ) : null}
    </div>
  );
}
