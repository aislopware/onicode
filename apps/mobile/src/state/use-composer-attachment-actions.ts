import * as Dialog from "../components/ui/Dialog";
import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import { useMessages, msg } from "gt-react-native";
import { useRef } from "react";

import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS, type ServerConfig } from "@onicode/contracts";
import { clampFileAttachmentUploadBytes } from "@onicode/client-runtime/state/attachments";
import { nextPastedTextFileName } from "@onicode/client-runtime/text-paste";
import { imageMimeType } from "@onicode/shared/image";
import type { ComposerTextPaste } from "../components/ComposerEditor";
import {
  convertPastedImagesToAttachments,
  createComposerFileAttachment,
  createPastedTextComposerAttachment,
  pickComposerFiles,
  pickComposerMedia,
  type ComposerMediaSource,
  removePersistedComposerAttachmentFile,
  type DraftComposerAttachment,
} from "../lib/composerImages";
import {
  appendComposerDraftAttachments,
  joinNativeImagesToDraft,
  captureComposerDraftInsertion,
  countComposerDraftAttachmentsAfterSelection,
  getComposerDraftSnapshot,
  type ComposerDraftInsertion,
} from "./use-composer-drafts";
import { startComposerDraftOperation, startNativeImagePaste } from "./composerDraftOperations";
import { loadResizeImageAttachments } from "./preferences";
import type { AttachPreviewFile } from "../lib/mediaActionsSource";

