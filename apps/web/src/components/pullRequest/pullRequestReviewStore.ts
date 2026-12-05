import { type PullRequestRef, PullRequestReviewCommentDraft } from "@onicode/contracts";
import * as Schema from "effect/Schema";
import { create } from "zustand";
import { persist, type StorageValue } from "zustand/middleware";

import { subscribeLocalStorageKey } from "../../hooks/useLocalStorage";
import { createDeferredStorage } from "../../lib/storage";
import { randomUUID } from "../../lib/utils";

export type PendingReviewComment = PullRequestReviewCommentDraft & { readonly id: string };

// Content-derived ids can collide across comments, and a counter restarts below persisted ids.
export function nextPendingReviewCommentId(): string {
  return `pending-review-comment-${randomUUID()}`;
}

export function pullRequestReviewKey(reference: PullRequestRef): string {
  return JSON.stringify([
    reference.projectId,
    reference.host?.toLowerCase() ?? null,
    reference.repository.toLowerCase(),
    reference.number,
  ]);
}

interface PullRequestReviewStoreState {
  readonly drafts: Readonly<Record<string, ReadonlyArray<PendingReviewComment>>>;
  readonly commentBodies: Readonly<Record<string, string>>;
  readonly summaries: Readonly<Record<string, string>>;
  readonly addComment: (key: string, comment: PendingReviewComment) => void;
  readonly removeComment: (key: string, commentId: string) => void;
  readonly removeComments: (key: string, commentIds: ReadonlyArray<string>) => void;
  readonly clear: (key: string) => void;
  readonly setCommentBody: (key: string, body: string) => void;
  readonly clearCommentBody: (key: string, submittedBody: string) => void;
  readonly setSummary: (key: string, body: string) => void;
  readonly clearSummary: (key: string, submittedBody: string) => void;
}

const EMPTY: ReadonlyArray<PendingReviewComment> = [];

const isCommentDraft = Schema.is(PullRequestReviewCommentDraft);
const isPendingComment = (entry: unknown): entry is PendingReviewComment =>
  isCommentDraft(entry) && typeof (entry as { id?: unknown }).id === "string";

type PersistedReviewDrafts = Pick<
  PullRequestReviewStoreState,
  "drafts" | "summaries" | "commentBodies"
>;

const recordEntries = (value: unknown): Array<[string, unknown]> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? Object.entries(value) : [];

function restoreReviewDrafts(persisted: unknown): PersistedReviewDrafts {
  const candidate = persisted as Partial<Record<keyof PersistedReviewDrafts, unknown>> | null;
  const drafts: Record<string, ReadonlyArray<PendingReviewComment>> = {};
  for (const [key, comments] of recordEntries(candidate?.drafts)) {
    const valid = Array.isArray(comments) ? comments.filter(isPendingComment) : [];
    if (valid.length > 0) drafts[key] = valid;
  }
  const summaries: Record<string, string> = {};
  for (const [key, body] of recordEntries(candidate?.summaries)) {
    if (typeof body === "string" && body !== "") summaries[key] = body;
  }
  const commentBodies: Record<string, string> = {};
  for (const [key, body] of recordEntries(candidate?.commentBodies)) {
    if (typeof body === "string" && body !== "") commentBodies[key] = body;
  }
  return { drafts, summaries, commentBodies };
}

// The summary is written on every keystroke, so writes are batched as composer drafts are.
const reviewDraftStorage = createDeferredStorage<StorageValue<PersistedReviewDrafts>>(
  typeof localStorage !== "undefined" ? localStorage : undefined,
  (value) => JSON.stringify(value),
);
if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", () => reviewDraftStorage.flush());
}

export const usePullRequestReviewStore = create<PullRequestReviewStoreState>()(
  persist(
    (set) => ({
      drafts: {},
      commentBodies: {},
      summaries: {},
      addComment: (key, comment) =>
        set((state) => ({
          drafts: { ...state.drafts, [key]: [...(state.drafts[key] ?? EMPTY), comment] },
        })),
      removeComment: (key, commentId) =>
        set((state) => {
          const remaining = (state.drafts[key] ?? EMPTY).filter((entry) => entry.id !== commentId);
          if (remaining.length > 0) return { drafts: { ...state.drafts, [key]: remaining } };
          const { [key]: _removed, ...rest } = state.drafts;
          return { drafts: rest };
        }),
      removeComments: (key, commentIds) =>
        set((state) => {
          const submitted = new Set(commentIds);
          const remaining = (state.drafts[key] ?? EMPTY).filter(
            (entry) => !submitted.has(entry.id),
          );
          if (remaining.length > 0) return { drafts: { ...state.drafts, [key]: remaining } };
          const { [key]: _removed, ...rest } = state.drafts;
          return { drafts: rest };
        }),
      clear: (key) =>
        set((state) => {
          const { [key]: _removed, ...rest } = state.drafts;
          return { drafts: rest };
        }),
      setCommentBody: (key, body) =>
        set((state) => {
          const { [key]: _removed, ...rest } = state.commentBodies;
          return { commentBodies: body.length > 0 ? { ...rest, [key]: body } : rest };
        }),
      clearCommentBody: (key, submittedBody) =>
        set((state) => {
          // A form opened again while the post was in flight is editable; keep its edits.
          if (state.commentBodies[key] !== submittedBody) return state;
          const { [key]: _removed, ...rest } = state.commentBodies;
          return { commentBodies: rest };
        }),
      setSummary: (key, body) =>
        set((state) => {
          if (body !== "") {
            if (state.summaries[key] === body) return state;
            return { summaries: { ...state.summaries, [key]: body } };
          }
          if (!Object.hasOwn(state.summaries, key)) return state;
          const { [key]: _removed, ...rest } = state.summaries;
          return { summaries: rest };
        }),
      clearSummary: (key, submittedBody) =>
        set((state) => {
          // Keep summary edits made during submission; the textarea stays editable.
          if (state.summaries[key] !== submittedBody) return state;
          const { [key]: _removed, ...rest } = state.summaries;
          return { summaries: rest };
        }),
    }),
    {
      name: "onicode:pull-request-review-drafts:v1",
      storage: {
        getItem: (name) => {
          const raw = reviewDraftStorage.getItem(name);
          return typeof raw === "string"
            ? (JSON.parse(raw) as StorageValue<PersistedReviewDrafts>)
            : null;
        },
        setItem: (name, value) => reviewDraftStorage.setItem(name, value),
        removeItem: (name) => reviewDraftStorage.removeItem(name),
      },
      partialize: ({ drafts, summaries, commentBodies }) => ({ drafts, summaries, commentBodies }),
      merge: (persisted, current) => ({ ...current, ...restoreReviewDrafts(persisted) }),
    },
  ),
);

const storageKey = usePullRequestReviewStore.persist?.getOptions().name;
if (typeof window !== "undefined" && storageKey) {
  const unsubscribe = subscribeLocalStorageKey(storageKey, () => {
    reviewDraftStorage.cancel();
    void usePullRequestReviewStore.persist?.rehydrate();
  });
  import.meta.hot?.dispose(unsubscribe);
}

export function usePendingReviewComments(
  reference: PullRequestRef,
): ReadonlyArray<PendingReviewComment> {
  return usePullRequestReviewStore(
    (store) => store.drafts[pullRequestReviewKey(reference)] ?? EMPTY,
  );
}
