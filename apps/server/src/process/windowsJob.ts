import * as NodeModule from "node:module";

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

const KERNEL32 = "oni-kernel32";
// AssignProcessToJobObject needs both rights; GetProcessTimes needs the third.
const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const TH32CS_SNAPPROCESS = 0x2;
// PROCESSENTRY32W on 64-bit Windows: th32ProcessID at 8, th32ParentProcessID at 32.
const PROCESS_ENTRY_SIZE = 568;

let ffi: typeof import("ffi-rs") | undefined;

const loadFfi = () => {
  if (ffi === undefined) {
    const loaded = requireForFfi("ffi-rs") as typeof import("ffi-rs");
    loaded.open({ library: KERNEL32, path: "kernel32.dll" });
    ffi = loaded;
  }
  return ffi;
};

export type WindowsJobFfi = Pick<typeof import("ffi-rs"), "DataType" | "load">;

export interface WindowsKillJob {
  readonly stop: () => void;
  /** Processes in the job now, or none once it has been stopped. */
  readonly pids: () => ReadonlyArray<number>;
}

export function makeWindowsKillJob(getFfi: () => WindowsJobFfi) {
  const call = (
    funcName: string,
    params: ReadonlyArray<bigint | number>,
    returnsHandle: boolean,
  ) => {
    const { DataType, load } = getFfi();
    return load({
      library: KERNEL32,
      funcName,
      retType: returnsHandle ? DataType.BigInt : DataType.I32,
      paramsType: params.map((value) =>
        typeof value === "bigint" ? DataType.BigInt : DataType.U32,
      ),
      paramsValue: [...params],
    }) as bigint | number;
  };

  /** Calls `funcName(handle, ...outs)` with each buffer passed in-place via `DataType.U8Array`. */
  const callWithBuffers = (funcName: string, handle: bigint, buffers: ReadonlyArray<Buffer>) => {
    const { DataType, load } = getFfi();
    return (
      load({
        library: KERNEL32,
        funcName,
        retType: DataType.I32,
        paramsType: [DataType.BigInt, ...buffers.map(() => DataType.U8Array)],
        paramsValue: [handle, ...buffers],
      }) !== 0
    );
  };

  const openProcess = (pid: number) =>
    call(
      "OpenProcess",
      [PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid],
      true,
    ) as bigint;

  /** Creation time as a FILETIME count; GetProcessTimes also writes exit, kernel and user times. */
  const creationTime = (process: bigint) => {
    const created = Buffer.alloc(8);
    const exited = Buffer.alloc(8);
    const kernel = Buffer.alloc(8);
    const user = Buffer.alloc(8);
    return callWithBuffers("GetProcessTimes", process, [created, exited, kernel, user])
      ? created.readBigUInt64LE(0)
      : undefined;
  };

  const parentByPid = () => {
    const parents = new Map<number, number>();
    const snapshot = call("CreateToolhelp32Snapshot", [TH32CS_SNAPPROCESS, 0], true) as bigint;
    if (snapshot === 0n || snapshot === -1n || snapshot === 0xffffffffffffffffn) return parents;
    try {
      const entry = Buffer.alloc(PROCESS_ENTRY_SIZE);
      let next = "Process32FirstW";
      for (;;) {
        entry.fill(0);
        entry.writeUInt32LE(PROCESS_ENTRY_SIZE, 0);
        if (!callWithBuffers(next, snapshot, [entry])) return parents;
        parents.set(entry.readUInt32LE(8), entry.readUInt32LE(32));
        next = "Process32NextW";
      }
    } finally {
      call("CloseHandle", [snapshot], false);
    }
  };

  const assign = (job: bigint, process: bigint) =>
    call("AssignProcessToJobObject", [job, process], false) !== 0;

  // JobObjectBasicProcessIdList has two DWORD counts followed by pointer-sized process IDs.
  const jobPids = (job: bigint) => {
    const { DataType, load } = getFfi();
    let capacity = 64;
    while (capacity <= 65536) {
      const buffer = Buffer.alloc(8 + capacity * 8);
      const ok = load({
        library: KERNEL32,
        funcName: "QueryInformationJobObject",
        retType: DataType.I32,
        paramsType: [
          DataType.BigInt,
          DataType.U32,
          DataType.U8Array,
          DataType.U32,
          DataType.BigInt,
        ],
        paramsValue: [job, 3, buffer, buffer.length, 0n],
      });
      const assigned = buffer.readUInt32LE(0);
      const count = buffer.readUInt32LE(4);
      if (assigned > capacity) {
        capacity = assigned;
        continue;
      }
      if (ok === 0 || count > capacity) break;
      return Array.from({ length: count }, (_, i) => Number(buffer.readBigUInt64LE(8 + i * 8)));
    }
    return [];
  };

  /**
   * A launcher such as cmd.exe for a `.cmd` shim can start the real agent before it joins the job,
   * so its descendants that already run join too. Only processes created after the root count: a
   * process whose parent died keeps that parent's pid, which Windows reuses.
   */
  const assignDescendants = (job: bigint, rootPid: number, rootCreated: bigint) => {
    const parents = parentByPid();
    const held = new Set([rootPid]);
    const seen = new Set([rootPid]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const [pid, parent] of parents) {
        if (seen.has(pid) || !held.has(parent)) continue;
        seen.add(pid);
        const child = openProcess(pid);
        if (child === 0n) continue;
        try {
          const created = creationTime(child);
          if (created !== undefined && created >= rootCreated && assign(job, child)) {
            held.add(pid);
            grew = true;
          }
        } finally {
          call("CloseHandle", [child], false);
        }
      }
    }
  };

  return function windowsKillJob(pid: number): WindowsKillJob | undefined {
    try {
      const job = call("CreateJobObjectW", [0n, 0n], true) as bigint;
      if (job === 0n) return undefined;
      let ownedByCaller = false;
      try {
        const target = openProcess(pid);
        if (target === 0n) return undefined;
        let assigned = false;
        let created: bigint | undefined;
        try {
          assigned = assign(job, target);
          if (assigned) {
            try {
              created = creationTime(target);
            } catch {}
          }
        } finally {
          call("CloseHandle", [target], false);
        }
        if (!assigned) return undefined;
        if (created !== undefined) {
          try {
            assignDescendants(job, pid, created);
          } catch {}
        }
        let ended = false;
        ownedByCaller = true;
        const stop = () => {
          if (ended) return;
          ended = true;
          try {
            call("TerminateJobObject", [job, 1], false);
          } catch {
            // Always close the job handle even when TerminateJobObject throws.
          } finally {
            try {
              call("CloseHandle", [job], false);
            } catch {}
          }
        };
        return { stop, pids: () => (ended ? [] : jobPids(job)) };
      } finally {
        if (!ownedByCaller) {
          try {
            call("CloseHandle", [job], false);
          } catch {}
        }
      }
    } catch {
      return undefined;
    }
  };
}

/**
 * Puts a running process and what it has started so far in a new job object. What they start
 * later joins the job and stays in it after its launching shell exits, so ending the job also
 * ends background work no tree kill reaches. Undefined when the process could not be put in a job.
 */
export const windowsKillJob = makeWindowsKillJob(loadFfi);
