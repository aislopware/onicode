import { NO_CAPABILITIES, type DeviceInfo } from "@onicode/devicefarm-contracts/domain";
import { encodeVideoFrame, VideoTag } from "@onicode/devicefarm-contracts/serveSim";
import type { LeaseRequest } from "@onicode/devicefarm-contracts/views";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as fc from "fast-check";

import { adbBindHost } from "../../src/hub/AdbPorts.ts";
import { rewritePreflightUploadUrl } from "../../src/hub/AgentDeviceProxy.ts";
import { clampBatch, exploreUrl, insertUrl, toVlogsLine } from "../../src/hub/AuditShipper.ts";
import {
  type Affinity,
  choose,
  effectiveCapabilities,
  osMatches,
  refusalReason,
  validateLeaseId,
} from "../../src/hub/Choose.ts";
import type { DevEntry } from "../../src/hub/model.ts";
import { installHubUrl, safeInstallUrl } from "../../src/hub/PublicUrl.ts";
import { TagAwareVideoQueue } from "../../src/hub/StreamRelays.ts";

const baseRequest = (overrides?: Partial<LeaseRequest>): LeaseRequest => ({
  platform: null,
  kind: null,
  class: null,
  model: null,
  min_os: null,
  os: null,
  device: null,
  minutes: null,
  sticky: null,
  wait: null,
  purpose: null,
  agent_device: false,
  mode: null,
  except: [],
  baseline: null,
  image_tag: null,
  requires: [],
  ephemeral: false,
  run_id: null,
  label: null,
  lease_id: null,
  requester: null,
  exclude_devices: [],
  ...overrides,
});

const makeDevice = (
  overrides?: Partial<Omit<DevEntry, "info">> & { readonly info?: Partial<DeviceInfo> },
): DevEntry => ({
  agent: overrides?.agent ?? "agent-1",
  online: overrides?.online ?? true,
  disabled: overrides?.disabled ?? false,
  adbPort: overrides?.adbPort ?? 15001,
  info: {
    id: "android-1",
    platform: "android",
    kind: "real",
    driver: "android-usb",
    serial: "SER-1",
    model: "Pixel 9",
    name: "pixel-9",
    os_version: "15.1",
    class: "phone",
    state: "ready",
    tags: ["gpu", "canary"],
    capabilities: {
      adb: true,
      agent_device: true,
      stream: true,
      mjpeg: true,
      screenshot: true,
    },
    props: { image_tag: "release-42" },
    ...overrides?.info,
  },
});

describe("Choose.choose", () => {
  it("picks most recently used device for sticky caller, breaking ties by id", () => {
    const history: ReadonlyArray<Affinity> = [
      { principal: "alice", device_id: "dev-b", last_used: 200, uses: 1 },
      { principal: "alice", device_id: "dev-a", last_used: 200, uses: 1 },
      { principal: "alice", device_id: "dev-c", last_used: 150, uses: 5 },
    ];
    expect(choose(["dev-c", "dev-b", "dev-a"], history, "alice", true)).toEqual(["dev-a", true]);
  });

  it("prefers unowned devices over others' home devices, then least used, then id", () => {
    const history: ReadonlyArray<Affinity> = [
      { principal: "bob", device_id: "dev-1", last_used: 500, uses: 1 },
      { principal: "bob", device_id: "dev-2", last_used: 100, uses: 10 },
      { principal: "alice", device_id: "dev-3", last_used: 900, uses: 3 },
      { principal: "alice", device_id: "dev-4", last_used: 900, uses: 1 },
    ];
    // sticky=false: dev-3 and dev-4 have others=0; dev-4 has fewer total uses.
    expect(choose(["dev-1", "dev-2", "dev-3", "dev-4"], history, "alice", false)).toEqual([
      "dev-4",
      false,
    ]);
    // When only bob's devices are free, dev-2 was used least recently by others (100 < 500).
    expect(choose(["dev-1", "dev-2"], history, "alice", false)).toEqual(["dev-2", false]);
  });

  it("returns undefined for an empty free list", () => {
    expect(choose([], [], "alice", true)).toBeUndefined();
  });

  it("satisfies deterministic membership and sticky optimality properties", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.stringMatching(/^d[0-9]{1,2}$/), { minLength: 1, maxLength: 8 }),
        fc.array(
          fc.record({
            principal: fc.constantFrom("alice", "bob", "ci"),
            device_id: fc.stringMatching(/^d[0-9]{1,2}$/),
            last_used: fc.integer({ min: 1, max: 10_000 }),
            uses: fc.integer({ min: 1, max: 100 }),
          }),
          { maxLength: 20 },
        ),
        fc.boolean(),
        (free, history, sticky) => {
          const picked = choose(free, history, "alice", sticky);
          expect(picked).toBeDefined();
          const [id, stickyHit] = picked!;
          expect(free).toContain(id);
          // Reversing input order must yield the exact same choice.
          expect(choose([...free].reverse(), history, "alice", sticky)).toEqual(picked);
          if (!sticky) {
            expect(stickyHit).toBe(false);
          } else {
            const myFree = history.filter(
              (h) => h.principal === "alice" && free.includes(h.device_id),
            );
            expect(stickyHit).toBe(myFree.length > 0);
            if (myFree.length > 0) {
              const maxLast = Math.max(...myFree.map((h) => h.last_used));
              const chosenMax = Math.max(
                ...myFree.filter((h) => h.device_id === id).map((h) => h.last_used),
              );
              expect(chosenMax).toBe(maxLast);
            }
          }
        },
      ),
    );
  });
});

