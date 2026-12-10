const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export const parseIpv4 = (text: string): readonly [number, number, number, number] | undefined => {
  const match = IPV4.exec(text);
  if (match === null) return undefined;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])] as const;
  return octets.every((octet) => octet <= 255) ? octets : undefined;
};

/** The eight 16-bit groups of an IPv6 address, or `undefined` when `text` is not one. */
export const parseIpv6 = (raw: string): ReadonlyArray<number> | undefined => {
  const text = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  const zone = text.indexOf("%");
  const address = zone < 0 ? text : text.slice(0, zone);
  if (!address.includes(":")) return undefined;
  const halves = address.split("::");
  if (halves.length > 2) return undefined;
  const parseHalf = (half: string): Array<number> | undefined => {
    if (half === "") return [];
    const groups: Array<number> = [];
    const parts = half.split(":");
    for (const [index, part] of parts.entries()) {
      if (index === parts.length - 1 && part.includes(".")) {
        const v4 = parseIpv4(part);
        if (v4 === undefined) return undefined;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9A-Fa-f]{1,4}$/.test(part)) return undefined;
        groups.push(Number.parseInt(part, 16));
      }
    }
    return groups;
  };
  const head = parseHalf(halves[0] ?? "");
  const tail = halves.length === 2 ? parseHalf(halves[1] ?? "") : [];
  if (head === undefined || tail === undefined) return undefined;
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return undefined;
  return [...head, ...Array.from({ length: missing }, () => 0), ...tail];
};

/** RFC 5952 text for eight groups, as Rust's `Ipv6Addr` displays it. */
export const formatIpv6 = (groups: ReadonlyArray<number>): string => {
  if (
    groups.slice(0, 5).every((group) => group === 0) &&
    groups[5] === 0xffff &&
    groups.length === 8
  ) {
    const hi = groups[6] ?? 0;
    const lo = groups[7] ?? 0;
    return `::ffff:${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  let bestStart = -1;
  let bestLength = 0;
  for (let index = 0; index < groups.length;) {
    if (groups[index] !== 0) {
      index++;
      continue;
    }
    let end = index;
    while (end < groups.length && groups[end] === 0) end++;
    if (end - index > bestLength) {
      bestStart = index;
      bestLength = end - index;
    }
    index = end;
  }
  const hex = groups.map((group) => group.toString(16));
  if (bestLength < 2) return hex.join(":");
  return `${hex.slice(0, bestStart).join(":")}::${hex.slice(bestStart + bestLength).join(":")}`;
};

/** IPv4-mapped IPv6 (`::ffff:a.b.c.d`) becomes its IPv4 address; anything else is normalized. */
export const unmapIp = (raw: string): string => {
  if (parseIpv4(raw) !== undefined) return raw;
  const groups = parseIpv6(raw);
  if (groups === undefined) return raw;
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    const hi = groups[6] ?? 0;
    const lo = groups[7] ?? 0;
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  return formatIpv6(groups);
};

export const isLoopbackIp = (raw: string): boolean => {
  const v4 = parseIpv4(raw);
  if (v4 !== undefined) return v4[0] === 127;
  const groups = parseIpv6(raw);
  return (
    groups !== undefined && groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1
  );
};

/** 100.64.0.0/10 or fd7a:115c:a1e0::/48. */
export const isTailnetIp = (raw: string): boolean => {
  const v4 = parseIpv4(raw);
  if (v4 !== undefined) return v4[0] === 100 && v4[1] >= 64 && v4[1] < 128;
  const groups = parseIpv6(raw);
  return (
    groups !== undefined && groups[0] === 0xfd7a && groups[1] === 0x115c && groups[2] === 0xa1e0
  );
};

export const isTailnetOrLocal = (raw: string): boolean => {
  const ip = unmapIp(raw);
  return isLoopbackIp(ip) || isTailnetIp(ip);
};
