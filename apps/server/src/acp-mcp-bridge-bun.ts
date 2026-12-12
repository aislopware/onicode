import { runAcpMcpBridge } from "./mcp/acpMcpBridgeFast.ts";

function ignoreOutputError(): void {}

process.stdout.on("error", ignoreOutputError);
process.stderr.on("error", ignoreOutputError);
process.once("SIGTERM", () => process.stdin.destroy());

const code = await runAcpMcpBridge(process.env, process.stdin, process.stdout);
process.exitCode = code;
// Aborted sockets and the stdin handle must not hold the process past the client.
if (code === 0) process.exit();
