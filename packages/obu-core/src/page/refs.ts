import type { BoundingBox } from "../input/mousePath.ts";

export interface SelectOptionItem {
  readonly label: string;
  readonly value: string;
  readonly selected: boolean;
  readonly disabled: boolean;
}

export interface SelectOptions {
  readonly options: ReadonlyArray<SelectOptionItem>;
  readonly total: number;
  readonly multiple: boolean;
}

export interface RawElement {
  readonly sig: string;
  readonly role: string;
  readonly name: string;
  readonly value?: string;
  readonly placeholder?: string;
  readonly state?: string;
  readonly href?: string;
  readonly ctx?: string;
  readonly landmark?: string;
  readonly inputType?: string;
  readonly backendNodeId?: number;
  readonly frameId?: string;
  readonly box?: BoundingBox;
  readonly select?: SelectOptions;
}

export interface PageCapture {
  readonly url: string;
  readonly title: string;
  readonly text: string;
  readonly elements: ReadonlyArray<RawElement>;
  readonly readyState: string;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly scrollX: number;
  readonly scrollY: number;
  readonly scrollHeight: number;
  readonly unanswered?: boolean;
}

export interface RefEntry {
  readonly id: string;
  readonly sig: string;
  readonly role: string;
  readonly name: string;
  readonly generation: number;
  readonly backendNodeId?: number;
  readonly frameId?: string;
  readonly box?: BoundingBox;
  readonly value?: string;
  readonly state?: string;
  readonly href?: string;
  readonly ctx?: string;
  readonly landmark?: string;
  readonly inputType?: string;
  readonly placeholder?: string;
  readonly select?: SelectOptions;
}

export interface StateProbe {
  readonly value: string;
  readonly state: string;
}

export interface PrevState {
  readonly byId: ReadonlyMap<string, StateProbe>;
}

export interface StateChange {
  readonly id: string;
  readonly role: string;
  readonly name: string;
  readonly field: "value" | "state";
  readonly before: string;
  readonly after: string;
}

export interface RefSnapshot {
  readonly url: string;
  readonly generation: number;
  readonly nextRef: number;
  readonly map: Readonly<Record<string, string>>;
}

export interface StabilizeResult {
  readonly entries: ReadonlyArray<RefEntry>;
  readonly generation: number;
  readonly nextRef: number;
  readonly added: ReadonlyArray<RefEntry>;
  readonly removed: ReadonlyArray<string>;
  readonly stateChanges: ReadonlyArray<StateChange>;
}

export const unansweredCapture = (url = "", title = ""): PageCapture => ({
  url,
  title,
  text: "",
  elements: [],
  readyState: "unknown",
  viewportWidth: 0,
  viewportHeight: 0,
  scrollX: 0,
  scrollY: 0,
  scrollHeight: 0,
  unanswered: true,
});

export const isUnansweredCapture = (capture: PageCapture): boolean => capture.unanswered === true;

export const capturePhase = (
  capture: PageCapture,
): "unanswered" | "loading" | "interactive" | "complete" => {
  if (isUnansweredCapture(capture)) return "unanswered";
  if (capture.readyState === "complete") return "complete";
  if (capture.readyState === "interactive") return "interactive";
  return "loading";
};

export const formatSelectTokens = (select: SelectOptions, maxShown = 6): string => {
  const parts: Array<string> = [];
  const limit = Math.min(select.options.length, maxShown);
  for (let i = 0; i < limit; i += 1) {
    const opt = select.options[i]!;
    const label = opt.label.length > 0 ? opt.label : opt.value;
    const mark = opt.selected ? "*" : "";
    const dis = opt.disabled ? " (disabled)" : "";
    parts.push(`${mark}${label}${dis}`);
  }
  const rest = select.total - limit;
  if (rest > 0) parts.push(`+${rest} more`);
  return parts.join(" | ");
};

export const refNumber = (id: string): number | undefined => {
  if (!id.startsWith("e")) return undefined;
  const parsed = Number(id.slice(1));
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
};

export const snapshotFloor = (snapshot: RefSnapshot): number => {
  let max = Math.max(0, snapshot.nextRef - 1);
  for (const id of Object.values(snapshot.map)) {
    const num = refNumber(id);
    if (num !== undefined && num > max) max = num;
  }
  return max + 1;
};

const stripHash = (raw: string): string => {
  const idx = raw.indexOf("#");
  return idx >= 0 ? raw.slice(0, idx) : raw;
};

export const samePageUrl = (a: string, b: string): boolean => {
  if (a === b) return true;
  if (a.length === 0 || b.length === 0) return false;
  return stripHash(a) === stripHash(b);
};

