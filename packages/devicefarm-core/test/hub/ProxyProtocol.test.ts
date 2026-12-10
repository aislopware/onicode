// @effect-diagnostics nodeBuiltinImport:off -- Integration tests send raw PROXY v2 bytes over node:net sockets.
import * as NodeNet from "node:net";

import { TailscaleWhoisCache, type TailscaleWhoisResult } from "@onicode/tailscale/localApi";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as fc from "fast-check";

import * as FarmDb from "../../src/hub/FarmDb.ts";
import * as Hub from "../../src/hub/Hub.ts";
import * as HubConfig from "../../src/hub/HubConfig.ts";
import { HubServer } from "../../src/hub/HubServer.ts";
import { formatIpv6 } from "../../src/hub/ip.ts";
import * as ProxyProtocol from "../../src/hub/ProxyProtocol.ts";
import * as ProxyV2Listener from "../../src/hub/ProxyV2Listener.ts";

import { sha256Hex } from "../../src/hub/util.ts";

const sendRawTcp = (port: number, payload: Uint8Array, stopAtHeaders = false): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = NodeNet.createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(payload);
    });
    const chunks: Array<Buffer> = [];
    socket.on("data", (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      if (stopAtHeaders) {
        const text = Buffer.concat(chunks).toString("utf8");
        if (text.includes("\r\n\r\n")) {
          socket.destroy();
          resolve(text);
        }
      }
    });
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
  });

const concatBytes = (...parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
};

describe("ProxyProtocol pure parser", () => {
  it("round-trips IPv4, IPv6, and LOCAL headers with arbitrary TLVs", () => {
    const u8 = fc.integer({ min: 0, max: 255 });
    const u16 = fc.integer({ min: 0, max: 0xffff });

    fc.assert(
      fc.property(
        fc.tuple(u8, u8, u8, u8),
        u16,
        fc.tuple(u8, u8, u8, u8),
        u16,
        fc.uint8Array({ maxLength: 64 }),
        (srcIp, srcPort, dstIp, dstPort, tlvs) => {
          const encoded = ProxyProtocol.encode(
            {
              _tag: "Proxy",
              source: { ip: srcIp, port: srcPort },
              destination: { ip: dstIp, port: dstPort },
            },
            tlvs,
          );
          const len = ProxyProtocol.headerLength(encoded.subarray(0, 16));
          expect(len).toEqual({ ok: true, value: encoded.length });
          const parsed = ProxyProtocol.parse(encoded);
          expect(parsed).toEqual({
            ok: true,
            value: { _tag: "Proxy", ip: srcIp.join("."), port: srcPort },
          });
        },
      ),
    );

    fc.assert(
      fc.property(
        fc.array(u16, { minLength: 8, maxLength: 8 }),
        u16,
        fc.array(u16, { minLength: 8, maxLength: 8 }),
        u16,
        fc.uint8Array({ maxLength: 32 }),
        (srcIp, srcPort, dstIp, dstPort, tlvs) => {
          const encoded = ProxyProtocol.encode(
            {
              _tag: "Proxy",
              source: { ip: srcIp, port: srcPort },
              destination: { ip: dstIp, port: dstPort },
            },
            tlvs,
          );
          const parsed = ProxyProtocol.parse(encoded);
          expect(parsed).toEqual({
            ok: true,
            value: { _tag: "Proxy", ip: formatIpv6(srcIp), port: srcPort },
          });
        },
      ),
    );

    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 32 }), (tlvs) => {
        const encoded = ProxyProtocol.encode({ _tag: "Local" }, tlvs);
        expect(ProxyProtocol.parse(encoded)).toEqual({ ok: true, value: { _tag: "Local" } });
      }),
    );
  });

  it("rejects malformed signatures, versions, commands, and truncated buffers", () => {
    expect(ProxyProtocol.headerLength(new Uint8Array(8)).ok).toBe(false);
    expect(ProxyProtocol.parse(new TextEncoder().encode("GET / HTTP/1.1\r\n\r\n")).ok).toBe(false);
    const valid = ProxyProtocol.encode({ _tag: "Local" });
    const badVer = new Uint8Array(valid);
    badVer[12] = 0x10;
    expect(ProxyProtocol.parse(badVer).ok).toBe(false);
    const badCmd = new Uint8Array(valid);
    badCmd[12] = 0x22;
    expect(ProxyProtocol.parse(badCmd).ok).toBe(false);
    const shortBody = ProxyProtocol.encode({
      _tag: "Proxy",
      source: { ip: [100, 64, 0, 1], port: 443 },
      destination: { ip: [100, 64, 0, 2], port: 8780 },
    }).subarray(0, 20);
    expect(ProxyProtocol.parse(shortBody).ok).toBe(false);
  });
});

