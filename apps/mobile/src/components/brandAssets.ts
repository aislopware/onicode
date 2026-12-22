import Constants from "expo-constants";

export const ONICODE_CODE_BRAND_MARK_SOURCE =
  Constants.expoConfig?.extra?.appVariant === "development"
    ? require("../../../../assets/dev/app-icon-tile.png")
    : require("../../../../assets/prod/app-icon-tile.png");
