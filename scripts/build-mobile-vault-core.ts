// oxlint-disable effecttsgo/node-builtin-import -- Standalone mobile native library build script invoked by npm scripts.
// oxlint-disable onicode/no-global-process-runtime -- Standalone CLI build script without Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const REPO_ROOT = NodePath.resolve(NodeURL.fileURLToPath(new URL("..", import.meta.url)));
const BROKER_MANIFEST = NodePath.join(REPO_ROOT, "native/onicode-broker/Cargo.toml");
const BROKER_TARGET_DIR = NodePath.join(REPO_ROOT, "native/onicode-broker/target");
const MOBILE_VAULT_MODULE = NodePath.join(REPO_ROOT, "apps/mobile/modules/oni-biometric-vault");
const IOS_XCFRAMEWORK_OUT = NodePath.join(
  MOBILE_VAULT_MODULE,
  "ios/Vendor/liboni_vault_core.xcframework",
);
const ANDROID_JNILIBS_DIR = NodePath.join(MOBILE_VAULT_MODULE, "android/src/main/jniLibs");

const IOS_DEPLOYMENT_TARGET = "18.0";
const ANDROID_API_LEVEL = "24";
const REQUIRED_ANDROID_PAGE_SIZE = 16_384;
const EXPECTED_JNI_SYMBOL = "Java_expo_modules_onibiometricvault_OniVaultCoreBridge_nativeCall";

const IOS_HEADER_CONTENT = `#ifndef ONI_VAULT_CORE_H
#define ONI_VAULT_CORE_H

#ifdef __cplusplus
extern "C" {
#endif

// Generic panic-safe JSON operation dispatcher for all oni-vault-core operations:
//   verify_and_summarize, bitwarden_sync, list_scope_items, approve_from_scope,
//   prepare_decision, assemble_signed_decision, prepare_catalog_publish,
//   assemble_catalog_publish, prepare_overnight_pass, assemble_overnight_pass,
//   prepare_admin_action, assemble_admin_action, prepare_pairing,
//   assemble_pairing, parse_pair_uri.
// Caller must free returned pointer with oni_vault_free_string.
char *oni_vault_call(const char *op, const char *req_json);

char *oni_vault_verify_and_summarize(const char *req_json);
char *oni_vault_bitwarden_sync(const char *req_json);
char *oni_vault_list_scope_items(const char *req_json);
char *oni_vault_approve_from_scope(const char *req_json);
char *oni_vault_prepare_decision(const char *req_json);
char *oni_vault_assemble_signed_decision(const char *req_json);

// Free any string returned by oni_vault_* functions (zeroizes heap buffer first).
void oni_vault_free_string(char *ptr);

#ifdef __cplusplus
}
#endif

#endif // ONI_VAULT_CORE_H
`;

const IOS_MODULEMAP_CONTENT = `module COniVaultCore {
    header "oni_vault_core.h"
    export *
}
`;

interface AndroidAbiTarget {
  readonly abi: "arm64-v8a" | "x86_64";
  readonly rustTarget: "aarch64-linux-android" | "x86_64-linux-android";
  readonly clangPrefix: "aarch64-linux-android" | "x86_64-linux-android";
  readonly cargoEnvPrefix: "AARCH64_LINUX_ANDROID" | "X86_64_LINUX_ANDROID";
  readonly ccEnvSuffix: "aarch64_linux_android" | "x86_64_linux_android";
}

const ANDROID_TARGETS: ReadonlyArray<AndroidAbiTarget> = [
  {
    abi: "arm64-v8a",
    rustTarget: "aarch64-linux-android",
    clangPrefix: "aarch64-linux-android",
    cargoEnvPrefix: "AARCH64_LINUX_ANDROID",
    ccEnvSuffix: "aarch64_linux_android",
  },
  {
    abi: "x86_64",
    rustTarget: "x86_64-linux-android",
    clangPrefix: "x86_64-linux-android",
    cargoEnvPrefix: "X86_64_LINUX_ANDROID",
    ccEnvSuffix: "x86_64_linux_android",
  },
];

function log(message: string): void {
  process.stdout.write(`[mobile-vault-core] ${message}\n`);
}