export function useComposerAttachmentActions(props: {
  readonly draftKey: string | null;
  readonly serverConfig: ServerConfig | null | undefined;
  readonly locked?: boolean;
  /** A queued message being edited keeps its attachments outside the draft. */
  readonly existingAttachmentNames?: ReadonlyArray<string>;
}) {
  const m = useMessages();
  const reservedNames = useRef(new Map<string, Set<string>>());
  const capabilities = props.serverConfig?.environment.capabilities;
  const append = async (
    key: string,
    signal: AbortSignal,
    attachments: ReadonlyArray<DraftComposerAttachment>,
    insertion: ComposerDraftInsertion,
    pasted = false,
  ) => {
    if (signal.aborted) {
      await Promise.all(
        attachments.flatMap((item) =>
          item.fileUri ? [removePersistedComposerAttachmentFile(item.fileUri)] : [],
        ),
      );
      return 0;
    }
    const insert = () =>
      appendComposerDraftAttachments(key, attachments, {
        appendReference: true,
        skipImageReferencesWithoutText: true,
        insertion,
      });
    return pasted ? joinNativeImagesToDraft(insert) : insert();
  };
  // A picker may finish after its draft was discarded or the composer moved off it.
  const withDraftOperation = async <T>(key: string, work: (signal: AbortSignal) => Promise<T>) => {
    const operation = startComposerDraftOperation(key);
    return work(operation.signal).finally(operation.finish);
  };
  // A picker hands over its files after it closes, so a Send pressed meanwhile waits for them.
  const pickIntoDraft = async (
    key: string,
    title: string,
    pick: (
      existingCount: number,
      acceptSelection: () => boolean,
    ) => Promise<{
      readonly attachments: ReadonlyArray<DraftComposerAttachment>;
      readonly error?: string | null;
    }>,
  ) => {
    const insertion = captureComposerDraftInsertion(key);
    let finish: ((success: boolean) => void) | undefined;
    let landed = false;
    await withDraftOperation(key, async (signal) => {
      const result = await pick(countComposerDraftAttachmentsAfterSelection(key, insertion), () => {
        if (!signal.aborted) finish = startNativeImagePaste(key, 0);
        return true;
      });
      const rejected = await append(key, signal, result.attachments, insertion, true);
      report(title, result.error, rejected);
      landed = !signal.aborted && !result.error && rejected === 0;
    }).finally(() => finish?.(landed));
  };
  const report = (title: string, error: string | null | undefined, rejected: number) => {
    const problems = [
      ...(error ? [error] : []),
      ...(rejected
        ? [
            m(
              msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments per message.`,
            ),
          ]
        : []),
    ];
    if (problems.length) Dialog.alert(title, problems.join("\n\n"));
  };
  const onPickDraftMedia = async (source: ComposerMediaSource) => {
    const key = props.draftKey;
    if (!key || props.locked) return;
    await pickIntoDraft(
      key,
      m(msg("Could not attach photo or video")),
      async (existingCount, acceptSelection) =>
        pickComposerMedia({
          existingCount,
          source,
          maxVideoBytes: capabilities?.fileAttachments?.maxUploadBytes,
          resizeImages: await loadResizeImageAttachments(),
          acceptSelection,
        }),
    );
  };
  const onPickDraftFiles = async () => {
    const key = props.draftKey;
    if (!key || props.locked) return;
    const maxBytes = capabilities?.fileAttachments?.maxUploadBytes;
    if (maxBytes === undefined) {
      Dialog.alert(
        m(msg("Could not attach file")),
        m(msg("This server does not support file attachments.")),
      );
      return;
    }
    await pickIntoDraft(
      key,
      m(msg("Could not attach file")),
      async (existingCount, acceptSelection) => {
        const result = await pickComposerFiles({
          existingCount,
          maxBytes,
          resizeImages: await loadResizeImageAttachments(),
          acceptSelection,
        });
        return { attachments: result.files, error: result.error };
      },
    );
  };
  const onNativePasteImages = async (uris: ReadonlyArray<string>) => {
    const key = props.draftKey;
    if (!key || props.locked || !uris.length) return false;
    const insertion = captureComposerDraftInsertion(key);
    return withDraftOperation(key, async (signal) => {
      try {
        const result = await convertPastedImagesToAttachments({
          uris,
          resizeImages: await loadResizeImageAttachments(),
        });
        const rejected = await append(key, signal, result.attachments, insertion, true);
        report(m(msg("Could not paste images")), result.error, rejected);
        if (signal.aborted) return false;
        if (result.error) return false;
        if (rejected > 0) return false;
        return result.attachments.length > 0;
      } catch (error) {
        Dialog.alert(
          m(msg("Could not paste images")),
          errorDisplayMessage(error, m) ?? m(msg("Try again.")),
        );
        return false;
      }
    });
  };
  const onAttachPreviewFile: AttachPreviewFile = async (loadFile) => {
    const key = props.draftKey;
    if (!key || props.locked) return;
    const maxBytes = capabilities?.fileAttachments?.maxUploadBytes;
    const insertion = captureComposerDraftInsertion(key);
    await withDraftOperation(key, async (signal) => {
      const file = await loadFile(signal);
      if (!file) return;
      if (signal.aborted) {
        file.dispose();
        return;
      }
      if (!file.mimeType.startsWith("image/") && imageMimeType(file) === null) {
        // Videos, PDFs and other files take the file picker's path.
        if (maxBytes === undefined) {
          file.dispose();
          throw new Error(m(msg("This server does not support file attachments.")));
        }
        const attachment = await createComposerFileAttachment({
          uri: file.uri,
          name: file.name,
          mimeType: file.mimeType || "application/octet-stream",
          sizeBytes: null,
          maxBytes: clampFileAttachmentUploadBytes(maxBytes),
        }).finally(file.dispose);
        const rejected = await append(key, signal, [attachment], insertion);
        if (rejected) await removePersistedComposerAttachmentFile(attachment.fileUri);
        if (!signal.aborted) report(m(msg("Could not attach file")), null, rejected);
        return;
      }
      const result = await convertPastedImagesToAttachments({
        uris: [file.uri],
        previewNames: [file.name],
        resizeImages: await loadResizeImageAttachments(),
      }).finally(file.dispose);
      const rejected = await append(key, signal, result.attachments, insertion);
      if (!signal.aborted)
        report(m(msg("Could not attach photo or video")), result.error, rejected);
    });
  };
  const onNativePasteText = async (paste: ComposerTextPaste) => {
    const key = props.draftKey;
    if (!key || props.locked) return false;
    const maxBytes = capabilities?.fileAttachments?.maxUploadBytes;
    if (maxBytes === undefined) return false;
    // Names still being written are reserved until the draft holds them (or drops them).
    const names = reservedNames.current.get(key) ?? new Set<string>();
    reservedNames.current.set(key, names);
    const name = nextPastedTextFileName([
      ...names,
      ...(props.existingAttachmentNames ?? []),
      ...getComposerDraftSnapshot(key).attachments.map((attachment) => attachment.name),
    ]);
    names.add(name);
    return withDraftOperation(key, async (signal) => {
      try {
        const attachment = await createPastedTextComposerAttachment({
          text: paste.text,
          name,
          maxBytes: clampFileAttachmentUploadBytes(maxBytes),
        });
        const rejected = await append(key, signal, [attachment], {
          text: paste.value,
          ...paste.selection,
        });
        if (rejected) await removePersistedComposerAttachmentFile(attachment.fileUri);
        report(m(msg("Could not attach pasted text")), null, rejected);
        if (signal.aborted) return false;
        return rejected === 0;
      } catch (error) {
        Dialog.alert(
          m(msg("Could not attach pasted text")),
          errorDisplayMessage(error, m) ?? m(msg("Try again.")),
        );
        return false;
      }
    }).finally(() => names.delete(name));
  };
  return {
    onPickDraftMedia,
    onPickDraftFiles,
    onNativePasteImages,
    onNativePasteText,
    onAttachPreviewFile,
  };
}
