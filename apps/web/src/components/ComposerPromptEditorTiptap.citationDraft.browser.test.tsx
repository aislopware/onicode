import { EnvironmentId, MessageId, ThreadId } from "@onicode/contracts";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@onicode/shared/assistantCitations";
import { createRef, useState } from "react";
import { expect, it } from "vite-plus/test";

import { page, userEvent } from "vite-plus/test/browser";

import { findAssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { act, render } from "../../test/render";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
} from "./ComposerPromptEditorTiptap";

const citation = {
  version: 1 as const,
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
  messageId: MessageId.make("source"),
  text: "hello",
  start: 0,
  end: 5,
  prefix: "",
  suffix: "",
};
const promptBefore = `See ${serializeAssistantCitation(citation)} `;

function Composer({
  question,
  editorRef,
  disabled = false,
  send = "clears",
  initialPrompt = promptBefore,
}: {
  question: boolean;
  editorRef: React.RefObject<ComposerPromptEditorHandle | null>;
  disabled?: boolean;
  send?: "clears" | "blocked" | "refusedLater";
  initialPrompt?: string;
}) {
  const [prompt, setPrompt] = useState(initialPrompt);
  const [cursor, setCursor] = useState(0);
  const [answer, setAnswer] = useState("");
  const citeSelection = () => {
    const citationText = `${serializeAssistantCitation(citation)} `;
    const boundary = prompt.length > 0 && !/\s$/.test(prompt) ? " " : "";
    const nextValue = `${prompt}${boundary}${citationText}`;
    const sourceAnchor = findAssistantCitationSourceAnchor(document, citation);
    if (!sourceAnchor) throw new Error("Citation source did not resolve");
    editorRef.current?.requestCitationComment({
      previousValue: prompt,
      value: nextValue,
      citationStart: prompt.length + boundary.length,
      sourceAnchor,
      insertedSpaces: { before: boundary !== "", after: true },
    });
    setPrompt(nextValue);
    setCursor(nextValue.length);
  };
  return (
    <>
      <div data-assistant-citation-viewport="">
        <p
          data-assistant-citation-source={citation.messageId}
          data-assistant-citation-environment={citation.environmentId}
          data-assistant-citation-thread={citation.threadId}
        >
          hello world
        </p>
      </div>
      <button type="button" onClick={citeSelection}>
        Cite
      </button>
      <output data-prompt={prompt} data-answer={answer} />
      <ComposerPromptEditor
        editorRef={editorRef}
        value={question ? answer : prompt}
        cursor={question ? 0 : cursor}
        contextRecords={new Map()}
        skills={[]}
        disabled={disabled}
        placeholder=""
        onChange={(next, nextCursor) => {
          if (question) {
            setAnswer(next);
          } else {
            setPrompt(next);
            setCursor(nextCursor);
          }
        }}
        onCitationDraftSave={(replacedValue, savedValue) => {
          if (replacedValue === prompt) setPrompt(savedValue);
        }}
        onCitationSubmitAndSend={() => {
          if (send === "blocked") return false;
          if (send === "clears") setPrompt("");
          return true;
        }}
        onPaste={() => {}}
      />
    </>
  );
}

it("clears the sent prompt when an empty citation comment sends it", async () => {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  await using screen = await render(<Composer question={false} editorRef={editorRef} />);

  const sourceAnchor = findAssistantCitationSourceAnchor(document, citation);
  if (!sourceAnchor) throw new Error("Citation source did not resolve");
  await act(async () =>
    editorRef.current?.requestCitationComment({
      previousValue: "See ",
      value: promptBefore,
      citationStart: "See ".length,
      sourceAnchor,
      insertedSpaces: { before: false, after: true },
    }),
  );
  const comment = page.getByLabelText("Comment on selected text");
  await expect.element(comment).toHaveFocus();
  await userEvent.keyboard("{Control>}{Enter}{/Control}");

  await expect.element(comment).not.toBeInTheDocument();
  await expect.element(page.getByTestId("composer-editor")).toHaveFocus();
  await expect.element(screen.getByRole("status")).toHaveAttribute("data-prompt", "");
});

