import type { ProfileMemberId, ProfileSyncMemberSummary } from "@onicode/contracts";

export type MemberTransportKind = "direct" | "ssh" | "pipe" | "relay" | "offline";

export function inferMemberTransport(
  member: Pick<ProfileSyncMemberSummary, "connected" | "origins" | "transport">,
  relayEnabled: boolean,
): MemberTransportKind {
  if (member.transport !== undefined) {
    if (member.transport === "offline" && relayEnabled) return "relay";
    return member.transport;
  }
  if (!member.connected) {
    return relayEnabled ? "relay" : "offline";
  }
  const hasLoopback = member.origins.some((origin) => {
    try {
      const host = new URL(origin).hostname;
      return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
    } catch {
      return false;
    }
  });
  if (hasLoopback) return "ssh";
  if (member.origins.length === 0) return "pipe";
  return "direct";
}

/**
 * Active members admitted by `targetMemberId` that would lose endorsement unless explicitly
 * checked in `keepAdmitted` during removal.
 */
export function admittedChildrenOf(
  members: ReadonlyArray<ProfileSyncMemberSummary>,
  targetMemberId: ProfileMemberId,
): ReadonlyArray<ProfileSyncMemberSummary> {
  return members.filter(
    (candidate) =>
      candidate.memberId !== targetMemberId &&
      candidate.status === "active" &&
      candidate.admittedBy.includes(targetMemberId),
  );
}

function decodeBase64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function encodeBytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function downloadEncryptedProfileBackup(bytesBase64: string, profileName: string): void {
  const bytes = decodeBase64ToBytes(bytesBase64);
  const blob = new Blob([bytes], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const safeName =
    profileName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-|-$/g, "") || "onicode-profile";
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${safeName}.oniprofile.enc`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export async function readFileAsBase64(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  return encodeBytesToBase64(new Uint8Array(buffer));
}

export function parseRepoPromptAttention(detail: string): {
  readonly projectId?: string;
  readonly repoScopeKey?: string;
} {
  try {
    const parsed: unknown = JSON.parse(detail);
    if (typeof parsed === "object" && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      return {
        ...(typeof record.projectId === "string" ? { projectId: record.projectId } : {}),
        ...(typeof record.repoScopeKey === "string" ? { repoScopeKey: record.repoScopeKey } : {}),
      };
    }
  } catch {}
  return {};
}
