import {
  codeModeCardNotes,
  codeModeScriptPreview,
} from "@onicode/client-runtime/state/thread-requests";
import type { CodeModeCard } from "@onicode/contracts";
import { T, useMessages } from "gt-react";
import { useState } from "react";
import { InlineButton } from "../ui/button";

/** A script approval's code and notes, under its question. */
export function CodeModeApprovalDetails({ card }: { card: CodeModeCard }) {
  const m = useMessages();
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
      {notes.length > 0 ? (
        <dl className="grid min-w-0 grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          {notes.map((note) => (
            <div key={note.label} className="contents">
              <dt className="text-foreground/80">{note.label}</dt>
              <dd className="min-w-0 select-text wrap-anywhere">{note.detail}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </div>
  );
}
