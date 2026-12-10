import type { FarmPrincipal } from "@onicode/devicefarm-contracts/api";
import type {
  CatalogTemplate,
  DeviceCapabilities,
  DeviceInfo,
  HostHealth,
} from "@onicode/devicefarm-contracts/domain";

/** The hub's in-memory picture of one device, as the Rust `DevEntry`. */
export interface DevEntry {
  info: DeviceInfo;
  agent: string;
  online: boolean;
  disabled: boolean;
  adbPort: number | null;
}

export interface LeaseRow {
  readonly id: string;
  readonly device_id: string;
  readonly principal: string;
  readonly principal_kind: string;
  readonly node_id: string | null;
  readonly node_name: string | null;
  readonly bound_ip: string | null;
  readonly purpose: string | null;
  readonly options: string;
  readonly agent_device_token: string | null;
  readonly sticky_hit: number;
  readonly created_at: number;
  readonly expires_at: number;
  readonly ended_at: number | null;
  readonly end_reason: string | null;
}

/** What the registry knows about a connected agent, minus its socket. */
export interface AgentInfo {
  readonly connId: number;
  readonly hostname: string;
  readonly version: string;
  readonly agentDeviceVersion: string | undefined;
  readonly capabilities: DeviceCapabilities;
  readonly catalog: ReadonlyArray<CatalogTemplate>;
  hostHealth: HostHealth | undefined;
}

export type Principal = FarmPrincipal;
