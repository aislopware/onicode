import * as Context from "effect/Context";

export interface ClientDiagnosticEvent {
  readonly name: string;
  // Counts and flags only: reports leave the device, so no ids, titles, or paths.
  readonly attributes: Readonly<Record<string, number | boolean>>;
}

/** Sends a recovered-from anomaly to the client's error reporting, when the user allows it. */
export class ClientDiagnostics extends Context.Reference<{
  readonly report: (event: ClientDiagnosticEvent) => void;
}>("@onicode/client-runtime/platform/ClientDiagnostics", {
  defaultValue: () => ({ report: () => {} }),
}) {}