describe("Choose.osMatches", () => {
  it("supports prefixes, exact versions, comparators, ranges, and AND clauses", () => {
    expect(osMatches("iOS 18.5", "18")).toBe(true);
    expect(osMatches("iOS 18.5.1", "18.5")).toBe(true);
    expect(osMatches("iOS 18.5.1", "18.5.1")).toBe(true);
    expect(osMatches("iOS 18.5.1", "18.5.2")).toBe(false);
    expect(osMatches("18.5", "=18.5")).toBe(true);
    expect(osMatches("18.5", "==18.5")).toBe(true);
    expect(osMatches("18.5", ">=17, <19")).toBe(true);
    expect(osMatches("19.0", ">=17, <19")).toBe(false);
    expect(osMatches("17.3", ">17.2, <=18")).toBe(true);
    expect(osMatches("18.9", "<=18")).toBe(true);
    expect(osMatches("17.0", "17..19")).toBe(true);
    expect(osMatches("19.0", "17..19")).toBe(false);
    expect(osMatches("19.4", "17..=19")).toBe(true);
    expect(osMatches("20.0", "17..=19")).toBe(false);
    expect(osMatches("unknown", "18")).toBe(false);
  });
});

describe("Choose.refusalReason", () => {
  it("enforces all 16 refusal checks in exact order", () => {
    const dev = makeDevice();
    const noneDrained = new Set<string>();
    const noneBusy = new Map<string, string>();

    expect(refusalReason(dev, undefined, noneDrained, noneBusy, baseRequest())).toBeUndefined();
    expect(
      refusalReason(makeDevice({ online: false }), undefined, noneDrained, noneBusy, baseRequest()),
    ).toBe("offline");
    expect(
      refusalReason(
        makeDevice({ disabled: true }),
        undefined,
        noneDrained,
        noneBusy,
        baseRequest(),
      ),
    ).toBe("disabled");
    expect(
      refusalReason(
        makeDevice({ info: { state: "stopped", kind: "real" } }),
        undefined,
        noneDrained,
        noneBusy,
        baseRequest(),
      ),
    ).toBe("stopped");
    expect(
      refusalReason(
        makeDevice({ info: { state: "stopped", kind: "virtual" } }),
        undefined,
        noneDrained,
        noneBusy,
        baseRequest(),
      ),
    ).toBeUndefined();
    expect(
      refusalReason(
        makeDevice({ info: { state: "unavailable", detail: "boot loop" } }),
        undefined,
        noneDrained,
        noneBusy,
        baseRequest(),
      ),
    ).toBe("boot loop");
    expect(
      refusalReason(dev, undefined, noneDrained, noneBusy, baseRequest({ platform: "ios" })),
    ).toBe("platform android");
    expect(
      refusalReason(dev, undefined, noneDrained, noneBusy, baseRequest({ kind: "virtual" })),
    ).toBe("kind real");
    expect(
      refusalReason(dev, undefined, noneDrained, noneBusy, baseRequest({ class: "tablet" })),
    ).toBe("class phone");
    expect(
      refusalReason(dev, undefined, noneDrained, noneBusy, baseRequest({ device: "other" })),
    ).toBe("different device");
    expect(
      refusalReason(
        dev,
        undefined,
        noneDrained,
        noneBusy,
        baseRequest({ exclude_devices: ["SER-1"] }),
      ),
    ).toBe("excluded by request");
    expect(
      refusalReason(dev, undefined, noneDrained, noneBusy, baseRequest({ model: "iphone" })),
    ).toBe("model Pixel 9");
    expect(refusalReason(dev, undefined, noneDrained, noneBusy, baseRequest({ min_os: 16 }))).toBe(
      "os 15.1 < 16",
    );
    expect(refusalReason(dev, undefined, noneDrained, noneBusy, baseRequest({ os: "16" }))).toBe(
      "os 15.1 != 16",
    );
    expect(
      refusalReason(dev, undefined, noneDrained, noneBusy, baseRequest({ image_tag: "missing" })),
    ).toBe("missing image_tag missing");
    expect(
      refusalReason(
        makeDevice({ info: { capabilities: { ...NO_CAPABILITIES, adb: true } } }),
        undefined,
        noneDrained,
        noneBusy,
        baseRequest({ agent_device: true }),
      ),
    ).toBe("missing capability agent-device");
    // Explicit device bypasses agent_device capability filter.
    expect(
      refusalReason(
        makeDevice({ info: { capabilities: { ...NO_CAPABILITIES, adb: true } } }),
        undefined,
        noneDrained,
        noneBusy,
        baseRequest({ agent_device: true, device: "android-1" }),
      ),
    ).toBeUndefined();
    expect(
      refusalReason(dev, undefined, noneDrained, noneBusy, baseRequest({ requires: ["vphone"] })),
    ).toBe("missing requirement vphone");
    expect(
      refusalReason(
        dev,
        undefined,
        noneDrained,
        noneBusy,
        baseRequest({ requires: ["android-usb", "gpu", "adb"] }),
      ),
    ).toBeUndefined();
    expect(refusalReason(dev, undefined, new Set(["agent-1"]), noneBusy, baseRequest())).toBe(
      "agent 'agent-1' is drained",
    );
    expect(
      refusalReason(dev, undefined, noneDrained, new Map([["android-1", "bob"]]), baseRequest()),
    ).toBe("leased by bob");
  });
});