export const truncateText = (text: string, maxChars: number): string => {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 3)}...`;
};

export const shortUrl = (raw: string, maxChars = 96): string => {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return truncateText(trimmed, maxChars);
};

export const stabilize = (
  elements: ReadonlyArray<RawElement>,
  previousBySig: ReadonlyMap<string, string>,
  previousEntries: ReadonlyMap<string, RefEntry>,
  prevState: PrevState,
  startNextRef: number,
  generation: number,
): StabilizeResult => {
  const nextGen = generation + 1;
  let nextRef = Math.max(1, startNextRef);

  const usedIds = new Set<string>();
  const assigned: Array<RefEntry> = [];
  const added: Array<RefEntry> = [];
  const stateChanges: Array<StateChange> = [];

  // Build unambiguous role+name fallback table from previous entries.
  const roleNameBuckets = new Map<string, Array<RefEntry>>();
  for (const entry of previousEntries.values()) {
    const key = `${entry.role}\u0000${entry.name}`;
    const bucket = roleNameBuckets.get(key);
    if (bucket === undefined) roleNameBuckets.set(key, [entry]);
    else bucket.push(entry);
  }

  for (const raw of elements) {
    let id = previousBySig.get(raw.sig);
    if (id !== undefined && usedIds.has(id)) {
      id = undefined;
    }
    if (id === undefined && raw.name.length > 0) {
      const bucket = roleNameBuckets.get(`${raw.role}\u0000${raw.name}`);
      if (bucket !== undefined && bucket.length === 1) {
        const candidate = bucket[0]!.id;
        if (!usedIds.has(candidate)) id = candidate;
      }
    }
    let isNew = false;
    if (id === undefined) {
      while (usedIds.has(`e${nextRef}`)) {
        nextRef += 1;
      }
      id = `e${nextRef}`;
      nextRef += 1;
      isNew = true;
    }
    usedIds.add(id);
    const num = refNumber(id);
    if (num !== undefined && num >= nextRef) {
      nextRef = num + 1;
    }

    const entry: RefEntry = {
      id,
      sig: raw.sig,
      role: raw.role,
      name: raw.name,
      generation: nextGen,
      ...(raw.backendNodeId === undefined ? {} : { backendNodeId: raw.backendNodeId }),
      ...(raw.frameId === undefined ? {} : { frameId: raw.frameId }),
      ...(raw.box === undefined ? {} : { box: raw.box }),
      ...(raw.value === undefined ? {} : { value: raw.value }),
      ...(raw.state === undefined ? {} : { state: raw.state }),
      ...(raw.href === undefined ? {} : { href: raw.href }),
      ...(raw.ctx === undefined ? {} : { ctx: raw.ctx }),
      ...(raw.landmark === undefined ? {} : { landmark: raw.landmark }),
      ...(raw.inputType === undefined ? {} : { inputType: raw.inputType }),
      ...(raw.placeholder === undefined ? {} : { placeholder: raw.placeholder }),
      ...(raw.select === undefined ? {} : { select: raw.select }),
    };

    assigned.push(entry);
    if (isNew || !previousEntries.has(id)) {
      added.push(entry);
    } else {
      const prev = prevState.byId.get(id);
      if (prev !== undefined) {
        const curVal = raw.value ?? "";
        const curState = raw.state ?? "";
        if (curVal !== prev.value) {
          stateChanges.push({
            id,
            role: raw.role,
            name: raw.name,
            field: "value",
            before: prev.value,
            after: curVal,
          });
        }
        if (curState !== prev.state) {
          stateChanges.push({
            id,
            role: raw.role,
            name: raw.name,
            field: "state",
            before: prev.state,
            after: curState,
          });
        }
      }
    }
  }

  const removed: Array<string> = [];
  for (const prevId of previousEntries.keys()) {
    if (!usedIds.has(prevId)) removed.push(prevId);
  }

  return {
    entries: assigned,
    generation: nextGen,
    nextRef,
    added,
    removed,
    stateChanges,
  };
};

export interface RefTable {
  url: string;
  generation: number;
  nextRef: number;
  readonly entries: Map<string, RefEntry>;
  readonly bySig: Map<string, string>;
  readonly prevState: Map<string, StateProbe>;
  readonly lookup: (id: string) => RefEntry | undefined;
  readonly isStale: (entry: RefEntry) => boolean;
  readonly ingest: (url: string, elements: ReadonlyArray<RawElement>) => StabilizeResult;
  readonly toSnapshot: () => RefSnapshot;
  readonly restoreSnapshot: (snapshot: RefSnapshot) => void;
  readonly clear: (url?: string) => void;
}

export const makeRefTable = (): RefTable => {
  const entries = new Map<string, RefEntry>();
  const bySig = new Map<string, string>();
  const prevState = new Map<string, StateProbe>();

  const table: RefTable = {
    url: "",
    generation: 0,
    nextRef: 1,
    entries,
    bySig,
    prevState,
    lookup: (id) => entries.get(id),
    isStale: (entry) => entry.generation !== table.generation,
    ingest: (url, elements) => {
      const sameDoc = samePageUrl(table.url, url);
      if (!sameDoc && table.url.length > 0 && url.length > 0) {
        entries.clear();
        bySig.clear();
        prevState.clear();
      }
      const result = stabilize(
        elements,
        bySig,
        entries,
        { byId: prevState },
        table.nextRef,
        table.generation,
      );
      table.url = url;
      table.generation = result.generation;
      table.nextRef = result.nextRef;
      entries.clear();
      bySig.clear();
      prevState.clear();
      for (const entry of result.entries) {
        entries.set(entry.id, entry);
        bySig.set(entry.sig, entry.id);
        prevState.set(entry.id, { value: entry.value ?? "", state: entry.state ?? "" });
      }
      return result;
    },
    toSnapshot: () => {
      const map: Record<string, string> = {};
      for (const [sig, id] of bySig) {
        map[sig] = id;
      }
      return {
        url: table.url,
        generation: table.generation,
        nextRef: table.nextRef,
        map,
      };
    },
    restoreSnapshot: (snapshot) => {
      table.url = snapshot.url;
      table.generation = snapshot.generation;
      table.nextRef = Math.max(table.nextRef, snapshotFloor(snapshot));
      bySig.clear();
      for (const [sig, id] of Object.entries(snapshot.map)) {
        bySig.set(sig, id);
      }
    },
    clear: (url = "") => {
      table.url = url;
      entries.clear();
      bySig.clear();
      prevState.clear();
    },
  };
  return table;
};
