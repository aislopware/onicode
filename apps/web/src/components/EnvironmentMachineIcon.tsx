import type { EnvironmentMachineKind } from "@onicode/contracts";
import { msg, type Msg } from "gt-react";
import {
  CloudIcon,
  LaptopIcon,
  MonitorIcon,
  ServerIcon,
  createIcon,
  type IconProps,
} from "~/icons";
import type { FunctionComponent } from "react";
import { LinuxIcon } from "./Icons";

const MacMiniIcon = createIcon([
  ["rect", { width: "18", height: "12", x: "3", y: "6", rx: "2.5", stroke: "currentColor" }],
  ["circle", { cx: "7.5", cy: "12", r: "1", fill: "currentColor" }],
]);

const MacStudioIcon = createIcon([
  ["rect", { width: "18", height: "14", x: "3", y: "5", rx: "2", stroke: "currentColor" }],
  ["path", { d: "M7 15h.01M11 15h.01M15 15h.01", stroke: "currentColor" }],
]);

const ICON_BY_KIND: Record<EnvironmentMachineKind, FunctionComponent<IconProps>> = {
  server: ServerIcon,
  cloud: CloudIcon,
  linux: LinuxIcon,
  desktop: MonitorIcon,
  laptop: LaptopIcon,
  "mac-mini": MacMiniIcon,
  "mac-studio": MacStudioIcon,
};

export const ENVIRONMENT_MACHINE_KIND_LABELS: Record<EnvironmentMachineKind, string | Msg> = {
  server: msg("Server"),
  cloud: msg("Cloud VM"),
  linux: msg("Linux/WSL"),
  desktop: msg({ context: "machine type" })`Desktop`,
  laptop: msg("Laptop"),
  "mac-mini": msg("Mini PC"),
  "mac-studio": msg("Workstation"),
};

export function environmentMachineIcon(kind: EnvironmentMachineKind): FunctionComponent<IconProps> {
  return ICON_BY_KIND[kind];
}

export function EnvironmentMachineIcon({
  kind,
  ...props
}: IconProps & { readonly kind: EnvironmentMachineKind }) {
  const Icon = ICON_BY_KIND[kind];
  return <Icon {...props} />;
}
