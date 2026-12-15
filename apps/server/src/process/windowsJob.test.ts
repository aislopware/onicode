import { describe, expect, it } from "@effect/vitest";
import { DataType } from "ffi-rs";

import { makeWindowsKillJob, type WindowsJobFfi } from "./windowsJob.ts";

interface FakeProcess {
  readonly pid: number;
  readonly parentPid: number;
  readonly created: bigint;
}

interface FakeKernelOptions {
  readonly processes?: ReadonlyArray<FakeProcess>;
  readonly throwOn?: Partial<
    Record<string, (callIndex: number, paramsValue: ReadonlyArray<unknown>) => boolean>
  >;
  readonly failAssignPids?: ReadonlySet<number>;
}

function makeFakeKernel(options: FakeKernelOptions = {}) {
  const processes = options.processes ?? [{ pid: 100, parentPid: 1, created: 1000n }];
  const byPid = new Map(processes.map((proc) => [proc.pid, proc]));
  const openHandles = new Map<bigint, { readonly kind: string; readonly pid?: number }>();
  const assignedPids: Array<number> = [];
  const terminatedJobs: Array<bigint> = [];
  const callCounts = new Map<string, number>();
  let nextHandle = 10n;
  let snapshotIndex = 0;

  const allocHandle = (kind: string, pid?: number) => {
    const handle = nextHandle;
    nextHandle += 1n;
    openHandles.set(handle, { kind, ...(pid === undefined ? {} : { pid }) });
    return handle;
  };

  const ffi: WindowsJobFfi = {
    DataType,
    load: (params) => {
      const { funcName, paramsType, paramsValue } = params;
      const count = (callCounts.get(funcName) ?? 0) + 1;
      callCounts.set(funcName, count);
      if (options.throwOn?.[funcName]?.(count, paramsValue)) {
        throw new Error(`injected ${funcName} failure #${count}`);
      }
      switch (funcName) {
        case "CreateJobObjectW":
          return allocHandle("job") as never;
        case "OpenProcess": {
          const pid = paramsValue[2] as number;
          return (byPid.has(pid) ? allocHandle("process", pid) : 0n) as never;
        }
        case "AssignProcessToJobObject": {
          const processHandle = paramsValue[1] as bigint;
          const entry = openHandles.get(processHandle);
          if (entry?.pid === undefined || options.failAssignPids?.has(entry.pid)) return 0 as never;
          assignedPids.push(entry.pid);
          return 1 as never;
        }
        case "GetProcessTimes": {
          expect(paramsType).toEqual([
            DataType.BigInt,
            DataType.U8Array,
            DataType.U8Array,
            DataType.U8Array,
            DataType.U8Array,
          ]);
          const processHandle = paramsValue[0] as bigint;
          const createdBuf = paramsValue[1];
          expect(Buffer.isBuffer(createdBuf)).toBe(true);
          const entry = openHandles.get(processHandle);
          const proc = entry?.pid === undefined ? undefined : byPid.get(entry.pid);
          if (proc === undefined) return 0 as never;
          (createdBuf as Buffer).writeBigUInt64LE(proc.created, 0);
          return 1 as never;
        }
        case "CreateToolhelp32Snapshot":
          snapshotIndex = 0;
          return allocHandle("snapshot") as never;
        case "Process32FirstW":
        case "Process32NextW": {
          expect(paramsType).toEqual([DataType.BigInt, DataType.U8Array]);
          const entryBuf = paramsValue[1];
          expect(Buffer.isBuffer(entryBuf)).toBe(true);
          expect((entryBuf as Buffer).readUInt32LE(0)).toBe(568);
          const proc = processes[snapshotIndex++];
          if (proc === undefined) return 0 as never;
          (entryBuf as Buffer).writeUInt32LE(proc.pid, 8);
          (entryBuf as Buffer).writeUInt32LE(proc.parentPid, 32);
          return 1 as never;
        }
        case "TerminateJobObject": {
          const jobHandle = paramsValue[0] as bigint;
          terminatedJobs.push(jobHandle);
          return 1 as never;
        }
        case "CloseHandle": {
          const handle = paramsValue[0] as bigint;
          openHandles.delete(handle);
          return 1 as never;
        }
        default:
          throw new Error(`unexpected Win32 call: ${funcName}`);
      }
    },
  };

  return {
    windowsKillJob: makeWindowsKillJob(() => ffi),
    openHandles,
    assignedPids,
    terminatedJobs,
  };
}

