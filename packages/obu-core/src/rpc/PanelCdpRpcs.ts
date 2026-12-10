import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { ObuWorkerError } from "./errors.ts";
import {
  CaptureResult,
  Empty,
  PanelAttachPayload,
  PanelAttachResult,
  PanelCapturePayload,
  PanelDetachPayload,
  PanelTabsResult,
  PanelTargetPayload,
} from "./schemas.ts";

/**
 * Worker → server, panel lane only: the control plane over the server's Browser panel drivers.
 * Page CDP traffic for an attach travels as `c:"p"` frames, not as these calls.
 */
export const PanelCdpRpcs = RpcGroup.make(
  Rpc.make("PanelTabs", { success: PanelTabsResult, error: ObuWorkerError }),
  Rpc.make("PanelTarget", {
    payload: PanelTargetPayload,
    success: Schema.Json,
    error: ObuWorkerError,
  }),
  Rpc.make("PanelAttach", {
    payload: PanelAttachPayload,
    success: PanelAttachResult,
    error: ObuWorkerError,
  }),
  Rpc.make("PanelDetach", { payload: PanelDetachPayload, success: Empty, error: ObuWorkerError }),
  Rpc.make("PanelCapture", {
    payload: PanelCapturePayload,
    success: CaptureResult,
    error: ObuWorkerError,
  }),
);
