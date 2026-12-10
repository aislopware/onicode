import { describe, expect, it } from "vite-plus/test";

import {
  isLinkLocalAddress,
  isLinkLocalIpv6Address,
  isMachineLocalInterface,
  isPublicFaviconHost,
} from "./hostClassification.ts";

describe("isPublicFaviconHost", () => {
  it("treats public hosts as public", () => {
    for (const host of [
      "github.com",
      "www.google.com",
      "example.com",
      "sub.domain.example.co.uk",
      "8.8.8.8",
      "1.1.1.1",
      "100.200.1.1",
      "172.32.0.1",
      "192.167.1.1",
      "11.0.0.1",
    ]) {
      expect(isPublicFaviconHost(host), host).toBe(true);
    }
  });

  it("detects private IPv4 ranges", () => {
    for (const host of [
      "0.0.0.0",
      "10.0.0.1",
      "10.255.255.255",
      "127.0.0.1",
      "192.168.1.10",
      "172.16.0.1",
      "172.31.255.255",
      "169.254.1.1",
    ]) {
      expect(isPublicFaviconHost(host), host).toBe(false);
    }
  });

  it("detects the Tailscale 100.64.0.0/10 range", () => {
    for (const host of ["100.64.0.1", "100.100.100.100", "100.126.17.15", "100.127.255.255"]) {
      expect(isPublicFaviconHost(host), host).toBe(false);
    }
    expect(isPublicFaviconHost("100.63.255.255")).toBe(true);
    expect(isPublicFaviconHost("100.128.0.1")).toBe(true);
  });

  it("detects private host names and suffixes", () => {
    for (const host of [
      "localhost",
      "air",
      "printer.local",
      "localhost.localdomain",
      "api.internal",
      "router.home.arpa",
      "home.arpa",
      "box.tailnet.ts.net",
      "AIR.TAILE8BEA7.TS.NET",
    ]) {
      expect(isPublicFaviconHost(host), host).toBe(false);
    }
  });
});

describe("isMachineLocalInterface", () => {
  it("classifies Docker bridges and their Linux labeled IPv4 aliases as machine-local", () => {
    for (const name of [
      "docker0",
      "docker0:0",
      "br-3f2a1b4c5d6e",
      "br-3f2a1b4c5d6e:0",
      "br-abcdef012345:alias",
    ]) {
      expect(isMachineLocalInterface(name, undefined, "linux"), name).toBe(true);
    }
  });

  it("keeps non-Docker host bridges and malformed labels reachable", () => {
    for (const name of [
      "br0",
      "br-lan",
      "br-lan:0",
      "br-3f2a1b4c5d6",
      "br-3f2a1b4c5d6e1",
      "br-3F2A1B4C5D6E",
      "br-3f2a1b4c5d6e:",
      "br-3f2a1b4c5d6e:a:b",
      "vmbr0",
      "eth0",
    ]) {
      expect(isMachineLocalInterface(name, undefined, "linux"), name).toBe(false);
    }
  });
});

describe("isLinkLocalIpv6Address", () => {
  it("detects fe80::/10 link-local IPv6 addresses with or without zone or brackets", () => {
    for (const host of [
      "fe80::1",
      "FE80::1%en0",
      "[fe80::1%en0]",
      "febf::2",
      "[fe80::1]",
      "fe9a:1::2",
    ]) {
      expect(isLinkLocalIpv6Address(host), host).toBe(true);
      expect(isLinkLocalAddress(host), host).toBe(true);
    }
  });

  it("excludes non-link-local, malformed, and IPv4 addresses", () => {
    for (const host of [
      "",
      "fe7f::1",
      "fe8::1",
      "fec0::1",
      "fe80::1::2",
      "fe80::1%",
      "fe80::1%en0%extra",
      "2001:db8::5",
      "fd7a:115c:a1e0::1",
      "192.168.1.1",
      "169.254.1.2",
    ]) {
      expect(isLinkLocalIpv6Address(host), host).toBe(false);
    }
    expect(isLinkLocalAddress("169.254.1.2")).toBe(true);
    expect(isLinkLocalAddress("192.168.1.1")).toBe(false);
  });
});
