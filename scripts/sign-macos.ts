// oxlint-disable effecttsgo/node-builtin-import -- Standalone electron-builder macOS signing hook without Effect runtime.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  sign as signApplication,
  type OptionsForFileOptions,
  type PerFileSignOptions,
  type SignOptions,
} from "@electron/osx-sign";

const REPO_ROOT = NodePath.resolve(NodeURL.fileURLToPath(new URL("..", import.meta.url)));

export const BROKER_MINIMAL_ENTITLEMENTS_PATH = NodePath.join(
  REPO_ROOT,
  "apps/desktop/resources/entitlements.broker.mac.plist",
);

const ISOLATED_SECRET_HELPER_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:^|\/)secret-broker\/(?:onicode-broker|oni-secret)$/,
  /(?:^|\/)Onicode Approver\.app(?:\/|$)/,
];

/**
 * Returns true when `filePath` is one of the zero-exposure secret broker/approver binaries
 * that must be signed with strict Hardened Runtime and ZERO Electron JIT/library-validation
 * relaxations.
 */
export function isIsolatedSecretHelperPath(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/");
  return ISOLATED_SECRET_HELPER_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function createIsolatedOptionsForFile(
  baseOptionsForFile?: (filePath: string, options: OptionsForFileOptions) => PerFileSignOptions,
  minimalEntitlementsPath: string = BROKER_MINIMAL_ENTITLEMENTS_PATH,
): (filePath: string, options: OptionsForFileOptions) => PerFileSignOptions {
  return (filePath: string, context: OptionsForFileOptions): PerFileSignOptions => {
    const base = baseOptionsForFile ? baseOptionsForFile(filePath, context) : {};
    if (isIsolatedSecretHelperPath(filePath)) {
      return {
        ...base,
        hardenedRuntime: true,
        entitlements: minimalEntitlementsPath,
      };
    }
    return base;
  };
}

export default async function sign(options: SignOptions): Promise<void> {
  await signApplication({
    ...options,
    batchCodesignCalls: true,
    optionsForFile: createIsolatedOptionsForFile(options.optionsForFile),
  });
}
