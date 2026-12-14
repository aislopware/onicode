import { describe, expect, it } from "vite-plus/test";
import { shareContentWith, type FallbackSharePayload } from "./shareContentLogic";

describe("shareContentWith", () => {
  it("uses nativeShareContent on iOS when available", async () => {
    const nativeCalls: Array<[string | null, string | null, string | null]> = [];
    const fallbackCalls: Array<FallbackSharePayload> = [];
    await shareContentWith(
      { url: "https://github.com/aislopware/onicode/pull/1156", title: "PR" },
      {
        isIOS: true,
        nativeShareContent: async (message, url, title) => {
          nativeCalls.push([message, url, title]);
        },
        fallbackShare: async (payload) => {
          fallbackCalls.push(payload);
        },
      },
    );
    expect(nativeCalls).toEqual([[null, "https://github.com/aislopware/onicode/pull/1156", "PR"]]);
    expect(fallbackCalls).toEqual([]);
  });

  it("falls back to Share.share on older iOS binaries without nativeShareContent", async () => {
    const fallbackCalls: Array<FallbackSharePayload> = [];
    await shareContentWith(
      { url: "https://github.com/aislopware/onicode/issues/1", title: "Issue" },
      {
        isIOS: true,
        fallbackShare: async (payload) => {
          fallbackCalls.push(payload);
        },
      },
    );
    expect(fallbackCalls).toEqual([
      { url: "https://github.com/aislopware/onicode/issues/1", title: "Issue" },
    ]);
  });

  it("maps url to message on Android for Share.share", async () => {
    const nativeCalls: Array<unknown> = [];
    const fallbackCalls: Array<FallbackSharePayload> = [];
    await shareContentWith(
      { url: "https://github.com/aislopware/onicode/pull/1156", title: "PR" },
      {
        isIOS: false,
        nativeShareContent: async (...args) => {
          nativeCalls.push(args);
        },
        fallbackShare: async (payload) => {
          fallbackCalls.push(payload);
        },
      },
    );
    expect(nativeCalls).toEqual([]);
    expect(fallbackCalls).toEqual([
      { message: "https://github.com/aislopware/onicode/pull/1156", title: "PR" },
    ]);
  });

  it("forwards plain messages directly on Android", async () => {
    const fallbackCalls: Array<FallbackSharePayload> = [];
    await shareContentWith(
      { message: "Hello from thread" },
      {
        isIOS: false,
        fallbackShare: async (payload) => {
          fallbackCalls.push(payload);
        },
      },
    );
    expect(fallbackCalls).toEqual([{ message: "Hello from thread" }]);
  });
});
