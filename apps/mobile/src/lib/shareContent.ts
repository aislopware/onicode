import * as Expo from "expo";
import { Platform, Share } from "react-native";
import { shareContentWith, type ShareContentInput } from "./shareContentLogic";

interface ShareContentNativeModule {
  readonly shareContent?: (
    message: string | null,
    url: string | null,
    title: string | null,
  ) => Promise<void>;
}

let cachedNativeControls: ShareContentNativeModule | null | undefined;

function getNativeControls(): ShareContentNativeModule | null {
  if (cachedNativeControls !== undefined) return cachedNativeControls;
  cachedNativeControls =
    typeof Expo.requireOptionalNativeModule === "function"
      ? Expo.requireOptionalNativeModule<ShareContentNativeModule>("OniNativeControls")
      : null;
  return cachedNativeControls;
}

export function shareContent(content: ShareContentInput): Promise<void> {
  const nativeShareContent = Platform.OS === "ios" ? getNativeControls()?.shareContent : undefined;
  return shareContentWith(content, {
    isIOS: Platform.OS === "ios",
    ...(nativeShareContent ? { nativeShareContent } : {}),
    fallbackShare: (payload) => Share.share(payload),
  });
}
