import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentId } from "@onicode/contracts";
import { adjacentGroupMembers } from "@onicode/client-runtime/state/thread-groups";
import { sortActiveThreadsByOrderKey } from "@onicode/client-runtime/state/thread-sort";

import {
  computeThreadMoveAvailability,
  createThreadMovePlanner,
  type OrderRow,
} from "./threadOrder";

function makeRow(id: string, environmentId: string, key: string | null, pinned: boolean): OrderRow {
  return {
    id: id as OrderRow["id"],
    environmentId: environmentId as OrderRow["environmentId"],
    pinOrderKey: pinned ? key : null,
    activeOrderKey: pinned ? null : key,
    createdAt: "2026-01-01T00:00:00.000Z",
    unsettledAt: "2026-01-01T00:00:00.000Z",
    pinnedAt: pinned ? "2026-01-01T00:00:00.000Z" : null,
  };
}

function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const KEY_POOL = [
  "a",
  "b",
  "ba",
  "bb",
  "c",
  "d",
  "ca",
  "cb",
  "da",
  "db",
  "e",
  "f",
  "g",
  "h",
  "i",
  "j",
  "k",
  "l",
  "m",
  "n",
  "o",
  "p",
  "q",
  "r",
  "s",
  "t",
  "u",
  "v",
  "w",
  "x",
  "y",
  "z",
  null,
];

function referenceAvailability(
  ordered: readonly OrderRow[],
  allThreads: readonly OrderRow[],
  writable: ReadonlySet<EnvironmentId>,
  section: "pinned" | "active" = "pinned",
) {
  const planner = createThreadMovePlanner({
    ordered,
    allThreads,
    section,
    reorderableEnvironmentIds: writable,
  });
  const answers = new Map<string, { canMoveUp: boolean; canMoveDown: boolean }>();
  for (const row of ordered) {
    const movedId = `${row.environmentId}:${row.id}`;
    answers.set(movedId, {
      canMoveUp: planner(movedId, "up") !== null,
      canMoveDown: planner(movedId, "down") !== null,
    });
  }
  return answers;
}

function randomCase(rng: () => number) {
  const rowCount = 1 + Math.floor(rng() * 9);
  const rows: OrderRow[] = [];
  for (let index = 0; index < rowCount; index += 1) {
    const environment = rng() < 0.75 ? "env-w" : "env-x";
    const key = KEY_POOL[Math.floor(rng() * KEY_POOL.length)] ?? null;
    const id = rng() < 0.4 ? `t:${index}` : `t${index}`;
    rows.push(makeRow(id, environment, key, true));
  }
  const hidden: OrderRow[] = [];
  const hiddenCount = Math.floor(rng() * 4);
  for (let index = 0; index < hiddenCount; index += 1) {
    const key = KEY_POOL[Math.floor(rng() * KEY_POOL.length)] ?? null;
    const id = rng() < 0.4 ? `h:${index}` : `h${index}`;
    hidden.push(makeRow(id, rng() < 0.75 ? "env-w" : "env-x", key, true));
  }
  return { ordered: rows, allThreads: [...rows, ...hidden] };
}

const WRITABLE = new Set<EnvironmentId>(["env-w" as EnvironmentId]);

