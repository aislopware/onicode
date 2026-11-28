const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { getDefaultConfig } = require("expo/metro-config");
const { withUniwindConfig } = require("uniwind/metro");
const { loadRepoEnv } = require("../../scripts/lib/public-config.ts");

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
const licenseGeneratorSource = path.join(
  workspaceRoot,
  "scripts",
  "lib",
  "third-party-licenses.ts",
);
const escapedWorkspaceRoot = workspaceRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const generatedDeviceStreamRoot = path.join(__dirname, ".generated", "device-stream");
const generatedPreviewStreamRoot = path.join(__dirname, ".generated", "preview-stream");
const generatedRemoteDesktopRoot = path.join(__dirname, ".generated", "remote-desktop-stream");
const generatedEpubPreviewRoot = path.join(__dirname, ".generated", "epub-preview-stream");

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
    "@onicode/mobile-epub-preview": generatedEpubPreviewRoot,
  },
};

async function writeFileIfChanged(filePath, contents) {
  try {
    if ((await fs.promises.readFile(filePath, "utf8")) === contents) return;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  await fs.promises.writeFile(filePath, contents, "utf8");
}

async function generateMobileThirdPartyLicenses() {
  await fs.promises.mkdir(generatedLicenseModuleRoot, { recursive: true });
  const generatorVersion = (await fs.promises.stat(licenseGeneratorSource)).mtimeMs;
  const { generateThirdPartyLicenseManifest } = await import(
    `${pathToFileURL(licenseGeneratorSource).href}?version=${String(generatorVersion)}`
  );
  const manifest = await generateThirdPartyLicenseManifest({
    configFile: path.join(workspaceRoot, "third-party-licenses.config.json"),
    packageManifests: [{ bundle: "mobile", path: path.join(__dirname, "package.json") }],
  });

  await Promise.all([
    writeFileIfChanged(
      path.join(generatedLicenseModuleRoot, "index.js"),
      `module.exports = ${JSON.stringify(manifest)};\n`,
    ),
    writeFileIfChanged(
      path.join(generatedLicenseModuleRoot, "package.json"),
      '{"main":"index.js"}\n',
    ),
  ]);
}

async function prepareStreamScripts() {
  const {
    generateDeviceStreamScript,
    generatePreviewStreamScript,
    generateRemoteDesktopScript,
    generateEpubPreviewScript,
  } = await import(
    pathToFileURL(path.join(__dirname, "scripts", "generate-device-stream.mts")).href
  );
  const generateAll = () =>
    Promise.all([
      generateDeviceStreamScript(),
      generatePreviewStreamScript(),
      generateRemoteDesktopScript(),
    ]);
  await Promise.all([generateAll(), generateEpubPreviewScript()]);
  if (process.env.NODE_ENV !== "production") {
    let rebuild = Promise.resolve();
    for (const [directory, files, generate] of [
      [
        "apps/mobile/src/features/devices",
        ["device-stream.browser.ts"],
        generateDeviceStreamScript,
      ],
      [
        "apps/mobile/src/features/browser",
        ["preview-stream.browser.ts"],
        generatePreviewStreamScript,
      ],
      ["packages/client-runtime/src/device", ["stream.ts", "hubAccess.ts"], generateAll],
      [
        "packages/client-runtime/src/preview",
        ["serverBrowserStream.ts"],
        generatePreviewStreamScript,
      ],
      [
        "apps/mobile/src/features/remote-desktop",
        ["remote-desktop.browser.ts"],
        generateRemoteDesktopScript,
      ],
      [
        "packages/client-runtime/src/remoteDesktop",
        ["viewer.ts", "protocol.ts"],
        generateRemoteDesktopScript,
      ],
      ["apps/web/src", ["epubWebView.ts"], generateEpubPreviewScript],
      [
        "apps/web/src/components/files",
        [
          "epubPreview.ts",
          "epubSource.ts",
          "epubMedia.ts",
          "epubNarrationPlayer.ts",
          "documentPreviewXml.ts",
        ],
        generateEpubPreviewScript,
      ],
    ]) {
      fs.watch(path.join(workspaceRoot, directory), { persistent: false }, (_event, filename) => {
        if (filename && !files.includes(String(filename))) return;
        rebuild = rebuild
          .then(generate)
          .then(() => undefined)
          .catch((error) => {
            console.error("Could not rebuild a WebView stream script:", error);
          });
      });
    }
  }
}

module.exports = Promise.all([generateMobileThirdPartyLicenses(), prepareStreamScripts()]).then(
  () =>
    withUniwindConfig(config, {
      cssEntryFile: "./global.css",
      polyfills: { rem: 14 },
    }),
);
