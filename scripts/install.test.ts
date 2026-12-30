// oxlint-disable effecttsgo/node-builtin-import -- Drives the real shell installer against a local GitHub fixture.
import * as HostProcess from "@onicode/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

/** The launcher install.sh, `onicode install`, and `onicode update` write; exec by absolute path. */
const launcherScript = (executable: string) =>
  `#!/bin/sh\nexec '${executable.replaceAll("'", "'\\''")}' "$@"\n`;

const nightlies = Array.from({ length: 100 }, (_, index) => ({
  tag_name: `v1.2.4-nightly.20261020.${200 - index}`,
}));

// regression: #22490
describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("installer channel lookup", () => {
  it.each([
    // regression: #32897
    ["stable", "1.2.3", 1],
    ["nightly", "1.2.4-nightly.20261020.200", 0],
    ["preview", "1.2.4-preview.20261019.50", 0],
  ])("finds %s %s in minified releases after %i HTTP 504s", async (channel, version, failures) => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "oni-install-index-"));
    const target = NodePath.join(root, "home/runtime/versions", version);
    const server = NodeHttp.createServer((request, response) => {
      if (failures-- > 0) return response.writeHead(504).end();
      const url = new URL(request.url ?? "/", "http://fixture");
      const body =
        url.pathname === "/aislopware/onicode/releases/latest" &&
        request.headers.accept === "application/json"
          ? { tag_name: "v1.2.3" }
          : url.pathname === "/repos/aislopware/onicode/releases"
            ? {
                "1": nightlies,
                "2": [{ tag_name: "v1.2.4-preview.20261019.50" }, { tag_name: "v1.2.3" }],
              }[url.searchParams.get("page") ?? ""]
            : undefined;
      if (body === undefined) response.statusCode = 404;
      response.end(JSON.stringify(body ?? []));
    });
    try {
      // An existing completed install isolates release resolution from archive downloads.
      await NodeFSP.mkdir(target, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(target, ".install-complete"), `${version}\n`);
      await NodeFSP.writeFile(NodePath.join(target, "onicode"), "#!/bin/sh\n", { mode: 0o755 });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
      const origin = `http://127.0.0.1:${address.port}`;
      const source = await NodeFSP.readFile(
        NodePath.resolve(import.meta.dirname, "install.sh"),
        "utf8",
      );
      const installer = NodePath.join(root, "install.sh");
      await NodeFSP.writeFile(installer, source.replace(/https:\/\/(api\.)?github\.com/g, origin));
      const { code, output } = await new Promise<{ code: number | null; output: string }>(
        (resolve, reject) => {
          const child = NodeChildProcess.spawn("sh", [installer], {
            env: {
              ...process.env,
              ONICODE_VERSION: "",
              ONICODE_CHANNEL: channel,
              ONICODE_HOME: NodePath.join(root, "home"),
              ONICODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
              // A wrong version must fail here instead of downloading a real release.
              ONICODE_RELEASE_BASE_URL: origin,
            },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let output = "";
          child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, output }));
        },
      );
      expect(code, output).toBe(0);
      expect(output).toContain(`Installed Onicode ${version}`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

/** Runs an installer for a version that is already unpacked, so only the onicode command step runs. */
async function installOver(input: {
  readonly script: "install.sh" | "install.ps1";
  readonly home: string;
  readonly binDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}) {
  const target = NodePath.join(input.home, "runtime", "versions", "1.2.3");
  await NodeFSP.mkdir(target, { recursive: true });
  await NodeFSP.writeFile(NodePath.join(target, ".install-complete"), "1.2.3\n");
  const binary = input.script === "install.sh" ? "onicode" : "onicode.exe";
  await NodeFSP.writeFile(NodePath.join(target, binary), "", { mode: 0o755 });
  const installer = NodePath.resolve(import.meta.dirname, input.script);
  const [command, args] =
    input.script === "install.sh"
      ? ["sh", [installer]]
      : ["powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", installer]];
  const result = NodeChildProcess.spawnSync(command, args, {
    encoding: "utf8",
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    env: {
      ...process.env,
      ONICODE_CHANNEL: "",
      ONICODE_VERSION: "1.2.3",
      ONICODE_HOME: input.home,
      ONICODE_INSTALL_BIN_DIR: input.binDir,
      ONICODE_RELEASE_BASE_URL: "http://127.0.0.1:9",
      ...input.env,
    },
  });
  return { code: result.status, output: `${result.stdout}${result.stderr}`, target };
}

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "install.sh onicode command",
  () => {
    it("replaces only this home's own launchers and prints a PATH command", async () => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "oni-install-link-"));
      try {
        const home = NodePath.join(root, "home");
        const binDir = NodePath.join(root, "bin");
        const link = NodePath.join(binDir, "onicode");
        await NodeFSP.mkdir(binDir, { recursive: true });

        await NodeFSP.writeFile(link, "#!/bin/sh\necho mine\n");
        const foreign = await installOver({ script: "install.sh", home, binDir });
        expect(foreign.code).not.toBe(0);
        expect(foreign.output).toContain(`another onicode is already at ${link}`);
        expect(await NodeFSP.readFile(link, "utf8")).toBe("#!/bin/sh\necho mine\n");
        // Not even from inside the versions folder, where `.` would resolve into it.
        const fromVersions = await installOver({
          script: "install.sh",
          home,
          binDir,
          cwd: foreign.target,
        });
        expect(fromVersions.code).not.toBe(0);
        expect(await NodeFSP.readFile(link, "utf8")).toBe("#!/bin/sh\necho mine\n");

        // A link that only looks like it points into versions (join() would normalize the ..).
        await NodeFSP.rm(link);
        await NodeFSP.mkdir(NodePath.join(home, "other"), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(home, "other/onicode"), "#!/bin/sh\n");
        await NodeFSP.symlink(`${home}/runtime/versions/../../other/onicode`, link);
        const climbing = await installOver({ script: "install.sh", home, binDir });
        expect(climbing.code).not.toBe(0);
        expect(await NodeFSP.readlink(link)).toBe(`${home}/runtime/versions/../../other/onicode`);

        // Only `<version>/onicode` counts, not another program inside a version.
        await NodeFSP.rm(link);
        await NodeFSP.symlink(NodePath.join(home, "runtime/versions/1.0.0/helper"), link);
        const sibling = await installOver({ script: "install.sh", home, binDir });
        expect(sibling.code).not.toBe(0);
        expect(await NodeFSP.readlink(link)).toBe(
          NodePath.join(home, "runtime/versions/1.0.0/helper"),
        );

        // An upgrade over an older version's link, written through a symlinked Onicode home.
        await NodeFSP.rm(link);
        await NodeFSP.symlink(NodePath.join(home, "runtime/versions/1.0.0/onicode"), link);
        await NodeFSP.symlink(home, NodePath.join(root, "alias"));
        const upgrade = await installOver({
          script: "install.sh",
          home: NodePath.join(root, "alias"),
          binDir,
          env: { HOME: root, SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" },
        });
        expect(upgrade.code, upgrade.output).toBe(0);
        expect(await NodeFSP.readFile(link, "utf8")).toBe(
          launcherScript(NodePath.join(root, "alias/runtime/versions/1.2.3/onicode")),
        );
        expect(upgrade.output).toContain(
          `printf '\\n%s\\n' 'export PATH="$PATH:$HOME/bin"' >> ~/.zshrc`,
        );

        // Containers and CI often have no SHELL; `set -u` must not stop the installer there.
        const noShell = await installOver({
          script: "install.sh",
          home,
          binDir,
          env: { HOME: root, SHELL: undefined, PATH: "/usr/bin:/bin" },
        });
        expect(noShell.code, noShell.output).toBe(0);
        expect(noShell.output).toContain(`Add ${binDir} to your PATH`);

        // Its folder on PATH with a trailing slash is still this onicode, not another one.
        const slashed = await installOver({
          script: "install.sh",
          home,
          binDir,
          env: { HOME: root, PATH: `${binDir}/:/usr/bin:/bin` },
        });
        expect(slashed.code, slashed.output).toBe(0);
        expect(slashed.output).toContain("Run onicode to use Onicode here");

        // A relative folder is made absolute, so the PATH command never follows the working directory.
        const relative = await installOver({
          script: "install.sh",
          home,
          binDir: "bin",
          cwd: root,
          env: { HOME: root, SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" },
        });
        expect(relative.code, relative.output).toBe(0);
        expect(relative.output).toContain(`'export PATH="$PATH:$HOME/bin"'`);

        // A launcher script someone edited is theirs now.
        const edited = `${launcherScript(NodePath.join(home, "runtime/versions/1.2.3/onicode"))}# mine\n`;
        await NodeFSP.writeFile(link, edited);
        const overEdited = await installOver({ script: "install.sh", home, binDir });
        expect(overEdited.code).not.toBe(0);
        expect(await NodeFSP.readFile(link, "utf8")).toBe(edited);

        await NodeFSP.rm(link);
        await NodeFSP.symlink(NodePath.join(home, "bin/onicode"), link);
        const overDesktop = await installOver({
          script: "install.sh",
          home: `${home}//`,
          binDir: `${binDir}/`,
        });
        expect(overDesktop.code, overDesktop.output).toBe(0);
        expect(await NodeFSP.readFile(link, "utf8")).toBe(
          launcherScript(NodePath.join(home, "runtime/versions/1.2.3/onicode")),
        );
      } finally {
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    });

    // regression: #67749
    it("expands a home-relative ONICODE_HOME the way the server does", async () => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "oni-install-tilde-"));
      try {
        const cwd = NodePath.join(root, "cwd");
        const binDir = NodePath.join(root, "bin");
        await NodeFSP.mkdir(cwd);
        const installed = await installOver({
          script: "install.sh",
          home: NodePath.join(root, "oni-data"),
          binDir,
          cwd,
          env: { HOME: root, ONICODE_HOME: "~/oni-data" },
        });
        expect(installed.code, installed.output).toBe(0);
        expect(await NodeFSP.readFile(NodePath.join(binDir, "onicode"), "utf8")).toBe(
          launcherScript(NodePath.join(installed.target, "onicode")),
        );
        expect(await NodeFSP.readdir(cwd)).toEqual([]);
      } finally {
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    });

    // regression: #66527
    it("keeps a desktop launcher that runs a newer build than the default channel", async () => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "oni-install-desktop-"));
      try {
        const home = NodePath.join(root, "home");
        const binDir = NodePath.join(root, "bin");
        const tools = NodePath.join(root, "tools");
        const link = NodePath.join(binDir, "onicode");
        // Like the real CLI, FORCE_COLOR styles the version even through a pipe.
        const desktop = `#!/bin/sh
if [ -n "$FORCE_COLOR" ] && [ -z "$NO_COLOR" ]; then printf '\\033[1mt3\\033[0m '; else printf 'onicode '; fi
echo 'v1.2.4-nightly.20261226.1'
`;
        for (const dir of [binDir, tools, NodePath.join(home, "bin")]) {
          await NodeFSP.mkdir(dir, { recursive: true });
        }
        await NodeFSP.writeFile(NodePath.join(home, "bin/onicode"), desktop, { mode: 0o755 });
        await NodeFSP.symlink(NodePath.join(home, "bin/onicode"), link);
        // Answers the latest stable release lookup; the output file is curl's last argument.
        await NodeFSP.writeFile(
          NodePath.join(tools, "curl"),
          `#!/bin/sh\nfor out; do :; done\necho '{"tag_name": "v1.2.3"}' > "$out"\nprintf 200\n`,
          { mode: 0o755 },
        );

        const env = {
          HOME: root,
          ONICODE_VERSION: "",
          PATH: `${tools}:/usr/bin:/bin`,
          FORCE_COLOR: "1",
          NO_COLOR: "",
        };
        const result = await installOver({ script: "install.sh", home, binDir, env });
        expect(await NodeFSP.readFile(link, "utf8"), result.output).toBe(desktop);
        expect(result.code, result.output).toBe(0);
        expect(result.output).toContain("it runs 1.2.4-nightly.20261226.1, newer than 1.2.3");

        const chosen = await installOver({
          script: "install.sh",
          home,
          binDir,
          env: { ...env, ONICODE_CHANNEL: "stable" },
        });
        expect(await NodeFSP.readFile(link, "utf8"), chosen.output).toBe(
          launcherScript(NodePath.join(chosen.target, "onicode")),
        );

        // A stable release is newer than its own nightlies.
        await NodeFSP.writeFile(
          NodePath.join(home, "bin/onicode"),
          "#!/bin/sh\necho 'onicode v1.2.3-nightly.20261226.1'\n",
        );
        await NodeFSP.rm(link);
        await NodeFSP.symlink(NodePath.join(home, "bin/onicode"), link);
        const upgrade = await installOver({ script: "install.sh", home, binDir, env });
        expect(await NodeFSP.readFile(link, "utf8"), upgrade.output).toBe(
          launcherScript(NodePath.join(upgrade.target, "onicode")),
        );
      } finally {
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    });
  },
);