describe("computeThreadMoveAvailability matches the reference planner", () => {
  it("agrees across randomized sections (keys, holes, non-writable rows, hidden keys)", () => {
    for (let seed = 1; seed <= 4_000; seed += 1) {
      const rng = makeRng(seed);
      const { ordered, allThreads } = randomCase(rng);
      const batch = computeThreadMoveAvailability({
        ordered,
        allThreads,
        section: "pinned",
        reorderableEnvironmentIds: WRITABLE,
      });
      const reference = referenceAvailability(ordered, allThreads, WRITABLE);
      for (const [id, answer] of reference) {
        expect(
          batch.get(id) ?? { canMoveUp: false, canMoveDown: false },
          `seed ${seed} row ${id} ordered=${ordered
            .map((row) => `${row.id}:${row.pinOrderKey ?? "-"}:${row.environmentId}`)
            .join(",")}`,
        ).toEqual(answer);
      }
    }
  });

  it("locks every row while a pending reorder is in flight", () => {
    const rows = [makeRow("t0", "env-w", "a", true), makeRow("t1", "env-w", "c", true)];
    const pending = {
      section: "pinned" as const,
      orderedIds: ["env-w:t1", "env-w:t0"],
      before: new Map(),
      assignments: new Map(),
      confirmed: new Set<string>(),
      commandsComplete: false,
    };
    const batch = computeThreadMoveAvailability({
      ordered: rows,
      section: "pinned",
      reorderableEnvironmentIds: WRITABLE,
      pendingOrder: pending,
    });
    expect(batch.size).toBe(0);
  });

  it("blocks active-section moves across the grouped/ungrouped boundary", () => {
    const groupA = {
      id: "group-a",
      name: "Group A",
      color: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const rows: OrderRow[] = [
      { ...makeRow("g1", "env-w", "a", false), group: groupA },
      { ...makeRow("g2", "env-w", "b", false), group: groupA },
      makeRow("u1", "env-w", "c", false),
      makeRow("u2", "env-w", "d", false),
    ];
    const planner = createThreadMovePlanner({
      ordered: rows,
      section: "active",
      reorderableEnvironmentIds: WRITABLE,
    });
    const availability = computeThreadMoveAvailability({
      ordered: rows,
      section: "active",
      reorderableEnvironmentIds: WRITABLE,
    });
    expect(planner("env-w:g2", "down")).toBeNull();
    expect(planner("env-w:u1", "up")).toBeNull();
    expect(planner("env-w:u1", { targetId: "env-w:g1", placement: "before" })).toBeNull();
    expect(planner("env-w:g1", { targetId: "env-w:u1", placement: "after" })).toBeNull();
    expect(planner("env-w:u1", { targetId: null, placement: "before" })).toBeNull();
    expect(planner("env-w:g1", { targetId: null, placement: "after" })).toBeNull();
    expect(availability.get("env-w:g1")).toEqual({ canMoveUp: false, canMoveDown: true });
    expect(availability.get("env-w:g2")).toEqual({ canMoveUp: true, canMoveDown: false });
    expect(availability.get("env-w:u1")).toEqual({ canMoveUp: false, canMoveDown: true });
    expect(availability.get("env-w:u2")).toEqual({ canMoveUp: true, canMoveDown: false });
  });

  it("bounds ungrouped active moves only by ungrouped neighbors (ignores higher grouped keys and non-writable groups)", () => {
    const groupA = {
      id: "group-a",
      name: "Group A",
      color: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const g1: OrderRow = {
      ...makeRow("g1", "env-x", "z", false),
      group: groupA,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const g2: OrderRow = {
      ...makeRow("g2", "env-w", null, false),
      group: groupA,
      createdAt: "2026-01-01T00:01:00.000Z",
    };
    const u1 = makeRow("u1", "env-w", "c", false);
    const u2 = makeRow("u2", "env-w", "d", false);
    const u3 = makeRow("u3", "env-w", "e", false);
    const incoming = makeRow("incoming", "env-w", null, true);
    const ordered = [g1, g2, u1, u2, u3];
    const allThreads = [...ordered, incoming];

    const planner = createThreadMovePlanner({
      ordered,
      allThreads,
      section: "active",
      reorderableEnvironmentIds: WRITABLE,
    });
    const availability = computeThreadMoveAvailability({
      ordered,
      allThreads,
      section: "active",
      reorderableEnvironmentIds: WRITABLE,
    });

    // Moving u2 up to the top of ungrouped rows must only write u2, with a key before u1 ("c"),
    // even though g2's sort key ("zn") sorts after "c" and g1 belongs to a non-writable env.
    const upPlan = planner("env-w:u2", "up");
    expect(upPlan).toHaveLength(1);
    expect(upPlan![0]!.id).toBe("env-w:u2");
    expect(upPlan![0]!.orderKey < "c").toBe(true);
    expect(availability.get("env-w:u2")).toEqual({ canMoveUp: true, canMoveDown: true });

    const savedUp = ordered.map((row) =>
      `${row.environmentId}:${row.id}` === upPlan![0]!.id
        ? { ...row, activeOrderKey: upPlan![0]!.orderKey }
        : row,
    );
    expect(
      adjacentGroupMembers(sortActiveThreadsByOrderKey(savedUp), true).map((row) => row.id),
    ).toEqual(["g1", "g2", "u2", "u1", "u3"]);

    // Dragging u3 before u1 uses only ungrouped bounds too.
    const dragPlan = planner("env-w:u3", { targetId: "env-w:u1", placement: "before" });
    expect(dragPlan).toHaveLength(1);
    expect(dragPlan![0]!.id).toBe("env-w:u3");
    expect(dragPlan![0]!.orderKey < "c").toBe(true);

    // Cross-section ungrouped drop at the top of ungrouped rows or section header.
    const crossBeforeU1 = planner("env-w:incoming", {
      section: "active",
      targetId: "env-w:u1",
      placement: "before",
    });
    expect(crossBeforeU1).toHaveLength(1);
    expect(crossBeforeU1![0]!.id).toBe("env-w:incoming");
    expect(crossBeforeU1![0]!.orderKey < "c").toBe(true);

    const crossHeader = planner("env-w:incoming", {
      section: "active",
      targetId: null,
      placement: "before",
    });
    expect(crossHeader).toHaveLength(1);
    expect(crossHeader![0]!.id).toBe("env-w:incoming");
    expect(crossHeader![0]!.orderKey < "c").toBe(true);

    // Cross-section ungrouped drops into the grouped band (before/inside groups) are rejected,
    // while the exact boundary slot after the last grouped row is accepted and lands above u1.
    expect(
      planner("env-w:incoming", {
        section: "active",
        targetId: "env-x:g1",
        placement: "before",
      }),
    ).toBeNull();
    expect(
      planner("env-w:incoming", {
        section: "active",
        targetId: "env-x:g1",
        placement: "after",
      }),
    ).toBeNull();
    expect(
      planner("env-w:incoming", {
        section: "active",
        targetId: "env-w:g2",
        placement: "before",
      }),
    ).toBeNull();
    const crossAfterLastGroup = planner("env-w:incoming", {
      section: "active",
      targetId: "env-w:g2",
      placement: "after",
    });
    expect(crossAfterLastGroup).toHaveLength(1);
    expect(crossAfterLastGroup![0]!.id).toBe("env-w:incoming");
    expect(crossAfterLastGroup![0]!.orderKey < "c").toBe(true);
    const savedCrossUngrouped = [
      ...ordered,
      { ...incoming, pinnedAt: null, activeOrderKey: crossAfterLastGroup![0]!.orderKey },
    ];
    expect(
      adjacentGroupMembers(sortActiveThreadsByOrderKey(savedCrossUngrouped), true).map(
        (row) => row.id,
      ),
    ).toEqual(["g1", "g2", "incoming", "u1", "u2", "u3"]);

    // Cross-section ungrouped drop into an Active section that currently has only grouped rows.
    const groupsOnlyPlanner = createThreadMovePlanner({
      ordered: [g1, g2],
      allThreads: [g1, g2, incoming],
      section: "active",
      reorderableEnvironmentIds: WRITABLE,
    });
    expect(
      groupsOnlyPlanner("env-w:incoming", {
        section: "active",
        targetId: "env-x:g1",
        placement: "before",
      }),
    ).toBeNull();
    const groupsOnlyAfterLast = groupsOnlyPlanner("env-w:incoming", {
      section: "active",
      targetId: "env-w:g2",
      placement: "after",
    });
    expect(groupsOnlyAfterLast).toHaveLength(1);
    expect(groupsOnlyAfterLast![0]!.id).toBe("env-w:incoming");
    const groupsOnlyHeader = groupsOnlyPlanner("env-w:incoming", {
      section: "active",
      targetId: null,
      placement: "before",
    });
    expect(groupsOnlyHeader).toHaveLength(1);
    expect(groupsOnlyHeader![0]!.id).toBe("env-w:incoming");

    // Cross-section grouped drops into the ungrouped band are rejected, while the exact boundary
    // slot before the first ungrouped row (and Active header) are accepted and land after g2.
    const groupB = {
      id: "group-b",
      name: "Group B",
      color: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const incomingGrouped: OrderRow = {
      ...makeRow("incoming-g", "env-w", null, true),
      group: groupB,
    };
    const groupedCrossPlanner = createThreadMovePlanner({
      ordered,
      allThreads: [...ordered, incomingGrouped],
      section: "active",
      reorderableEnvironmentIds: WRITABLE,
    });
    expect(
      groupedCrossPlanner("env-w:incoming-g", {
        section: "active",
        targetId: "env-w:u1",
        placement: "after",
      }),
    ).toBeNull();
    expect(
      groupedCrossPlanner("env-w:incoming-g", {
        section: "active",
        targetId: "env-w:u2",
        placement: "before",
      }),
    ).toBeNull();
    expect(
      groupedCrossPlanner("env-w:incoming-g", {
        section: "active",
        targetId: "env-w:u3",
        placement: "after",
      }),
    ).toBeNull();
    const crossBeforeFirstUngrouped = groupedCrossPlanner("env-w:incoming-g", {
      section: "active",
      targetId: "env-w:u1",
      placement: "before",
    });
    expect(crossBeforeFirstUngrouped).toHaveLength(1);
    expect(crossBeforeFirstUngrouped![0]!.id).toBe("env-w:incoming-g");
    expect(crossBeforeFirstUngrouped![0]!.orderKey > "zn").toBe(true);
    const savedCrossGrouped = [
      ...ordered,
      {
        ...incomingGrouped,
        pinnedAt: null,
        activeOrderKey: crossBeforeFirstUngrouped![0]!.orderKey,
      },
    ];
    expect(
      adjacentGroupMembers(sortActiveThreadsByOrderKey(savedCrossGrouped), true).map(
        (row) => row.id,
      ),
    ).toEqual(["g1", "g2", "incoming-g", "u1", "u2", "u3"]);
    const ungroupedOnlyPlanner = createThreadMovePlanner({
      ordered: [u1, u2],
      allThreads: [u1, u2, incomingGrouped],
      section: "active",
      reorderableEnvironmentIds: WRITABLE,
    });
    expect(
      ungroupedOnlyPlanner("env-w:incoming-g", {
        section: "active",
        targetId: "env-w:u1",
        placement: "after",
      }),
    ).toBeNull();
    const ungroupedOnlyBeforeFirst = ungroupedOnlyPlanner("env-w:incoming-g", {
      section: "active",
      targetId: "env-w:u1",
      placement: "before",
    });
    expect(ungroupedOnlyBeforeFirst).toHaveLength(1);
    expect(ungroupedOnlyBeforeFirst![0]!.id).toBe("env-w:incoming-g");

    // Non-partitioned input falls back cleanly to the planner and stays in parity with it.
    const interleaved = [u1, g1, g2, u2];
    expect(
      computeThreadMoveAvailability({
        ordered: interleaved,
        section: "active",
        reorderableEnvironmentIds: WRITABLE,
      }),
    ).toEqual(referenceAvailability(interleaved, interleaved, WRITABLE, "active"));

    // A forced rewrite in the ungrouped band (corrupt trailing-"a" key) rewrites only ungrouped rows
    // and is not blocked by a non-writable grouped row.
    const corruptRows = [
      g1,
      makeRow("u1", "env-w", "a", false),
      makeRow("u2", "env-w", "b", false),
    ];
    const corruptPlanner = createThreadMovePlanner({
      ordered: corruptRows,
      section: "active",
      reorderableEnvironmentIds: WRITABLE,
    });
    const corruptPlan = corruptPlanner("env-w:u2", "up");
    expect(corruptPlan).not.toBeNull();
    expect(corruptPlan!.every((assignment) => assignment.id !== "env-x:g1")).toBe(true);
    expect(
      computeThreadMoveAvailability({
        ordered: corruptRows,
        section: "active",
        reorderableEnvironmentIds: WRITABLE,
      }).get("env-w:u2"),
    ).toEqual({ canMoveUp: true, canMoveDown: false });

    // Cross-band collision avoidance: if a grouped row holds pinOrderKeyBetween(null, "c") ("b"),
    // moving u2 above u1 still avoids colliding with the grouped row's key.
    const collisionRows = [
      { ...makeRow("g1", "env-x", "b", false), group: groupA },
      makeRow("u1", "env-w", "c", false),
      makeRow("u2", "env-w", "d", false),
    ];
    const collisionPlan = createThreadMovePlanner({
      ordered: collisionRows,
      section: "active",
      reorderableEnvironmentIds: WRITABLE,
    })("env-w:u2", "up");
    expect(collisionPlan).toHaveLength(1);
    expect(collisionPlan![0]!.orderKey < "c").toBe(true);
    expect(collisionPlan![0]!.orderKey).not.toBe("b");
  });

  it("bounds grouped active moves only by grouped neighbors (ignores lower ungrouped keys and non-writable ungrouped rows)", () => {
    const groupA = {
      id: "group-a",
      name: "Group A",
      color: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const g1: OrderRow = {
      ...makeRow("g1", "env-w", "m", false),
      group: groupA,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const g2: OrderRow = {
      ...makeRow("g2", "env-w", "n", false),
      group: groupA,
      createdAt: "2026-01-01T00:01:00.000Z",
    };
    const g3: OrderRow = {
      ...makeRow("g3", "env-w", "p", false),
      group: groupA,
      createdAt: "2026-01-01T00:02:00.000Z",
    };
    const u1 = makeRow("u1", "env-x", "0b", false);
    const ordered = [g1, g2, g3, u1];

    const planner = createThreadMovePlanner({
      ordered,
      section: "active",
      reorderableEnvironmentIds: WRITABLE,
    });
    const availability = computeThreadMoveAvailability({
      ordered,
      section: "active",
      reorderableEnvironmentIds: WRITABLE,
    });

    const downPlan = planner("env-w:g2", "down");
    expect(downPlan).toHaveLength(1);
    expect(downPlan![0]!.id).toBe("env-w:g2");
    expect(downPlan![0]!.orderKey > "p").toBe(true);
    expect(availability.get("env-w:g2")).toEqual({ canMoveUp: true, canMoveDown: true });

    const savedDown = ordered.map((row) =>
      `${row.environmentId}:${row.id}` === downPlan![0]!.id
        ? { ...row, activeOrderKey: downPlan![0]!.orderKey }
        : row,
    );
    expect(
      adjacentGroupMembers(sortActiveThreadsByOrderKey(savedDown), true).map((row) => row.id),
    ).toEqual(["g1", "g3", "g2", "u1"]);
  });

  it("agrees across randomized active sections with mixed grouped and ungrouped bands", () => {
    const groups = [
      { id: "group-a", name: "Group A", color: null, createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "group-b", name: "Group B", color: null, createdAt: "2026-01-01T00:00:00.000Z" },
    ];
    for (let seed = 1; seed <= 2_000; seed += 1) {
      const rng = makeRng(seed + 100_000);
      const groupCount = Math.floor(rng() * 5);
      const ungroupedCount = Math.floor(rng() * 5);
      if (groupCount + ungroupedCount === 0) continue;
      const groupedRows: OrderRow[] = [];
      for (let index = 0; index < groupCount; index += 1) {
        const environment = rng() < 0.75 ? "env-w" : "env-x";
        const key = KEY_POOL[Math.floor(rng() * KEY_POOL.length)] ?? null;
        const group = groups[index < Math.ceil(groupCount / 2) ? 0 : 1]!;
        groupedRows.push({
          ...makeRow(`g${index}`, environment, key, false),
          createdAt: `2026-01-01T00:0${index}:00.000Z`,
          group,
        });
      }
      const ungroupedRows: OrderRow[] = [];
      for (let index = 0; index < ungroupedCount; index += 1) {
        const environment = rng() < 0.75 ? "env-w" : "env-x";
        const key = KEY_POOL[Math.floor(rng() * KEY_POOL.length)] ?? null;
        ungroupedRows.push({
          ...makeRow(`u${index}`, environment, key, false),
          createdAt: `2026-01-01T01:0${index}:00.000Z`,
        });
      }
      const ordered = [...groupedRows, ...ungroupedRows];
      const hidden: OrderRow[] = [];
      const hiddenCount = Math.floor(rng() * 4);
      for (let index = 0; index < hiddenCount; index += 1) {
        const key = KEY_POOL[Math.floor(rng() * KEY_POOL.length)] ?? null;
        hidden.push(makeRow(`h${index}`, rng() < 0.75 ? "env-w" : "env-x", key, false));
      }
      const allThreads = [...ordered, ...hidden];
      const batch = computeThreadMoveAvailability({
        ordered,
        allThreads,
        section: "active",
        reorderableEnvironmentIds: WRITABLE,
      });
      const reference = referenceAvailability(ordered, allThreads, WRITABLE, "active");
      for (const [id, answer] of reference) {
        expect(
          batch.get(id) ?? { canMoveUp: false, canMoveDown: false },
          `seed ${seed} row ${id} ordered=${ordered
            .map(
              (row) =>
                `${row.id}:${row.group?.id ?? "-"}:${row.activeOrderKey ?? "-"}:${row.environmentId}`,
            )
            .join(",")}`,
        ).toEqual(answer);
      }
    }
  });
});
