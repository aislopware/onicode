import {
  CODE_MODE_MANIFEST_TRUNCATED,
  codeModeApprovalRows,
  codeModeCardNotes,
  codeModeScriptPreview,
} from "@onicode/client-runtime/state/thread-requests";
import type { CodeModeCard } from "@onicode/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ShieldIcon } from "~/icons";
import { useState } from "react";
import { InlineButton } from "../ui/button";

/** A script approval's code and the calls it would make, under its question. */
export function CodeModeApprovalDetails({ card }: { card: CodeModeCard }) {
  const m = useMessages();
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const preview = codeModeScriptPreview(card.script, expanded);
  const notes = codeModeCardNotes(card, m);
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-approval-detail="code-mode">
      <pre className="max-w-full overflow-x-auto rounded-md bg-muted/50 px-2 py-1.5 font-mono text-xs text-foreground select-text">
        <code>{preview.text}</code>
      </pre>
      {preview.hiddenLines > 0 ? (
        <InlineButton tone="muted" className="self-start" onClick={() => setExpanded(true)}>
          <T>Show the whole script</T>
        </InlineButton>
      ) : null}
      <dl className="grid min-w-0 grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
        {codeModeApprovalRows(card, m).map((row, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- rows never reorder and two calls may read alike
          <div key={index} className="contents">
            <dt className="inline-flex items-center gap-1 text-foreground/80">
              {row.asks ? (
                <ShieldIcon aria-label={gt`Asks`} className="size-3 shrink-0 text-warning" />
              ) : null}
              {row.access}
            </dt>
            <dd className="min-w-0 select-text wrap-anywhere">
              <code className="font-mono text-foreground">{row.op}</code>
              {row.target ? <span className="ms-2">{row.target}</span> : null}
            </dd>
          </div>
        ))}
      </dl>
      {card.manifestTruncated ? <p className="text-xs">{m(CODE_MODE_MANIFEST_TRUNCATED)}</p> : null}
      {notes.length > 0 ? (
        <dl className="grid min-w-0 grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          {notes.map((note) => (
            <div key={note.label} className="contents">
              <dt className="text-foreground/80">{note.label}</dt>
              <dd className="min-w-0 select-text wrap-anywhere">
                {note.items.length > 0 ? (
                  <code className="font-mono text-foreground">{note.items.join(", ")}</code>
                ) : null}
                {note.detail ? (
                  <span className={note.items.length > 0 ? "ms-2" : undefined}>{note.detail}</span>
                ) : null}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
    </div>
  );
}
