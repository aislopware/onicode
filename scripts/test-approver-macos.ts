// oxlint-disable effecttsgo/node-builtin-import -- Standalone test runner for macOS Swift Approver + Rust FFI.
// oxlint-disable onicode/no-global-process-runtime -- Standalone test runner without Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const REPO_ROOT = NodePath.resolve(NodeURL.fileURLToPath(new URL("..", import.meta.url)));

if (process.platform !== "darwin") {
  process.stdout.write(
    "[test-approver] Skipping macOS Onicode Approver tests on non-darwin platform.\n",
  );
  process.exit(0);
}

const brokerManifest = NodePath.join(REPO_ROOT, "native/onicode-broker/Cargo.toml");
const approverPackage = NodePath.join(REPO_ROOT, "native/onicode-approver");
const debugLibDir = NodePath.join(REPO_ROOT, "native/onicode-broker/target/debug");

NodeChildProcess.execFileSync(
  "cargo",
  ["build", "--locked", "-p", "oni-vault-core", "--manifest-path", brokerManifest],
  { cwd: REPO_ROOT, stdio: "inherit" },
);

NodeChildProcess.execFileSync("swift", ["test", "--package-path", approverPackage], {
  cwd: REPO_ROOT,
  env: {
    ...process.env,
    ONI_VAULT_CORE_LIB_DIR: debugLibDir,
  },
  stdio: "inherit",
});
