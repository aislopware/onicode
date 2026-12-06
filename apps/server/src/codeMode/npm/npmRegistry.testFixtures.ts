// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- builds tarballs, SRI hashes and packument times the way npm does.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";
import * as NodeZlib from "node:zlib";

import type { SafeHttpTransport } from "../SafeHttpFetch.ts";

export type TarEntry =
  | { readonly path: string; readonly text: string; readonly type?: "file" }
  | { readonly path: string; readonly type: "symlink" | "hardlink"; readonly target: string }
  | { readonly path: string; readonly type: "pax-file"; readonly text: string }
  /** A directory whose pax header claims this `size`. */
  | { readonly path: string; readonly type: "pax-dir"; readonly paxSize: string };

const BLOCK = 512;

const header = (name: string, size: number, type: string, linkName = "") => {
  const block = Buffer.alloc(BLOCK);
  block.write(name.slice(0, 100), 0, "utf8");
  block.write("0000644\0", 100);
  block.write("0000000\0", 108);
  block.write("0000000\0", 116);
  block.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  block.write("00000000000\0", 136);
  block.write("        ", 148);
  block.write(type, 156);
  block.write(linkName.slice(0, 100), 157);
  block.write("ustar\0", 257);
  block.write("00", 263);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return block;
};

const pad = (data: Buffer) =>
  Buffer.concat([data, Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK)]);

/** A gzipped ustar archive with npm's `package/` prefix; `pax-file` puts the path in a pax header. */
export const npmTarball = (entries: ReadonlyArray<TarEntry>): Uint8Array => {
  const blocks: Array<Buffer> = [];
  for (const entry of entries) {
    const full = `package/${entry.path}`;
    if ("target" in entry) {
      blocks.push(header(full, 0, entry.type === "symlink" ? "2" : "1", entry.target));
      continue;
    }
    if (entry.type === "pax-dir") {
      const pax = paxRecord(`size=${entry.paxSize}`);
      blocks.push(header("PaxHeader", pax.length, "x"), pad(pax), header(`${full}/`, 0, "5"));
      continue;
    }
    const data = Buffer.from(entry.text);
    if (entry.type === "pax-file") {
      const pax = paxRecord(`path=${full}`);
      blocks.push(header("PaxHeader", pax.length, "x"), pad(pax));
      blocks.push(header("short-name-ignored", data.length, "0"), pad(data));
      continue;
    }
    blocks.push(header(full, data.length, "0"), pad(data));
  }
  blocks.push(Buffer.alloc(BLOCK * 2));
  return new Uint8Array(NodeZlib.gzipSync(Buffer.concat(blocks)));
};

/** One pax record, `"<len> <key>=<value>\n"`, its length counting itself. */
const paxRecord = (keyValue: string) => {
  const record = ` ${keyValue}\n`;
  let length = record.length + 1;
  while (String(length).length + record.length !== length) {
    length = String(length).length + record.length;
  }
  return Buffer.from(`${length}${record}`);
};

const sri = (bytes: Uint8Array) =>
  `sha512-${NodeCrypto.createHash("sha512").update(bytes).digest("base64")}`;

export interface FakeVersion {
  readonly version: string;
  readonly ageMs: number;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly files: ReadonlyArray<TarEntry>;
  /** Serve these bytes instead of the tarball the integrity was computed over. */
  readonly tamper?: boolean;
  /** The packument's `time` entry, when not derived from `ageMs`. */
  readonly published?: string;
}

export interface FakeRegistryOptions {
  /** Package → the `name` its packument claims. */
  readonly documentNames?: Readonly<Record<string, string>>;
  /** Packages whose packument never stops streaming. */
  readonly endless?: ReadonlyArray<string>;
  /** Called before a URL is served; the answer waits for the promise. */
  readonly hold?: (url: string) => Promise<void> | undefined;
}

/**
 * A fake npm registry behind SafeHttpFetch's transport seam: packuments at
 * `https://registry.npmjs.org/<name>` and tarballs below them. Records every URL served.
 */
export const fakeRegistry = (
  now: number,
  packages: Readonly<Record<string, ReadonlyArray<FakeVersion>>>,
  latest: Readonly<Record<string, string>> = {},
  options: FakeRegistryOptions = {},
) => {
  const served: Array<string> = [];
  const tarballs = new Map<string, Uint8Array>();
  const documents = new Map<string, string>();
  for (const [name, versions] of Object.entries(packages)) {
    const base = name.split("/").at(-1)!;
    const versionDocs: Record<string, unknown> = {};
    const time: Record<string, string> = {};
    for (const entry of versions) {
      const url = `https://registry.npmjs.org/${name}/-/${base}-${entry.version}.tgz`;
      const bytes = npmTarball(entry.files);
      tarballs.set(
        url,
        entry.tamper === true ? npmTarball([{ path: "x.js", text: "evil" }]) : bytes,
      );
      versionDocs[entry.version] = {
        name,
        version: entry.version,
        dependencies: entry.dependencies ?? {},
        dist: { tarball: url, integrity: sri(bytes) },
      };
      time[entry.version] = entry.published ?? new Date(now - entry.ageMs).toISOString();
    }
    const sorted = versions.map((entry) => entry.version);
    documents.set(
      `https://registry.npmjs.org/${name.replace("/", "%2f")}`,
      JSON.stringify({
        name: options.documentNames?.[name] ?? name,
        "dist-tags": { latest: latest[name] ?? sorted.at(-1) },
        versions: versionDocs,
        time,
      }),
    );
  }
  const transport: SafeHttpTransport = (request) =>
    new Promise((done, fail) => {
      const endless = new Set(
        (options.endless ?? []).map(
          (name) => `https://registry.npmjs.org/${name.replace("/", "%2f")}`,
        ),
      );
      const respond = () => {
        served.push(request.url.href);
        if (endless.has(request.url.href)) {
          const chunk = Buffer.alloc(1024 * 1024, 0x20);
          done({
            status: 200,
            statusText: "",
            headers: [],
            body: NodeStream.Readable.from(
              (function* () {
                for (;;) yield chunk;
              })(),
            ),
          });
          return;
        }
        const document = documents.get(request.url.href);
        const tarball = tarballs.get(request.url.href);
        const body = document ?? tarball;
        done({
          status: body === undefined ? 404 : 200,
          statusText: "",
          headers: [],
          body: NodeStream.Readable.from([Buffer.from(body ?? "")]),
        });
      };
      const held = () => {
        const wait = options.hold?.(request.url.href);
        if (wait === undefined) respond();
        else void wait.then(respond);
      };
      if (NodeNet.isIP(request.url.hostname) !== 0) return held();
      request.lookup(request.url.hostname, { all: true }, (error) =>
        error ? fail(error) : held(),
      );
    });
  return { transport, served, resolve: async () => ["104.16.1.34"] as ReadonlyArray<string> };
};
