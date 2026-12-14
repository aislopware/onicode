export interface ShareContentInput {
  readonly message?: string;
  readonly url?: string;
  readonly title?: string;
}

export type FallbackSharePayload =
  | { readonly message: string; readonly title?: string }
  | { readonly url: string; readonly message?: string; readonly title?: string };

export interface ShareContentDependencies {
  readonly isIOS: boolean;
  readonly nativeShareContent?: (
    message: string | null,
    url: string | null,
    title: string | null,
  ) => Promise<void>;
  readonly fallbackShare: (payload: FallbackSharePayload) => Promise<unknown>;
}

/**
 * Shares text or a URL through `OniNativeControls.shareContent` on iOS when the binary supports
 * it (avoiding React Native's iPad-only popover guard on unfolded iPhone Duo), falling back to
 * `Share.share` elsewhere.
 */
export async function shareContentWith(
  content: ShareContentInput,
  deps: ShareContentDependencies,
): Promise<void> {
  if (deps.isIOS && typeof deps.nativeShareContent === "function") {
    await deps.nativeShareContent(
      content.message ?? null,
      content.url ?? null,
      content.title ?? null,
    );
    return;
  }
  // Android ignores `url`; iOS turns a `message` URL into plain text instead of a link preview.
  if (deps.isIOS) {
    if (content.url !== undefined && content.message !== undefined) {
      await deps.fallbackShare({
        message: content.message,
        url: content.url,
        ...(content.title !== undefined ? { title: content.title } : {}),
      });
    } else if (content.url !== undefined) {
      await deps.fallbackShare({
        url: content.url,
        ...(content.title !== undefined ? { title: content.title } : {}),
      });
    } else if (content.message !== undefined) {
      await deps.fallbackShare({
        message: content.message,
        ...(content.title !== undefined ? { title: content.title } : {}),
      });
    }
    return;
  }
  const message = content.message ?? content.url;
  if (message === undefined) return;
  await deps.fallbackShare({
    message,
    ...(content.title !== undefined ? { title: content.title } : {}),
  });
}
