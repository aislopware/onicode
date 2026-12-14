import { requireOptionalNativeModule } from "expo";
import { Platform, Share } from "react-native";
import { shareContentWith, type ShareContentInput } from "./shareContentLogic";

const NativeControls = requireOptionalNativeModule<{
  readonly shareContent?: (
    message: string | null,
    url: string | null,
    title: string | null,
  ) => Promise<void>;
}>("OniNativeControls");

export function shareContent(content: ShareContentInput): Promise<void> {
  return shareContentWith(content, {
    isIOS: Platform.OS === "ios",
    ...(NativeControls?.shareContent ? { nativeShareContent: NativeControls.shareContent } : {}),
    fallbackShare: (payload) => Share.share(payload),
  });
}