it.each([
  {
    label: "{Enter}",
    typed: "note",
    close: "{Enter}",
    confirmDiscard: false,
    prompt: `See ${serializeAssistantCitation(withAssistantCitationComment(citation, "note"))} x`,
  },
  {
    label: "{Escape} on an empty comment",
    typed: "",
    close: "{Escape}",
    confirmDiscard: false,
    prompt: "See x",
  },
  {
    label: "confirming Discard after {Escape}",
    typed: "note",
    close: "{Escape}",
    confirmDiscard: true,
    prompt: "See x",
  },
])(
  "has focus back in the composer the moment $label closes a new citation's comment",
  async ({ typed, close, confirmDiscard, prompt }) => {
    const editorRef = createRef<ComposerPromptEditorHandle>();
    await using screen = await render(<Composer question={false} editorRef={editorRef} />);

    const sourceAnchor = findAssistantCitationSourceAnchor(document, citation);
    if (!sourceAnchor) throw new Error("Citation source did not resolve");
    await act(async () =>
      editorRef.current?.requestCitationComment({
        previousValue: "See ",
        value: promptBefore,
        citationStart: "See ".length,
        sourceAnchor,
        insertedSpaces: { before: false, after: true },
      }),
    );
    const comment = page.getByLabelText("Comment on selected text");
    await expect.element(comment).toHaveFocus();
    if (typed) await userEvent.keyboard(typed);
    const focus = focusWhenRemoved(comment.element());
    await userEvent.keyboard(close);
    if (confirmDiscard) {
      await page.getByRole("button", { name: "Discard" }).click();
    }
    expect(await focus).toBe(screen.getByTestId("composer-editor").element());
    await userEvent.keyboard("x");

    await expect.element(screen.getByRole("status")).toHaveAttribute("data-prompt", prompt);
  },
);

// A key typed while focus sits on body is lost, so focus must be back the moment the box goes.
function focusWhenRemoved(commentInput: Element) {
  return new Promise<Element | null>((resolve) => {
    const observer = new MutationObserver(() => {
      if (commentInput.isConnected) return;
      observer.disconnect();
      resolve(document.activeElement);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
}

it("keeps the following word whole when typing after a citation saved mid-text", async () => {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  const promptMidText = `See ${serializeAssistantCitation(citation)} world`;
  await using screen = await render(
    <Composer question={false} editorRef={editorRef} initialPrompt={promptMidText} />,
  );

  const sourceAnchor = findAssistantCitationSourceAnchor(document, citation);
  if (!sourceAnchor) throw new Error("Citation source did not resolve");
  await act(async () =>
    editorRef.current?.requestCitationComment({
      previousValue: "See world",
      value: promptMidText,
      citationStart: "See ".length,
      sourceAnchor,
      insertedSpaces: { before: false, after: true },
    }),
  );
  const comment = page.getByLabelText("Comment on selected text");
  await expect.element(comment).toHaveFocus();
  await userEvent.keyboard("note{Enter}");
  await expect.element(comment).not.toBeInTheDocument();
  await expect.element(page.getByTestId("composer-editor")).toHaveFocus();
  await userEvent.keyboard("x");

  await expect
    .element(screen.getByRole("status"))
    .toHaveAttribute(
      "data-prompt",
      `See ${serializeAssistantCitation(withAssistantCitationComment(citation, "note"))}x world`,
    );
});

it("keeps the citation comment open and draft intact when undoing past the comment's own edits", async () => {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  await using screen = await render(
    <Composer question={false} editorRef={editorRef} initialPrompt="" />,
  );
  const expectedCitedPrompt = `my draft message ${serializeAssistantCitation(citation)} `;

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("my draft message");
  await expect
    .element(screen.getByRole("status"))
    .toHaveAttribute("data-prompt", "my draft message");

  await userEvent.click(screen.getByRole("button", { name: "Cite" }));
  const comment = page.getByLabelText("Comment on selected text");
  await expect.element(comment).toHaveFocus();
  await expect
    .element(screen.getByRole("status"))
    .toHaveAttribute("data-prompt", expectedCitedPrompt);

  await userEvent.keyboard("ab");
  await expect.element(comment).toHaveValue("ab");

  await userEvent.keyboard("{ControlOrMeta>}z{/ControlOrMeta}");
  await expect.element(comment).toHaveValue("");
  await expect.element(comment).toHaveFocus();

  // Undoing past the comment field's own history must not undo the unfocused composer.
  await userEvent.keyboard("{ControlOrMeta>}z{/ControlOrMeta}");
  await userEvent.keyboard("{ControlOrMeta>}z{/ControlOrMeta}");
  await expect.element(comment).toBeInTheDocument();
  await expect.element(comment).toHaveFocus();
  await expect
    .element(screen.getByRole("status"))
    .toHaveAttribute("data-prompt", expectedCitedPrompt);

  // Redo in the comment field still restores the undone comment text.
  await userEvent.keyboard("{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}");
  await expect.element(comment).toHaveValue("ab");
});