describe("windowsKillJob", () => {
  it("passes Buffers directly via DataType.U8Array without createPointer and assigns only newer descendants", () => {
    const kernel = makeFakeKernel({
      processes: [
        { pid: 100, parentPid: 1, created: 1000n },
        // Grandchild listed before child to verify fixed-point loop.
        { pid: 102, parentPid: 101, created: 1200n },
        { pid: 101, parentPid: 100, created: 1100n },
        // Stale process whose dead parent happened to reuse pid 100 earlier.
        { pid: 103, parentPid: 100, created: 500n },
        // Unrelated process.
        { pid: 200, parentPid: 1, created: 1500n },
      ],
    });

    const job = kernel.windowsKillJob(100);
    expect(job?.stop).toBeTypeOf("function");
    expect(kernel.assignedPids).toEqual([100, 101, 102]);
    // Only the returned job handle stays open until job.stop() is called.
    expect([...kernel.openHandles.values()]).toEqual([{ kind: "job" }]);

    job?.stop();
    job?.stop(); // idempotent
    expect(kernel.terminatedJobs).toHaveLength(1);
    expect(kernel.openHandles.size).toBe(0);
  });

  it("closes all handles when OpenProcess, AssignProcessToJobObject, GetProcessTimes, or Process32NextW throws", () => {
    const onOpenThrow = makeFakeKernel({
      throwOn: { OpenProcess: () => true },
    });
    expect(onOpenThrow.windowsKillJob(100)).toBeUndefined();
    expect(onOpenThrow.openHandles.size).toBe(0);

    const onAssignThrow = makeFakeKernel({
      throwOn: { AssignProcessToJobObject: () => true },
    });
    expect(onAssignThrow.windowsKillJob(100)).toBeUndefined();
    expect(onAssignThrow.openHandles.size).toBe(0);

    const onTargetTimesThrow = makeFakeKernel({
      throwOn: { GetProcessTimes: () => true },
    });
    const afterTimesThrow = onTargetTimesThrow.windowsKillJob(100);
    expect(afterTimesThrow?.stop).toBeTypeOf("function");
    expect([...onTargetTimesThrow.openHandles.values()]).toEqual([{ kind: "job" }]);
    afterTimesThrow?.stop();
    expect(onTargetTimesThrow.openHandles.size).toBe(0);

    const onChildTimesThrow = makeFakeKernel({
      processes: [
        { pid: 100, parentPid: 1, created: 1000n },
        { pid: 101, parentPid: 100, created: 1100n },
      ],
      throwOn: { GetProcessTimes: (callIndex) => callIndex === 2 },
    });
    const afterChildThrow = onChildTimesThrow.windowsKillJob(100);
    expect(afterChildThrow?.stop).toBeTypeOf("function");
    expect([...onChildTimesThrow.openHandles.values()]).toEqual([{ kind: "job" }]);
    afterChildThrow?.stop();
    expect(onChildTimesThrow.openHandles.size).toBe(0);

    const onSnapshotThrow = makeFakeKernel({
      processes: [
        { pid: 100, parentPid: 1, created: 1000n },
        { pid: 101, parentPid: 100, created: 1100n },
      ],
      throwOn: { Process32NextW: () => true },
    });
    const afterSnapshotThrow = onSnapshotThrow.windowsKillJob(100);
    expect(afterSnapshotThrow?.stop).toBeTypeOf("function");
    expect([...onSnapshotThrow.openHandles.values()]).toEqual([{ kind: "job" }]);
    afterSnapshotThrow?.stop();
    expect(onSnapshotThrow.openHandles.size).toBe(0);
  });

  it("still closes the job handle when TerminateJobObject throws", () => {
    const kernel = makeFakeKernel({
      throwOn: { TerminateJobObject: () => true },
    });

    const job = kernel.windowsKillJob(100);
    expect(job?.stop).toBeTypeOf("function");
    expect([...kernel.openHandles.values()]).toEqual([{ kind: "job" }]);

    job?.stop();
    expect(kernel.openHandles.size).toBe(0);
  });
});