describe.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "install.ps1 onicode command",
  () => {
    // regression: #67749
    it("expands a home-relative ONICODE_HOME the way the server does", async () => {
      // PowerShell takes its home folder from the account, so the test home has to be inside it.
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.homedir(), "oni-install-tilde-"));
      try {
        const cwd = NodePath.join(root, "cwd");
        const binDir = NodePath.join(root, "bin");
        await NodeFSP.mkdir(cwd);
        const installed = await installOver({
          script: "install.ps1",
          home: NodePath.join(root, "oni-data"),
          binDir,
          cwd,
          env: { ONICODE_HOME: `~/${NodePath.basename(root)}/oni-data` },
        });
        expect(installed.code, installed.output).toBe(0);
        expect(await NodeFSP.readFile(NodePath.join(binDir, "onicode.cmd"), "utf8")).toContain(
          `"${NodePath.join(installed.target, "onicode.exe")}"`,
        );
        expect(await NodeFSP.readdir(cwd)).toEqual([]);
      } finally {
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    });

    it("replaces only its own onicode.cmd, also in non-ASCII and bracketed paths", async () => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "oni-install-ps1-"));
      try {
        // Windows PowerShell 5.1 reads files as ANSI by default and expands wildcards in paths.
        const home = NodePath.join(root, "José", ".onicode");
        const binDir = NodePath.join(root, "bin[onicode]");
        const shim = NodePath.join(binDir, "onicode.cmd");
        await NodeFSP.mkdir(binDir, { recursive: true });

        const desktopShim = '@echo off\r\n"C:\\Program Files\\Onicode\\Onicode.exe" "x" %*\r\n';
        await NodeFSP.writeFile(shim, desktopShim);
        const foreign = await installOver({ script: "install.ps1", home, binDir });
        expect(foreign.code).not.toBe(0);
        expect(foreign.output).toContain("another onicode is already at");
        expect(await NodeFSP.readFile(shim, "utf8")).toBe(desktopShim);

        // A hand-edited wrapper may set its own environment; replacing it would drop that.
        const edited = `@echo off\r\nset "ONICODE_HOME=D:\\other"\r\n"${NodePath.join(home, "runtime", "versions", "1.0.0", "onicode.exe")}" %*`;
        await NodeFSP.writeFile(shim, edited, "utf8");
        const wrapper = await installOver({ script: "install.ps1", home, binDir });
        expect(wrapper.code).not.toBe(0);
        expect(await NodeFSP.readFile(shim, "utf8")).toBe(edited);

        const climbing = `@echo off\r\n"${NodePath.join(home, "runtime", "versions")}\\..\\other\\onicode.exe" %*`;
        await NodeFSP.writeFile(shim, climbing, "utf8");
        const outside = await installOver({ script: "install.ps1", home, binDir });
        expect(outside.code).not.toBe(0);
        expect(await NodeFSP.readFile(shim, "utf8")).toBe(climbing);

        const older = NodePath.join(home, "runtime", "versions", "1.0.0", "onicode.exe");
        await NodeFSP.writeFile(shim, `@echo off\r\n"${older}" %*`, "utf8");
        const upgrade = await installOver({ script: "install.ps1", home, binDir });
        expect(upgrade.code, upgrade.output).toBe(0);
        expect(await NodeFSP.readFile(shim, "utf8")).toContain(
          NodePath.join(upgrade.target, "onicode.exe"),
        );

        const again = await installOver({ script: "install.ps1", home, binDir });
        expect(again.code, again.output).toBe(0);

        // Another onicode first on PATH still runs, so the installer names this one in full.
        const otherBin = NodePath.join(root, "other");
        await NodeFSP.mkdir(otherBin);
        await NodeFSP.writeFile(NodePath.join(otherBin, "onicode.cmd"), "@echo off\r\n");
        // Windows spells it Path; a second PATH key would be ambiguous.
        const pathKey =
          Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
        const shadowed = await installOver({
          script: "install.ps1",
          home,
          binDir,
          env: { [pathKey]: `${otherBin};${process.env[pathKey] ?? ""}` },
        });
        expect(shadowed.code, shadowed.output).toBe(0);
        expect(shadowed.output).toContain(
          `Another onicode at ${NodePath.join(otherBin, "onicode.cmd")} runs first`,
        );

        // Its own folder on PATH with a trailing separator is already on PATH.
        const slashed = await installOver({
          script: "install.ps1",
          home,
          binDir,
          env: { [pathKey]: `${binDir}\\;${process.env[pathKey] ?? ""}` },
        });
        expect(slashed.code, slashed.output).toBe(0);
        expect(slashed.output).toContain("to use Onicode here");
        // The same when the install folder itself is given with a trailing separator.
        const bothSlashed = await installOver({
          script: "install.ps1",
          home,
          binDir: `${binDir}\\`,
          env: { [pathKey]: `${binDir}\\;${process.env[pathKey] ?? ""}` },
        });
        expect(bothSlashed.code, bothSlashed.output).toBe(0);
        expect(bothSlashed.output).toContain("to use Onicode here");
      } finally {
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    });
  },
);

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("installer archive", () => {
  it.each([
    ...["home\\data", "home\ndata"].flatMap((homeName) =>
      [true, false].map((validChecksum) => ({ homeName, validChecksum, cache: "empty" })),
    ),
    { homeName: "home", validChecksum: true, cache: "missing binary" },
    { homeName: "home", validChecksum: true, cache: "non-executable binary" },
  ])(
    "installs with $cache in $homeName and valid checksum $validChecksum",
    async ({ homeName, validChecksum, cache }) => {
      const availableTools = ["sha256sum", "shasum"].filter(
        (tool) =>
          NodeChildProcess.spawnSync("sh", ["-c", 'command -v "$1"', "sh", tool]).status === 0,
      );
      expect(availableTools.length).toBeGreaterThan(0);
      for (const checksumTool of availableTools) {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "oni-install-checksum-"));
        const home = NodePath.join(root, homeName);
        const version = "1.2.3";
        const stem = `oni-${version}-linux-${HostProcess.Architecture.defaultValue()}`;
        const archiveName = `${stem}.tar.gz`;
        const server = NodeHttp.createServer();
        try {
          const tools = NodePath.join(root, "tools");
          await NodeFSP.mkdir(tools);
          for (const command of [
            "sh",
            "uname",
            "tar",
            "gzip",
            "cut",
            "cat",
            "curl",
            "grep",
            "mkdir",
            "mktemp",
            "rm",
            "mv",
            "ln",
            "chmod",
            "sed",
            checksumTool,
          ]) {
            const executable = NodeChildProcess.execFileSync(
              "sh",
              ["-c", 'command -v "$1"', "sh", command],
              { encoding: "utf8" },
            ).trim();
            await NodeFSP.symlink(executable, NodePath.join(tools, command));
          }
          await NodeFSP.mkdir(NodePath.join(root, stem));
          await NodeFSP.writeFile(
            NodePath.join(root, stem, "onicode"),
            "#!/bin/sh\necho 'onicode v1.2.3'\n",
            { mode: 0o755 },
          );
          if (cache !== "empty") {
            const cached = NodePath.join(home, "runtime", "versions", version);
            await NodeFSP.mkdir(cached, { recursive: true });
            await NodeFSP.writeFile(NodePath.join(cached, ".install-complete"), `${version}\n`);
            if (cache === "non-executable binary")
              await NodeFSP.writeFile(NodePath.join(cached, "onicode"), "#!/bin/sh\n", {
                mode: 0o644,
              });
          }
          const archivePath = NodePath.join(root, archiveName);
          NodeChildProcess.execFileSync("tar", ["-czf", archivePath, "-C", root, stem]);
          const archive = await NodeFSP.readFile(archivePath);
          const digest = NodeCrypto.createHash("sha256").update(archive).digest("hex");
          server.on("request", (request, response) => {
            response.end(
              request.url?.endsWith("/SHA256SUMS")
                ? `${validChecksum ? digest : "0".repeat(64)}  ${archiveName}\n`
                : archive,
            );
          });
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          const address = server.address();
          if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
          const { code, output } = await new Promise<{ code: number | null; output: string }>(
            (resolve, reject) => {
              const child = NodeChildProcess.spawn(
                "sh",
                [NodePath.resolve(import.meta.dirname, "install.sh")],
                {
                  env: {
                    ...process.env,
                    PATH: tools,
                    ONICODE_VERSION: version,
                    ONICODE_HOME: home,
                    ONICODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
                    ONICODE_RELEASE_BASE_URL: `http://127.0.0.1:${address.port}`,
                  },
                  stdio: ["ignore", "pipe", "pipe"],
                },
              );
              let output = "";
              child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
              child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
              child.on("error", reject);
              child.on("close", (code) => resolve({ code, output }));
            },
          );
          const versions = NodePath.join(home, "runtime/versions");
          if (validChecksum) {
            expect(code, `${checksumTool}: ${output}`).toBe(0);
            expect(
              await NodeFSP.readFile(NodePath.join(versions, version, ".install-complete"), "utf8"),
            ).toBe("1.2.3\n");
            expect(
              NodeChildProcess.execFileSync(NodePath.join(root, "bin/onicode"), ["--version"], {
                encoding: "utf8",
              }).trim(),
            ).toBe("onicode v1.2.3");
          } else {
            expect(code).not.toBe(0);
            expect(output).toContain("checksum mismatch");
            expect(output).not.toContain("Installed Onicode");
            expect(await NodeFSP.readdir(versions)).toEqual([]);
          }
        } finally {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
          await NodeFSP.rm(root, { recursive: true, force: true });
        }
      }
    },
  );
});
