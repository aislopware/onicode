// oxlint-disable effecttsgo/node-builtin-import -- pre-ready Electron setup reads settings, prepares the Linux desktop entry, and asks Hyprland for its version synchronously before app services are available.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Electron from "electron";
import * as HostProcess from "@onicode/shared/HostProcess";

import * as DesktopEarlyElectronStartup from "./DesktopEarlyElectronStartup.ts";
import { trimmedString } from "./DesktopConfig.ts";
import { resolveDesktopAppBranding } from "./DesktopEnvironment.ts";
import {
  appImageUrlHandlerPath,
  renderAppImageUrlHandler,
  renderUrlHandlerDesktopEntry,
  versionFreeAppImageMigration,
} from "./DesktopLinuxUrlHandler.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";

export interface DesktopPreReadyCommandLineReader {
  readonly hasSwitch: (switchName: string) => boolean;
  readonly getSwitchValue: (switchName: string) => string;
}

function readCommandLineSwitchValue(
  commandLine: DesktopPreReadyCommandLineReader,
  switchName: string,
): string | null {
  if (!commandLine.hasSwitch(switchName)) {
    return null;
  }

  const value = commandLine.getSwitchValue(switchName).trim();
  return value.length > 0 ? value : null;
}

export const resolveEarlyLinuxElectronOptionsFromProcess = (
  homeDirectory: string,
): DesktopEarlyElectronStartup.EarlyLinuxElectronOptions =>
  DesktopEarlyElectronStartup.resolveEarlyLinuxElectronOptions({
    env: process.env,
    homeDirectory,
    joinPath: NodePath.posix.join,
    readFileString: (path) => NodeFS.readFileSync(path, "utf8"),
  });

export class DesktopPreReadyElectronOptions extends Context.Service<
  DesktopPreReadyElectronOptions,
  {
    readonly linux: DesktopEarlyElectronStartup.EarlyLinuxElectronOptions | null;
    readonly linuxPasswordStoreCommandLine: string | null;
  }
>()("@onicode/desktop/app/DesktopPreReadyPlatform/DesktopPreReadyElectronOptions") {}

const LinuxDesktopEntryConfig = Config.all({
  xdgDataHome: trimmedString("XDG_DATA_HOME"),
  oniHome: trimmedString("ONICODE_HOME"),
  launcherPath: trimmedString("ONICODE_DESKTOP_LAUNCHER_PATH"),
  appImagePath: trimmedString("APPIMAGE"),
  // electron-updater sets this on the AppImage it relaunches after installing an update.
  relaunchedByUpdater: trimmedString("APPIMAGE_SILENT_INSTALL"),
});

