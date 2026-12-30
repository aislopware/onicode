const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");
const { withUniwindConfig } = require("uniwind/metro");
const { loadRepoEnv } = require("../../scripts/lib/public-config.ts");
const extraThemes = require("./generated-uniwind-theme-names.json");

// Builds with a Sentry DSN get a Debug ID in each production bundle and its source map, which is
// how Sentry matches a bundle to its uploaded map. Builds without one keep Expo's config.
/** @type {import("expo/metro-config").MetroConfig} */
const config = loadRepoEnv().ONICODE_SENTRY_MOBILE_DSN?.trim()
  ? require("@sentry/react-native/metro").getSentryExpoConfig(__dirname, {
      optionsFile: false,
      // Its dev middleware only adds source lines to events from a dev build.
      enableSourceContextInDevelopment: false,
    })
  : getDefaultConfig(__dirname);
const workspaceRoot = path.resolve(__dirname, "../..");
const generatedLicenseModuleRoot = path.join(__dirname, ".generated", "third-party-licenses");
const escapedWorkspaceRoot = workspaceRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const generatedDeviceStreamRoot = path.join(__dirname, ".generated", "device-stream");
const generatedPreviewStreamRoot = path.join(__dirname, ".generated", "preview-stream");
const generatedRemoteDesktopRoot = path.join(__dirname, ".generated", "remote-desktop");

config.watchFolders = [...new Set([...(config.watchFolders ?? []), workspaceRoot])];
config.resolver = {
  ...config.resolver,
  blockList: [
    ...(Array.isArray(config.resolver?.blockList)
      ? config.resolver.blockList
      : config.resolver?.blockList
        ? [config.resolver.blockList]
        : []),
    new RegExp(`${escapedWorkspaceRoot}[/\\\\]\\.onicode[/\\\\].*`),
  ],
  extraNodeModules: {
    ...config.resolver?.extraNodeModules,
    "@onicode/mobile-third-party-licenses": generatedLicenseModuleRoot,
    "@onicode/mobile-device-stream": generatedDeviceStreamRoot,
    "@onicode/mobile-preview-stream": generatedPreviewStreamRoot,
    "@onicode/mobile-remote-desktop": generatedRemoteDesktopRoot,
  },
};

module.exports = withUniwindConfig(config, {
  cssEntryFile: "./global.css",
  extraThemes,
  polyfills: { rem: 14 },
});