function exec(
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly env?: NodeJS.ProcessEnv; readonly capture?: boolean } = {},
): string {
  const result = NodeChildProcess.spawnSync(command, [...args], {
    cwd: REPO_ROOT,
    env: options.env ?? process.env,
    encoding: "utf8",
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const detail = options.capture ? `\n${result.stderr || result.stdout || ""}` : "";
    throw new Error(
      `Command failed (${result.status}): ${command} ${args.join(" ")}${detail}`.trim(),
    );
  }
  return result.stdout ?? "";
}

function compareSemverSegments(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.localeCompare(b);
}

function resolveAndroidNdkBinDir(): string {
  const explicitNdk = process.env.ANDROID_NDK_HOME?.trim() || process.env.ANDROID_NDK_ROOT?.trim();
  const candidates: Array<string> = [];
  if (explicitNdk) {
    candidates.push(explicitNdk);
  }

  const sdkRoots: Array<string> = [];
  const envSdk = process.env.ANDROID_HOME?.trim() || process.env.ANDROID_SDK_ROOT?.trim();
  if (envSdk) {
    sdkRoots.push(envSdk);
  }
  const miseSdkDir = NodePath.join(NodeOS.homedir(), ".local/share/mise/installs/android-sdk");
  if (NodeFS.existsSync(miseSdkDir)) {
    for (const entry of NodeFS.readdirSync(miseSdkDir)) {
      const full = NodePath.join(miseSdkDir, entry);
      if (NodeFS.statSync(full).isDirectory()) {
        sdkRoots.push(full);
      }
    }
  }
  const defaultMacSdk = NodePath.join(NodeOS.homedir(), "Library/Android/sdk");
  if (NodeFS.existsSync(defaultMacSdk)) {
    sdkRoots.push(defaultMacSdk);
  }

  for (const sdkRoot of sdkRoots) {
    const ndkParent = NodePath.join(sdkRoot, "ndk");
    if (!NodeFS.existsSync(ndkParent)) continue;
    const versions = NodeFS.readdirSync(ndkParent)
      .filter((name) => {
        const full = NodePath.join(ndkParent, name);
        return NodeFS.statSync(full).isDirectory();
      })
      .toSorted((a, b) => compareSemverSegments(b, a));
    for (const version of versions) {
      candidates.push(NodePath.join(ndkParent, version));
    }
  }

  for (const ndkRoot of candidates) {
    const prebuiltRoot = NodePath.join(ndkRoot, "toolchains/llvm/prebuilt");
    if (!NodeFS.existsSync(prebuiltRoot)) continue;
    for (const hostDir of NodeFS.readdirSync(prebuiltRoot)) {
      const binDir = NodePath.join(prebuiltRoot, hostDir, "bin");
      if (NodeFS.existsSync(NodePath.join(binDir, "llvm-ar"))) {
        return binDir;
      }
    }
  }

  throw new Error(
    "Unable to locate Android NDK LLVM toolchain. Set ANDROID_NDK_HOME or ANDROID_HOME.",
  );
}

function verifyIosStaticArchive(archivePath: string): void {
  const nmOut = exec("nm", ["-gU", archivePath], { capture: true });
  for (const symbol of ["_oni_vault_call", "_oni_vault_free_string"]) {
    if (!nmOut.includes(symbol)) {
      throw new Error(`Missing required C-ABI symbol '${symbol}' in ${archivePath}`);
    }
  }
}

function buildIosXcframework(): void {
  if (process.platform !== "darwin") {
    throw new Error("Building liboni_vault_core.xcframework requires macOS and Xcode.");
  }

  const slices = [
    { name: "ios-arm64", rustTarget: "aarch64-apple-ios" },
    { name: "ios-arm64-simulator", rustTarget: "aarch64-apple-ios-sim" },
  ] as const;

  const stagingDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "oni-vault-ios-"));
  try {
    const headersDir = NodePath.join(stagingDir, "headers");
    NodeFS.mkdirSync(headersDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(headersDir, "oni_vault_core.h"), IOS_HEADER_CONTENT, "utf8");
    NodeFS.writeFileSync(
      NodePath.join(headersDir, "module.modulemap"),
      IOS_MODULEMAP_CONTENT,
      "utf8",
    );

    const xcframeworkArgs: Array<string> = ["-create-xcframework"];

    for (const slice of slices) {
      log(`Building iOS slice ${slice.name} (${slice.rustTarget})...`);
      exec(
        "cargo",
        [
          "build",
          "--locked",
          "--release",
          "-p",
          "oni-vault-core",
          "--target",
          slice.rustTarget,
          "--manifest-path",
          BROKER_MANIFEST,
        ],
        {
          env: {
            ...process.env,
            IPHONEOS_DEPLOYMENT_TARGET: IOS_DEPLOYMENT_TARGET,
          },
        },
      );

      const builtArchive = NodePath.join(
        BROKER_TARGET_DIR,
        slice.rustTarget,
        "release",
        "liboni_vault_core.a",
      );
      if (!NodeFS.existsSync(builtArchive)) {
        throw new Error(`Missing built iOS archive: ${builtArchive}`);
      }

      const sliceDir = NodePath.join(stagingDir, slice.name);
      NodeFS.mkdirSync(sliceDir, { recursive: true });
      const stagedArchive = NodePath.join(sliceDir, "liboni_vault_core.a");
      NodeFS.copyFileSync(builtArchive, stagedArchive);
      exec("xcrun", ["strip", "-S", "-x", stagedArchive]);
      verifyIosStaticArchive(stagedArchive);

      xcframeworkArgs.push("-library", stagedArchive, "-headers", headersDir);
    }

    NodeFS.mkdirSync(NodePath.dirname(IOS_XCFRAMEWORK_OUT), { recursive: true });
    NodeFS.rmSync(IOS_XCFRAMEWORK_OUT, { recursive: true, force: true });
    xcframeworkArgs.push("-output", IOS_XCFRAMEWORK_OUT);
    exec("xcodebuild", xcframeworkArgs);

    log(`Wrote ${IOS_XCFRAMEWORK_OUT}`);
  } finally {
    NodeFS.rmSync(stagingDir, { recursive: true, force: true });
  }
}

