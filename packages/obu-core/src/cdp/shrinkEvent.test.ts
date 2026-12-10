import { describe, expect, it } from "@effect/vitest";

import { type Json, type JsonObject, at } from "./json.ts";
import { MAX_EVENT_BYTES, shrinkEvent } from "./shrinkEvent.ts";
import { truncateUtf8, utf8ByteLength } from "./utf8.ts";

const encoded = (value: Json) => utf8ByteLength(JSON.stringify(value));
const shrunk = (params: JsonObject) => {
  const result = shrinkEvent(params);
  expect(encoded(result)).toBeLessThanOrEqual(MAX_EVENT_BYTES);
  return result;
};

describe("shrinkEvent", () => {
  it("drops bulk payloads and keeps the identity fields consumers read", () => {
    const big = "x".repeat(20 * 1024);
    const attach = shrunk({
      sessionId: "W1",
      waitingForDebugger: true,
      targetInfo: { targetId: "T1", type: "worker", url: `data:text/javascript,${big}` },
    });
    expect(at(attach, "sessionId")).toBe("W1");
    expect(at(attach, "targetInfo", "type")).toBe("worker");

    const download = shrunk({
      frameId: "F1",
      guid: "G1",
      url: `data:text/csv,${big}`,
      suggestedFilename: "report.csv",
    });
    expect(at(download, "guid")).toBe("G1");
    expect(at(download, "suggestedFilename")).toBe("report.csv");

    const navigated = shrunk({
      type: "Navigation",
      frame: {
        id: "F2",
        parentId: "F1",
        loaderId: "L1",
        url: `https://a.test/?q=${big}`,
        securityOrigin: "https://a.test",
        mimeType: "text/html",
      },
    });
    expect(at(navigated, "frame", "parentId")).toBe("F1");
    expect(String(at(navigated, "frame", "url"))).toMatch(/^https:\/\/a\.test\/\?q=x/);

    const paused = shrunk({
      requestId: "interception-1",
      frameId: "F1",
      resourceType: "XHR",
      request: {
        url: "https://a.test/upload",
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        postData: big,
      },
    });
    expect(at(paused, "requestId")).toBe("interception-1");
    expect(at(paused, "resourceType")).toBe("XHR");
    expect(at(paused, "request", "url")).toBe("https://a.test/upload");
  });

  it("stays within the byte bound for structural bulk and pathological shapes", () => {
    const headers: Record<string, Json> = {};
    for (let index = 0; index < 200; index += 1) headers[`x-h${index}`] = "v".repeat(400);
    const fetch = shrunk({
      requestId: "r9",
      resourceType: "Fetch",
      request: { url: "https://a.test/x", method: "GET", headers },
    });
    expect(at(fetch, "requestId")).toBe("r9");
    expect(at(fetch, "request", "url")).toBe("https://a.test/x");

    const cookies = Array.from({ length: 500 }, (_, index) => ({
      cookie: { name: `c${index}`, value: "v".repeat(64) },
    }));
    expect(at(shrunk({ requestId: "r10", associatedCookies: cookies }), "requestId")).toBe("r10");

    const wide: Record<string, Json> = {};
    for (let index = 0; index < 100; index += 1) wide[`k${index}`] = "y".repeat(5 * 1024);
    shrunk(wide);
    shrunk({ id: 1, args: Array.from({ length: 20_000 }, (_, index) => index) });
  });

  it("answers {} when not even the harshest step fits", () => {
    const keys: Record<string, Json> = {};
    for (let index = 0; index < 5_000; index += 1) keys[`key-${index}`] = index;
    expect(shrinkEvent(keys)).toEqual({});
  });

  it("never splits a character when it truncates", () => {
    const params = shrunk({ requestId: "r", data: "é😀".repeat(10_000) });
    const data = String(at(params, "data"));
    expect(data).not.toContain("�");
    expect(utf8ByteLength(data)).toBeLessThanOrEqual(4096);
    expect(truncateUtf8("a😀", 3)).toBe("a");
    expect(truncateUtf8("aé", 2)).toBe("a");
    expect(truncateUtf8("abc", 10)).toBe("abc");
  });
});