describe("ProxyV2Listener HTTP integration", () => {
  it.live("propagates PROXY v2 IPv4, IPv6, LOCAL, and enforces tailnet_only", () =>
    Effect.gen(function* () {
      const whoisMap = new Map<string, TailscaleWhoisResult>([
        [
          "100.64.1.42",
          {
            node: { id: "node-v4", name: "macbook-v4", tags: [] },
            user: { loginName: "alice@example.com", displayName: "Alice" },
            capabilities: {},
          },
        ],
        [
          "fd7a:115c:a1e0::12",
          {
            node: { id: "node-v6", name: "macbook-v6", tags: [] },
            user: { loginName: "bob@example.com", displayName: "Bob" },
            capabilities: {},
          },
        ],
      ]);

      const fakeWhois = Layer.succeed(TailscaleWhoisCache, {
        whois: (ip) => Effect.succeed(Option.fromUndefinedOr(whoisMap.get(ip))),
        invalidate: () => Effect.void,
        invalidateAll: Effect.void,
      });

      const agentSecret = "proxy-agent-secret";
      const cfg: HubConfig.HubConfig["Service"] = {
        ...HubConfig.defaults("0.99.0-test"),
        listen: "127.0.0.1:0",
        proxyListen: "127.0.0.1:0",
        db: ":memory:",
        tailnetOnly: true,
        allowUsers: ["*@example.com"],
        admins: ["alice@example.com"],
        agents: [{ id: "agent-proxy", tokenSha256: sha256Hex(agentSecret) }],
      };

      const layer = HubServer.layer.pipe(
        Layer.provideMerge(Hub.coreLayer),
        Layer.provideMerge(
          Layer.mergeAll(HubConfig.layerValue(cfg), FarmDb.layer(":memory:"), fakeWhois),
        ),
      );

      yield* Effect.gen(function* () {
        const server = yield* HubServer;
        const proxyPort = server.proxyAddress!.port;

        const reqBytes = new TextEncoder().encode(
          "GET /v1/whoami HTTP/1.1\r\nHost: farm.tail.ts.net\r\nConnection: close\r\n\r\n",
        );

        // 1. IPv4 tailnet peer via PROXY v2 resolves WhoIs as alice (admin).
        const v4Hdr = ProxyProtocol.encode({
          _tag: "Proxy",
          source: { ip: [100, 64, 1, 42], port: 51234 },
          destination: { ip: [127, 0, 0, 1], port: proxyPort },
        });
        const v4Resp = yield* Effect.promise(() =>
          sendRawTcp(proxyPort, concatBytes(v4Hdr, reqBytes)),
        );
        expect(v4Resp).toContain("HTTP/1.1 200");
        const v4Body = JSON.parse(v4Resp.split("\r\n\r\n")[1]!) as {
          principal: string;
          ip: string;
          admin: boolean;
        };
        expect(v4Body.principal).toBe("alice@example.com");
        expect(v4Body.ip).toBe("100.64.1.42");
        expect(v4Body.admin).toBe(true);

        // 2. IPv6 tailnet peer via PROXY v2 resolves WhoIs as bob (non-admin).
        const v6Hdr = ProxyProtocol.encode({
          _tag: "Proxy",
          source: { ip: [0xfd7a, 0x115c, 0xa1e0, 0, 0, 0, 0, 0x0012], port: 60000 },
          destination: { ip: [0, 0, 0, 0, 0, 0, 0, 1], port: proxyPort },
        });
        const v6Resp = yield* Effect.promise(() =>
          sendRawTcp(proxyPort, concatBytes(v6Hdr, reqBytes)),
        );
        expect(v6Resp).toContain("HTTP/1.1 200");
        const v6Body = JSON.parse(v6Resp.split("\r\n\r\n")[1]!) as {
          principal: string;
          ip: string;
          admin: boolean;
        };
        expect(v6Body.principal).toBe("bob@example.com");
        expect(v6Body.ip).toBe("fd7a:115c:a1e0::12");
        expect(v6Body.admin).toBe(false);

        // 3. LOCAL header keeps loopback peer -> local admin.
        const localHdr = ProxyProtocol.encode({ _tag: "Local" });
        const localResp = yield* Effect.promise(() =>
          sendRawTcp(proxyPort, concatBytes(localHdr, reqBytes)),
        );
        expect(localResp).toContain("HTTP/1.1 200");
        const localBody = JSON.parse(localResp.split("\r\n\r\n")[1]!) as { principal: string };
        expect(localBody.principal).toBe("local");

        // 4. Non-tailnet IP via PROXY v2 is blocked by tailnet_only before auth/routing.
        const publicHdr = ProxyProtocol.encode({
          _tag: "Proxy",
          source: { ip: [203, 0, 113, 9], port: 44444 },
          destination: { ip: [127, 0, 0, 1], port: proxyPort },
        });
        const publicResp = yield* Effect.promise(() =>
          sendRawTcp(proxyPort, concatBytes(publicHdr, reqBytes)),
        );
        expect(publicResp).toContain("HTTP/1.1 403");
        expect(publicResp).toContain("TAILNET_ONLY");

        // 5. WebSocket upgrade over PROXY v2 succeeds for tailnet IP and fails for public IP.
        const wsUpgradeBytes = new TextEncoder().encode(
          [
            "GET /agent/connect HTTP/1.1",
            "Host: farm.tail.ts.net",
            `Authorization: Bearer ${agentSecret}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Version: 13",
            "",
            "",
          ].join("\r\n"),
        );
        const wsOk = yield* Effect.promise(() =>
          sendRawTcp(proxyPort, concatBytes(v4Hdr, wsUpgradeBytes), true),
        );
        expect(wsOk).toContain("HTTP/1.1 101");

        const wsDenied = yield* Effect.promise(() =>
          sendRawTcp(proxyPort, concatBytes(publicHdr, wsUpgradeBytes)),
        );
        expect(wsDenied).toContain("HTTP/1.1 403");
        expect(wsDenied).toContain("TAILNET_ONLY");
      }).pipe(Effect.provide(layer));

      // 6. Non-loopback proxy_listen is refused.
      const nonLoopback = yield* Effect.result(
        ProxyV2Listener.make("0.0.0.0:0", {} as import("node:http").Server),
      );
      expect(nonLoopback._tag).toBe("Failure");
    }),
  );
});