function verifyAndroidSharedLibrary(ndkBinDir: string, soPath: string): void {
  const readelf = NodePath.join(ndkBinDir, "llvm-readelf");
  const nm = NodePath.join(ndkBinDir, "llvm-nm");

  const phdrs = exec(readelf, ["-l", soPath], { capture: true });
  const loadLines = phdrs
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("LOAD "));
  if (loadLines.length === 0) {
    throw new Error(`No ELF LOAD program headers found in ${soPath}`);
  }
  for (const line of loadLines) {
    const tokens = line.split(/\s+/);
    const alignToken = tokens.at(-1) ?? "";
    const align = Number.parseInt(alignToken, 16);
    if (!Number.isFinite(align) || align < REQUIRED_ANDROID_PAGE_SIZE) {
      throw new Error(
        `Android shared library ${soPath} has ELF LOAD alignment ${alignToken} (< 0x4000 / 16 KB): ${line}`,
      );
    }
  }

  const symbols = exec(nm, ["-D", "--defined-only", soPath], { capture: true });
  if (!symbols.includes(EXPECTED_JNI_SYMBOL)) {
    throw new Error(`Missing required JNI export '${EXPECTED_JNI_SYMBOL}' in ${soPath}`);
  }
}

function buildAndroidSharedLibraries(): void {
  const ndkBinDir = resolveAndroidNdkBinDir();
  const llvmAr = NodePath.join(ndkBinDir, "llvm-ar");
  const llvmRanlib = NodePath.join(ndkBinDir, "llvm-ranlib");
  const llvmStrip = NodePath.join(ndkBinDir, "llvm-strip");

  for (const target of ANDROID_TARGETS) {
    const clang = NodePath.join(ndkBinDir, `${target.clangPrefix}${ANDROID_API_LEVEL}-clang`);
    if (!NodeFS.existsSync(clang)) {
      throw new Error(`Missing NDK clang wrapper: ${clang}`);
    }

    log(`Building Android ABI ${target.abi} (${target.rustTarget})...`);
    exec(
      "cargo",
      [
        "build",
        "--locked",
        "--release",
        "-p",
        "oni-vault-core",
        "--target",
        target.rustTarget,
        "--manifest-path",
        BROKER_MANIFEST,
      ],
      {
        env: {
          ...process.env,
          [`CC_${target.ccEnvSuffix}`]: clang,
          [`AR_${target.ccEnvSuffix}`]: llvmAr,
          [`RANLIB_${target.ccEnvSuffix}`]: llvmRanlib,
          [`CARGO_TARGET_${target.cargoEnvPrefix}_LINKER`]: clang,
          [`CARGO_TARGET_${target.cargoEnvPrefix}_AR`]: llvmAr,
          [`CARGO_TARGET_${target.cargoEnvPrefix}_RUSTFLAGS`]:
            "-C link-arg=-Wl,-z,max-page-size=16384",
        },
      },
    );

    const builtSo = NodePath.join(
      BROKER_TARGET_DIR,
      target.rustTarget,
      "release",
      "liboni_vault_core.so",
    );
    if (!NodeFS.existsSync(builtSo)) {
      throw new Error(`Missing built Android library: ${builtSo}`);
    }

    const outDir = NodePath.join(ANDROID_JNILIBS_DIR, target.abi);
    NodeFS.mkdirSync(outDir, { recursive: true });
    const outSo = NodePath.join(outDir, "liboni_vault_core.so");
    NodeFS.copyFileSync(builtSo, outSo);
    exec(llvmStrip, ["--strip-unneeded", outSo]);
    verifyAndroidSharedLibrary(ndkBinDir, outSo);

    const sizeMb = (NodeFS.statSync(outSo).size / (1024 * 1024)).toFixed(2);
    log(`Verified ${outSo} (${sizeMb} MB, 16 KB aligned, JNI ok)`);
  }
}

function main(): void {
  const parsed = NodeUtil.parseArgs({
    options: {
      platform: { type: "string", default: "all" },
    },
    strict: true,
  });

  const platform = parsed.values.platform;
  if (platform !== "ios" && platform !== "android" && platform !== "all") {
    throw new Error(`Unsupported --platform '${platform}' (expected ios, android, or all).`);
  }

  if (platform === "ios" || platform === "all") {
    buildIosXcframework();
  }
  if (platform === "android" || platform === "all") {
    buildAndroidSharedLibraries();
  }
}

main();