describe("Choose.validateLeaseId & effectiveCapabilities", () => {
  it("validates custom lease IDs and merges legacy capabilities", () => {
    expect(validateLeaseId("")).toBeDefined();
    expect(validateLeaseId("a".repeat(129))).toBeDefined();
    expect(validateLeaseId("bad/id")).toBeDefined();
    expect(validateLeaseId("ci.run_42-ios")).toBeUndefined();

    const legacyAndroid = makeDevice({ info: { capabilities: NO_CAPABILITIES } });
    expect(
      effectiveCapabilities(legacyAndroid, { ...NO_CAPABILITIES, agent_device: true }),
    ).toEqual({
      adb: true,
      agent_device: true,
      stream: false,
      mjpeg: false,
      screenshot: true,
    });
  });
});

describe("TagAwareVideoQueue (F1)", () => {
  it.effect("never drops tag 1 or tag 7 and skips tag 3 deltas until next keyframe/seed", () =>
    Effect.gen(function* () {
      const q = new TagAwareVideoQueue(4);
      const frame = (tag: VideoTag, byte: number) => ({
        tag,
        wire: encodeVideoFrame(tag, Uint8Array.of(byte)),
      });

      expect(q.push(frame(VideoTag.avcc, 1))).toBe(true);
      expect(q.push(frame(VideoTag.keyframe, 2))).toBe(true);
      expect(q.push(frame(VideoTag.delta, 3))).toBe(true);
      expect(q.push(frame(VideoTag.delta, 4))).toBe(true);
      // Queue is now full (4/4): next delta must drop and enter awaitingSync.
      expect(q.push(frame(VideoTag.delta, 5))).toBe(false);
      expect(q.awaitingSync).toBe(true);

      // Drain one item: still awaitingSync, so another delta is still skipped.
      const first = yield* q.take();
      expect(Option.isSome(first)).toBe(true);
      expect(first.pipe(Option.getOrThrow)[4]).toBe(VideoTag.avcc);
      expect(q.push(frame(VideoTag.delta, 6))).toBe(false);

      // Keyframe clears awaitingSync, and subsequent delta is accepted.
      expect(q.push(frame(VideoTag.keyframe, 7))).toBe(true);
      expect(q.awaitingSync).toBe(false);

      // Push tag-1 avcc and tag-7 end even when full: neither is ever dropped.
      q.push(frame(VideoTag.delta, 8));
      expect(q.push(frame(VideoTag.avcc, 9))).toBe(true);
      expect(q.push(frame(VideoTag.end, 10))).toBe(true);
      q.end();

      const tags: Array<number> = [];
      while (true) {
        const next = yield* q.take();
        if (Option.isNone(next)) break;
        tags.push(next.value[4]!);
      }
      expect(tags).toContain(VideoTag.avcc);
      expect(tags[tags.length - 1]).toBe(VideoTag.end);
    }),
  );
});

