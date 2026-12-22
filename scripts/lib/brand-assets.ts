// Development and production share one drawing; the two sets of files stay so each build keeps
// reading its own paths.
export const BRAND_ASSET_PATHS = {
  developmentIconComposerProject: "assets/dev/app-icon.icon",
  developmentIosIconPng: "assets/dev/blueprint-ios-1024.png",
  developmentUniversalIconPng: "assets/dev/blueprint-universal-1024.png",

  productionIconComposerProject: "assets/prod/app-icon.icon",
  productionIosIconPng: "assets/prod/black-ios-1024.png",
  productionMacIconPng: "assets/prod/black-macos-1024.png",
  productionLinuxIconPng: "assets/prod/black-universal-1024.png",
  productionWindowsIconIco: "assets/prod/oni-black-windows.ico",
  productionIconTilePng: "assets/prod/app-icon-tile.png",

  developmentDesktopIconPng: "assets/dev/blueprint-macos-1024.png",
  developmentWindowsIconIco: "assets/dev/blueprint-windows.ico",
  developmentIconTilePng: "assets/dev/app-icon-tile.png",

  androidAdaptiveBackgroundPng: "apps/mobile/assets/android-icon-background.png",
  androidAdaptiveForegroundPng: "apps/mobile/assets/android-icon-foreground.png",
  androidMonochromeIconPng: "apps/mobile/assets/android-icon-mark.png",
  androidNotificationIconPng: "apps/mobile/assets/android-notification-icon.png",
  mobileSplashIconPng: "apps/mobile/assets/splash-icon.png",
  widgetMarkSvg: "apps/mobile/assets/widget/OniMark.svg",
  androidAgentActivityMarkXml:
    "apps/mobile/modules/oni-agent-notifications/android/src/main/res/drawable/agent_activity_mark.xml",
} as const;

/** The dev client keeps the shipped web icons; the server CLI's icon override step copies nothing. */
export const DEVELOPMENT_ICON_OVERRIDES: ReadonlyArray<{
  readonly sourceRelativePath: string;
  readonly targetRelativePath: string;
}> = [];
