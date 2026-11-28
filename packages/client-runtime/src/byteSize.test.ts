import { describe, expect, it } from "vite-plus/test";

import { formatBytes, formatCapacity } from "./byteSize.ts";

const GiB = 1024 ** 3;

describe("formatBytes", () => {
  it.each([
    [0, "0 B"],
    [1_023, "1023 B"],
    [1_024, "1.00 KB"],
    [1_536, "1.50 KB"],
    [10_235, "10.0 KB"],
    [102_350, "100 KB"],
    [1_047_552, "1023 KB"],
    [1_048_576, "1.00 MB"],
    [5 * 1_024 ** 4, "5.00 TB"],
    [2_048 * 1_024 ** 5, "2048 PB"],
  ])("formats %d bytes as %s", (value, label) => {
    expect(formatBytes(value, "en")).toBe(label);
  });

  it.each([
    [1_023.6, "1.00 KB"],
    [1_048_100, "1.00 MB"],
    [1_073_217_536, "1.00 GB"],
  ])("moves %d bytes to the next unit when rounding reaches 1024", (value, label) => {
    expect(formatBytes(value, "en")).toBe(label);
  });

  it.each([
    ["fr", 1_536, "1,50 KB"],
    ["de", 10_235, "10,0 KB"],
  ])("writes decimals the %s way", (locale, value, label) => {
    expect(formatBytes(value, locale)).toBe(label);
  });
});

describe("formatCapacity", () => {
  it.each([
    [0, "0 B"],
    [512 * 1024 ** 2, "512 MB"],
    [7.5 * GiB, "7.5 GB"],
    [16.84 * GiB, "16.8 GB"],
    [48 * GiB, "48 GB"],
    [926.4 * GiB, "926 GB"],
    // Rounds to the next unit instead of reading "1024 GB".
    [1023.9 * GiB, "1 TB"],
    [1.82 * 1024 * GiB, "1.82 TB"],
  ])("formats %d bytes as %s", (bytes, text) => {
    expect(formatCapacity(bytes, "en")).toBe(text);
  });

  it.each([
    ["de", 16.84 * GiB, "16,8 GB"],
    ["fr", 1.82 * 1024 * GiB, "1,82 TB"],
  ])("writes decimals the %s way", (locale, bytes, text) => {
    expect(formatCapacity(bytes, locale)).toBe(text);
  });
});