describe("Hub pure helpers (F13, PublicUrl, Vlogs, Preflight)", () => {
  it("strips IPv6 brackets in adbBindHost and clamps VictoriaLogs batch", () => {
    expect(adbBindHost("0.0.0.0:8780")).toBe("0.0.0.0");
    expect(adbBindHost("[::1]:8780")).toBe("::1");
    expect(adbBindHost("[fd7a:115c:a1e0::1]:8780")).toBe("fd7a:115c:a1e0::1");

    expect(clampBatch(0)).toBe(1);
    expect(clampBatch(-100)).toBe(1);
    expect(clampBatch(500)).toBe(500);
    expect(clampBatch(50_000)).toBe(10_000);
  });

  it("formats VictoriaLogs lines and URLs and sanitizes install URLs", () => {
    const line = toVlogsLine(
      {
        id: 7,
        ts: 1_700_000_000,
        principal: "alice",
        node: "macbook",
        src_ip: "100.64.0.1",
        action: "lease.create",
        device_id: "ios-1",
        lease_id: "l-1",
        detail: "",
      },
      "devicefarm",
      "hub-1",
    );
    expect(line._msg).toBe("lease.create by alice on ios-1");
    expect(line.detail).toBeUndefined();
    expect(line.device_id).toBe("ios-1");
    expect(insertUrl("https://logs.example.com/")).toBe(
      "https://logs.example.com/insert/jsonline?_stream_fields=app,host&_time_field=_time&_msg_field=_msg",
    );
    expect(exploreUrl("https://grafana.example.com/", "devicefarm")).toContain(
      "https://grafana.example.com/explore?orgId=1&left=",
    );

    expect(installHubUrl("farm.example.com")).toBe("https://farm.example.com");
    expect(installHubUrl("devicefarm:8780")).toBe("http://devicefarm:8780");
    expect(installHubUrl("[fd7a::1]:8780")).toBe("http://[fd7a::1]:8780");
    expect(installHubUrl('evil"; rm -rf ~; "')).toBe("http://127.0.0.1:8780");
    expect(safeInstallUrl("https://farm.example.com/")).toBe("https://farm.example.com");
    expect(safeInstallUrl("https://farm.example.com/$(id)")).toBeUndefined();
  });

  it("rewrites upload/preflight URLs and strips credential headers", () => {
    const raw = new TextEncoder().encode(
      JSON.stringify({
        uploadId: "up-123",
        upload: {
          url: "http://127.0.0.1:9999/agent-device/upload/direct/up-123?sig=abc",
          headers: {
            Authorization: "Bearer internal-secret",
            "x-agent-device-token": "internal-secret",
            "x-auth-token": "secret-2",
            "proxy-authorization": "Basic xyz",
            "content-type": "application/octet-stream",
          },
        },
      }),
    );
    const out = JSON.parse(
      new TextDecoder().decode(
        rewritePreflightUploadUrl(raw, "https://farm.tail.ts.net/", "/v1/leases/l1/agent-device"),
      ),
    ) as { upload: { url: string; headers: Record<string, string> } };
    expect(out.upload.url).toBe(
      "https://farm.tail.ts.net/v1/leases/l1/agent-device/upload/direct/up-123?sig=abc",
    );
    expect(Object.keys(out.upload.headers)).toEqual(["content-type"]);
  });
});