/** @public */
export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const linuxDesktopEntryConfig = yield* LinuxDesktopEntryConfig;
  return yield* Effect.sync((): DesktopPreReadyElectronOptions["Service"] => {
    const linuxPasswordStoreCommandLine =
      platform === "linux"
        ? readCommandLineSwitchValue(Electron.app.commandLine, "password-store")
        : null;
    const linux =
      platform === "linux" ? resolveEarlyLinuxElectronOptionsFromProcess(homeDirectory) : null;

    if (linux !== null) {
      DesktopEarlyElectronStartup.restoreEarlyLinuxDeviceScaleFactor({
        env: process.env,
        homeDirectory,
        joinPath: NodePath.posix.join,
        commandLine: Electron.app.commandLine,
        readFileString: (path) => NodeFS.readFileSync(path, "utf8"),
        writeFileString: (path, value) => {
          NodeFS.mkdirSync(NodePath.posix.dirname(path), { recursive: true });
          NodeFS.writeFileSync(path, value, "utf8");
        },
      });
      // The portal also requires a valid desktop entry. An AppImage update may
      // have removed the executable referenced by the previous launch's entry.
      try {
        const applicationsDir = NodePath.posix.join(
          Option.getOrElse(linuxDesktopEntryConfig.xdgDataHome, () =>
            NodePath.posix.join(homeDirectory, ".local", "share"),
          ),
          "applications",
        );
        NodeFS.mkdirSync(applicationsDir, { recursive: true });
        const iconPath = Electron.app.isPackaged
          ? NodePath.posix.join(
              applicationsDir,
              "..",
              "icons",
              `${linux.linuxDesktopEntryName}.png`,
            )
          : undefined;
        if (iconPath !== undefined) {
          try {
            NodeFS.mkdirSync(NodePath.posix.dirname(iconPath), { recursive: true });
            // Electron's copyFileSync from app.asar extracts to a temp file it never deletes.
            NodeFS.writeFileSync(
              iconPath,
              NodeFS.readFileSync(
                NodePath.posix.join(
                  Electron.app.getAppPath(),
                  "apps/desktop/prod-resources/icon.png",
                ),
              ),
            );
          } catch {}
        }
        const desktopEntryPath = NodePath.posix.join(applicationsDir, linux.linuxDesktopEntryName);
        let appImagePath = Option.getOrUndefined(linuxDesktopEntryConfig.appImagePath);
        if (
          appImagePath !== undefined &&
          Option.isNone(linuxDesktopEntryConfig.launcherPath) &&
          Option.contains(linuxDesktopEntryConfig.relaunchedByUpdater, "true")
        ) {
          let previousEntry = "";
          try {
            previousEntry = NodeFS.readFileSync(desktopEntryPath, "utf8");
          } catch {}
          const migration = versionFreeAppImageMigration({ previousEntry, appImagePath });
          if (migration !== null) {
            try {
              // A hard link never replaces an existing file, unlike rename.
              NodeFS.linkSync(appImagePath, migration.stablePath);
              NodeFS.unlinkSync(appImagePath);
              appImagePath = migration.stablePath;
              // Later services and the next update's installer read the AppImage path from here.
              process.env.APPIMAGE = appImagePath;
            } catch {}
            if (migration.replacedPath !== null) {
              try {
                // Relative, so the pair survives a moved folder; symlink never overwrites a file.
                NodeFS.symlinkSync(NodePath.posix.basename(appImagePath), migration.replacedPath);
              } catch {}
            }
          }
        }
        let execTarget =
          Option.getOrUndefined(linuxDesktopEntryConfig.launcherPath) ?? process.execPath;
        if (Option.isNone(linuxDesktopEntryConfig.launcherPath) && appImagePath !== undefined) {
          const handlerPath = appImageUrlHandlerPath(
            applicationsDir,
            linux.linuxDesktopEntryName,
            NodePath.posix.join,
          );
          // Only the instance holding the single-instance lock records itself, after startup.
          if (!NodeFS.existsSync(handlerPath)) {
            NodeFS.mkdirSync(NodePath.posix.dirname(handlerPath), { recursive: true });
            NodeFS.writeFileSync(
              handlerPath,
              renderAppImageUrlHandler({
                appImagePath,
                executablePath: process.execPath,
                pid: process.pid,
                oniHome: Option.map(linuxDesktopEntryConfig.oniHome, NodePath.posix.resolve),
              }),
              { encoding: "utf8", mode: 0o755 },
            );
          }
          execTarget = handlerPath;
        }
        NodeFS.writeFileSync(
          desktopEntryPath,
          renderUrlHandlerDesktopEntry({
            displayName: resolveDesktopAppBranding({ isDevelopment: linux.isDevelopment })
              .displayName,
            execTarget,
            scheme: ElectronProtocol.getDesktopScheme(linux.isDevelopment),
            ...(iconPath === undefined ? {} : { iconPath }),
          }),
          "utf8",
        );
      } catch {}
      // Chromium caches portal identity; set it before any asynchronous initialization.
      Electron.app.setDesktopName(linux.linuxDesktopEntryName);
      if (linux.passwordStore !== null && linuxPasswordStoreCommandLine === null) {
        Electron.app.commandLine.appendSwitch("password-store", linux.passwordStore);
      }
      // Chromium keeps only the last --disable-features value, so pass the merged list.
      const disableFeatures = DesktopEarlyElectronStartup.resolveLinuxDisableFeaturesSwitch({
        env: process.env,
        ozonePlatform: readCommandLineSwitchValue(Electron.app.commandLine, "ozone-platform"),
        enableFeatures: readCommandLineSwitchValue(Electron.app.commandLine, "enable-features"),
        disableFeatures: readCommandLineSwitchValue(Electron.app.commandLine, "disable-features"),
        readHyprctlVersionJson: () =>
          NodeChildProcess.execFileSync("hyprctl", ["version", "-j"], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
            timeout: 1000,
            maxBuffer: 64 * 1024,
          }),
      });
      if (disableFeatures !== null) {
        Electron.app.commandLine.appendSwitch("disable-features", disableFeatures);
      }
    }
    if (platform === "darwin") {
      // A per-app value outranks the system one, so drop ours to read what the user chose.
      Electron.systemPreferences.removeUserDefault("AppleShowScrollBars");
      const systemScrollBars = Electron.systemPreferences.getUserDefault(
        "AppleShowScrollBars",
        "string",
      );
      // "Automatic" with a mouse plugged in shows scrollbars all the time, as lanes beside the
      // content. Unless the user asked for "Always", overlay them as a trackpad would.
      if (systemScrollBars !== "Always") {
        Electron.systemPreferences.setUserDefault("AppleShowScrollBars", "string", "WhenScrolling");
      }
      const disableFeatures = DesktopEarlyElectronStartup.resolveMacDisableFeaturesSwitch({
        enableFeatures: readCommandLineSwitchValue(Electron.app.commandLine, "enable-features"),
        disableFeatures: readCommandLineSwitchValue(Electron.app.commandLine, "disable-features"),
      });
      if (disableFeatures !== null) {
        Electron.app.commandLine.appendSwitch("disable-features", disableFeatures);
      }
    }

    // Remote desktop viewers show each frame on arrival when the sender asks for it; left alone,
    // their jitter buffer holds frames for tens of milliseconds after every idle-to-motion change.
    const fieldTrials = readCommandLineSwitchValue(Electron.app.commandLine, "force-fieldtrials");
    Electron.app.commandLine.appendSwitch(
      "force-fieldtrials",
      `${fieldTrials ?? ""}WebRTC-ForceSendPlayoutDelay/min_ms:0,max_ms:0/`,
    );

    return { linux, linuxPasswordStoreCommandLine };
  });
}).pipe(Effect.withSpan("desktop.electron.configureBeforeReady"));

// Complete scheme privileges and switches before later layers can observe app readiness.
export const layer = Layer.mergeAll(
  ElectronProtocol.layerSchemePrivileges,
  Layer.effect(DesktopPreReadyElectronOptions, make),
);
