// oxlint-disable effecttsgo/node-builtin-import -- Standalone macOS build script invoked by packaging and npm scripts.
// oxlint-disable onicode/no-global-process-runtime -- Standalone CLI build script without Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const REPO_ROOT = NodePath.resolve(NodeURL.fileURLToPath(new URL("..", import.meta.url)));

interface ArchTarget {
  readonly rustTarget: string;
  readonly swiftArch: "arm64" | "x86_64";
}

function resolveTargets(arch: string): ReadonlyArray<ArchTarget> {
  switch (arch) {
    case "arm64":
      return [{ rustTarget: "aarch64-apple-darwin", swiftArch: "arm64" }];
    case "x64":
      return [{ rustTarget: "x86_64-apple-darwin", swiftArch: "x86_64" }];
    case "universal":
      return [
        { rustTarget: "aarch64-apple-darwin", swiftArch: "arm64" },
        { rustTarget: "x86_64-apple-darwin", swiftArch: "x86_64" },
      ];
    default:
      throw new Error(`Unsupported macOS architecture for Onicode Approver: '${arch}'`);
  }
}

function readDesktopVersion(): string {
  const pkgPath = NodePath.join(REPO_ROOT, "apps/desktop/package.json");
  const parsed = JSON.parse(NodeFS.readFileSync(pkgPath, "utf8")) as { readonly version?: string };
  return parsed.version?.trim() || "0.1.0";
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderApproverInfoPlist(version: string): string {
  const v = escapeXml(version);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>Onicode Approver</string>
  <key>CFBundleExecutable</key>
  <string>Onicode Approver</string>
  <key>CFBundleIdentifier</key>
  <string>dev.aislopware.onicode.approver</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Onicode Approver</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${v}</string>
  <key>CFBundleVersion</key>
  <string>${v}</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSFaceIDUsageDescription</key>
  <string>Onicode Approver uses Touch ID to authorize zero-exposure secret leases.</string>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key>
      <string>Onicode Approver</string>
      <key>CFBundleURLSchemes</key>
      <array>
        <string>onicode-approver</string>
      </array>
    </dict>
  </array>
</dict>
</plist>
`;
}

function run(command: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv): void {
  NodeChildProcess.execFileSync(command, [...args], {
    cwd: REPO_ROOT,
    env: env ?? process.env,
    stdio: "inherit",
  });
}

function main(): void {
  if (process.platform !== "darwin") {
    throw new Error("Onicode Approver.app can only be built on macOS.");
  }

  const { values } = NodeUtil.parseArgs({
    options: {
      arch: { type: "string", default: process.arch === "x64" ? "x64" : "arm64" },
      output: {
        type: "string",
        default: NodePath.join(REPO_ROOT, "native/onicode-approver/build/Onicode Approver.app"),
      },
      version: { type: "string" },
      "reuse-vault-core": { type: "boolean", default: false },
    },
  });

  const targets = resolveTargets(values.arch);
  const version = values.version?.trim() || readDesktopVersion();
  const brokerManifest = NodePath.join(REPO_ROOT, "native/onicode-broker/Cargo.toml");
  const approverPackage = NodePath.join(REPO_ROOT, "native/onicode-approver");
  const reuseEnv = process.env.ONICODE_DESKTOP_REUSE_SECRET_BROKER?.trim().toLowerCase();
  const reuseVaultCore = values["reuse-vault-core"] || reuseEnv === "1" || reuseEnv === "true";

  const builtSlices: string[] = [];

  for (const target of targets) {
    const libDir = NodePath.join(
      REPO_ROOT,
      "native/onicode-broker/target",
      target.rustTarget,
      "release",
    );
    const libPath = NodePath.join(libDir, "liboni_vault_core.a");
    if (!reuseVaultCore || !NodeFS.existsSync(libPath)) {
      run(
        "cargo",
        [
          "build",
          "--locked",
          "--release",
          "-p",
          "oni-vault-core",
          "--manifest-path",
          brokerManifest,
          "--target",
          target.rustTarget,
        ],
        {
          ...process.env,
          MACOSX_DEPLOYMENT_TARGET: "14.0",
        },
      );
    }
    if (!NodeFS.existsSync(libPath)) {
      throw new Error(`Expected static library at ${libPath}`);
    }

    const scratchPath = NodePath.join(approverPackage, ".build", `release-${target.swiftArch}`);
    run(
      "swift",
      [
        "build",
        "-c",
        "release",
        "--manifest-cache",
        "none",
        "--arch",
        target.swiftArch,
        "--package-path",
        approverPackage,
        "--scratch-path",
        scratchPath,
        "--product",
        "onicode-approver",
      ],
      {
        ...process.env,
        MACOSX_DEPLOYMENT_TARGET: "14.0",
        ONI_VAULT_CORE_LIB_DIR: libDir,
      },
    );

    const binDir = NodeChildProcess.execFileSync(
      "swift",
      [
        "build",
        "-c",
        "release",
        "--manifest-cache",
        "none",
        "--arch",
        target.swiftArch,
        "--package-path",
        approverPackage,
        "--scratch-path",
        scratchPath,
        "--show-bin-path",
      ],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          MACOSX_DEPLOYMENT_TARGET: "14.0",
          ONI_VAULT_CORE_LIB_DIR: libDir,
        },
        encoding: "utf8",
      },
    ).trim();
    const binaryPath = NodePath.join(binDir, "onicode-approver");
    if (!NodeFS.existsSync(binaryPath)) {
      throw new Error(`Expected Swift approver binary at ${binaryPath}`);
    }
    builtSlices.push(binaryPath);
  }

  const bundleDir = NodePath.resolve(values.output);
  const contentsDir = NodePath.join(bundleDir, "Contents");
  const macOsDir = NodePath.join(contentsDir, "MacOS");
  const resourcesDir = NodePath.join(contentsDir, "Resources");
  const executablePath = NodePath.join(macOsDir, "Onicode Approver");

  NodeFS.rmSync(bundleDir, { recursive: true, force: true });
  NodeFS.mkdirSync(macOsDir, { recursive: true });
  NodeFS.mkdirSync(resourcesDir, { recursive: true });

  if (builtSlices.length === 1) {
    NodeFS.copyFileSync(builtSlices[0]!, executablePath);
  } else {
    run("xcrun", ["lipo", "-create", ...builtSlices, "-output", executablePath]);
  }
  NodeFS.chmodSync(executablePath, 0o755);

  NodeFS.writeFileSync(NodePath.join(contentsDir, "PkgInfo"), "APPL????", "utf8");
  NodeFS.writeFileSync(
    NodePath.join(contentsDir, "Info.plist"),
    renderApproverInfoPlist(version),
    "utf8",
  );

  // Verify the final binary statically linked liboni_vault_core.a and has ZERO non-system dylib dependencies
  // (e.g., no absolute build-host liboni_vault_core.dylib path).
  const otoolOut = NodeChildProcess.execFileSync("otool", ["-L", executablePath], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  const nonSystemDylibs = otoolOut
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.endsWith(":"))
    .map((line) => line.split(" (")[0]!.trim())
    .filter((dep) => !dep.startsWith("/usr/lib/") && !dep.startsWith("/System/Library/"));
  if (nonSystemDylibs.length > 0) {
    throw new Error(
      `Onicode Approver linked non-system dylib(s) instead of static liboni_vault_core.a: ${nonSystemDylibs.join(", ")}`,
    );
  }

  // Ad-hoc sign locally so unsigned local/dev builds remain runnable on Apple Silicon;
  // signed release builds re-sign inside scripts/sign-macos.ts with Developer ID + Hardened Runtime.
  run("codesign", ["--force", "--sign", "-", bundleDir]);
  run("codesign", ["--verify", "--strict", bundleDir]);
  process.stdout.write(`[approver] Built ${bundleDir} (${values.arch}, v${version})\n`);
}

main();
