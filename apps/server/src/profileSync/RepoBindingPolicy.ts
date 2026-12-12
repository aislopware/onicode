import * as NodeOS from "node:os";

import {
  type RepoBindingVia,
  type RepositoryIdentity,
  repositoryGroupingKeyOf,
} from "@onicode/contracts";
import { withoutRemoteUrlCredentials } from "@onicode/shared/cloneUrl";
import { normalizeGitRemoteUrl } from "@onicode/shared/git";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import { unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";

const MAX_GIT_CONFIG_BYTES = 1024 * 1024;
const MAX_LS_REMOTE_OUTPUT_BYTES = 256 * 1024;
const MAX_CANDIDATE_OIDS = 16;
const LS_REMOTE_TIMEOUT = Duration.seconds(10);
const CAT_FILE_TIMEOUT = Duration.seconds(5);
const OID_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const UTF8_ENCODER = new TextEncoder();

export type ActiveRepoBindingVia = Exclude<RepoBindingVia, "unlinked">;

export type RepoBindingTriggerSource =
  | "clone"
  | "worktree"
  | "create_or_join"
  | "user_add_folder"
  | "agent_created"
  | "workspace_root_changed";

export type RepoBindingReason =
  | "onicode_clone"
  | "reciprocal_worktree"
  | "confirmed_create_or_join"
  | "oid_proof_passed"
  | "existing_unlinked"
  | "no_remote"
  | "agent_created"
  | "missing_git_dir"
  | "unsafe_git_config"
  | "forged_worktree_gitdir"
  | "oid_proof_failed"
  | "offline_or_unreachable";

export type UnsafeGitConfigDirective =
  | "include"
  | "includeIf"
  | "insteadOf"
  | "pushInsteadOf"
  | "partialClone"
  | "promisor"
  | "protocolAllow"
  | "uploadpack"
  | "sshCommand"
  | "credential";

export interface GitConfigSafetyResult {
  readonly safe: boolean;
  readonly directive?: UnsafeGitConfigDirective;
}

export interface RepoBindingProofEvidence {
  readonly hasRealGit: boolean;
  readonly configSafe: boolean;
  readonly unsafeConfigDirective?: UnsafeGitConfigDirective;
  readonly isWorktree: boolean;
  readonly reciprocalWorktreeParentRoot: string | null;
  readonly boundParentRepoKey: string | null;
  readonly oidProofStatus: "passed" | "failed" | "offline" | "skipped";
  readonly matchedOid?: string;
}

export interface RepoBindingDecisionInput {
  readonly source: RepoBindingTriggerSource;
  /** Canonical grouping key derived server-side (never `::subpath`). */
  readonly canonicalRepoKey: string | null;
  /** Remote URL derived server-side (never client-supplied). */
  readonly remoteUrl: string | null;
  readonly existingBinding?: {
    readonly repoScopeKey: string | null;
    readonly boundVia: RepoBindingVia;
  } | null;
  readonly boundParentRepoKey?: string | null;
  readonly proof?: RepoBindingProofEvidence | null;
}

export type RepoBindingDecision =
  | {
      readonly action: "bind";
      readonly repoScopeKey: string;
      readonly via: ActiveRepoBindingVia;
      readonly remoteUrlAtBind: string | null;
      readonly reason: RepoBindingReason;
      readonly surfaceUndoNotice: boolean;
    }
  | {
      readonly action: "prompt";
      readonly repoScopeKey: string;
      readonly reason: RepoBindingReason;
    }
  | {
      readonly action: "stay_local";
      readonly reason: RepoBindingReason;
    };

export interface RemoteChangeCheckInput {
  readonly boundRepoScopeKey: string;
  readonly remoteUrlAtBind: string | null;
  readonly currentIdentity: RepositoryIdentity | null;
}

export interface RemoteChangeResult {
  readonly changed: boolean;
  readonly currentGroupingKey: string | null;
  readonly currentRemoteUrl: string | null;
}

export interface UpgradeGrandfatherInput {
  readonly projectCreatedAtMs: number;
  readonly upgradeRecordedAtMs: number;
  readonly currentCanonicalKey: string | null;
  readonly workspaceRoot: string;
  readonly realWorkspaceRoot?: string;
  readonly memoryConfigRoots:
    | Readonly<Record<string, { readonly key: string; readonly label: string }>>
    | undefined;
  readonly existingBinding?: {
    readonly repoScopeKey: string | null;
    readonly boundVia: RepoBindingVia;
  } | null;
}

export type UpgradeGrandfatherDecision =
  | { readonly grandfather: true; readonly repoScopeKey: string }
  | {
      readonly grandfather: false;
      readonly reason:
        | "already_has_binding"
        | "no_remote"
        | "created_after_upgrade"
        | "no_matching_root_history";
    };

/** Local paths and file:// URLs cannot name a shared remote repository across machines. */
function isLocalRemoteUrl(url: string): boolean {
  const trimmed = url.trim();
  if (trimmed.length === 0 || trimmed.startsWith("-")) return true;
  if (/^file:/i.test(trimmed)) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return false;
  if (/^[a-z]:[\\/]/i.test(trimmed)) return true;
  const colonIndex = trimmed.indexOf(":");
  const slashIndex = trimmed.search(/[\\/]/);
  return colonIndex === -1 || (slashIndex !== -1 && slashIndex < colonIndex);
}

/** Canonical grouping key derived server-side from a clone or remote URL (never `::subpath`). */
export function canonicalRepoKeyFromUrl(url: string): string | null {
  const trimmed = url.trim();
  if (trimmed.length === 0 || isLocalRemoteUrl(trimmed)) return null;
  const cleaned = withoutRemoteUrlCredentials(trimmed);
  const normalized = normalizeGitRemoteUrl(cleaned).trim();
  return normalized.length > 0 ? normalized : null;
}

/** Canonical grouping key from a server-resolved `RepositoryIdentity` (never `repoScopeKeyOf`). */
export function canonicalRepoKeyFromIdentity(identity: RepositoryIdentity | null): string | null {
  if (identity === null) return null;
  const key = repositoryGroupingKeyOf(identity).trim();
  if (key.length === 0 || key.includes("::") || /^local:/i.test(key)) return null;
  return key;
}

/** Remote URL matching `canonicalRepoKeyFromIdentity` so OID proof and binding target the same remote. */
export function canonicalRepoRemoteUrlFromIdentity(
  identity: RepositoryIdentity | null,
): string | null {
  if (identity === null) return null;
  if (identity.origin !== undefined) {
    if (identity.origin.remoteUrl !== undefined) {
      return identity.origin.remoteUrl;
    }
    return identity.origin.canonicalKey === identity.canonicalKey
      ? identity.locator.remoteUrl
      : null;
  }
  return identity.locator.remoteUrl;
}

export type ManualRepoScopeKeyResult =
  | { readonly ok: true; readonly repoScopeKey: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Validates and canonicalizes a manual or fallback repository scope key.
 * Rejects `::subpath` keys, machine-local `local:` keys, and `file:` URLs.
 */
export function validateManualRepoScopeKey(rawKey: string): ManualRepoScopeKeyResult {
  const trimmed = rawKey.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "Repository scope key must not be empty." };
  }
  if (trimmed.startsWith("-") || /\s/.test(trimmed)) {
    return { ok: false, reason: "Repository scope key contains invalid characters." };
  }
  if (trimmed.includes("::")) {
    return {
      ok: false,
      reason: "Repository scope key must not include a '::' subpath suffix.",
    };
  }
  if (/^local:/i.test(trimmed)) {
    return {
      ok: false,
      reason: "Repository scope key must not use a machine-local 'local:' prefix.",
    };
  }
  if (/^file:/i.test(trimmed)) {
    return {
      ok: false,
      reason: "Repository scope key must not use a local 'file:' URL.",
    };
  }
  const fromUrl = canonicalRepoKeyFromUrl(trimmed);
  if (fromUrl !== null) {
    if (fromUrl.includes("::") || /^local:/i.test(fromUrl)) {
      return { ok: false, reason: "Repository scope key is invalid." };
    }
    return { ok: true, repoScopeKey: fromUrl };
  }
  const normalized = trimmed
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
  if (normalized.length === 0 || normalized.includes("::") || /^local:/i.test(normalized)) {
    return { ok: false, reason: "Repository scope key is invalid." };
  }
  return { ok: true, repoScopeKey: normalized };
}

/**
 * Resolves and validates the canonical repository scope key for `bindRepoProject` / `repoBindingsBind`.
 * Derives canonical identity through `canonicalRepoKeyFromIdentity` and rejects `::subpath` / `local:` keys.
 */
export function resolveBindRepoScopeKey(input: {
  readonly boundVia: ActiveRepoBindingVia;
  readonly requestedRepoScopeKey?: string;
  readonly identity: RepositoryIdentity | null;
}): ManualRepoScopeKeyResult {
  const serverKey = canonicalRepoKeyFromIdentity(input.identity);
  const rawRequested = input.requestedRepoScopeKey?.trim() ?? "";

  if (input.boundVia === "manual") {
    if (rawRequested.length > 0) {
      return validateManualRepoScopeKey(rawRequested);
    }
    if (serverKey !== null) {
      return validateManualRepoScopeKey(serverKey);
    }
    return {
      ok: false,
      reason: "Could not derive a canonical repository scope key for this project.",
    };
  }

  const candidate = serverKey ?? rawRequested;
  if (candidate.length === 0) {
    return {
      ok: false,
      reason: "Could not derive a canonical repository scope key for this project.",
    };
  }
  return validateManualRepoScopeKey(candidate);
}

/**
 * Resolves canonical identity for an Onicode-initiated clone.
 * When the cloned checkout's remote matches `withoutRemoteUrlCredentials(requestedCloneUrl)`,
 * prefers `canonicalRepoKeyFromIdentity(resolvedIdentity)` so SSH host aliases (e.g.
 * `git@work-gh:org/repo.git` refined to `github.com/org/repo`) bind under their canonical host.
 */
export function resolveCloneRepoBindingIdentity(input: {
  readonly requestedCloneUrl: string;
  readonly resolvedIdentity: RepositoryIdentity | null;
}): {
  readonly canonicalRepoKey: string | null;
  readonly remoteUrl: string | null;
} {
  const cleanedRequested = withoutRemoteUrlCredentials(input.requestedCloneUrl.trim()).trim();
  const fallbackKey = canonicalRepoKeyFromUrl(input.requestedCloneUrl);
  const fallbackRemoteUrl = cleanedRequested.length > 0 ? cleanedRequested : null;

  if (fallbackKey === null) {
    return { canonicalRepoKey: null, remoteUrl: fallbackRemoteUrl };
  }

  if (input.resolvedIdentity !== null && cleanedRequested.length > 0) {
    const resolvedRemote = canonicalRepoRemoteUrlFromIdentity(input.resolvedIdentity)?.trim() ?? "";
    const cleanedResolvedRemote = withoutRemoteUrlCredentials(resolvedRemote).trim();
    if (cleanedResolvedRemote === cleanedRequested) {
      const identityKey = canonicalRepoKeyFromIdentity(input.resolvedIdentity);
      if (identityKey !== null) {
        return {
          canonicalRepoKey: identityKey,
          remoteUrl: cleanedResolvedRemote,
        };
      }
    }
  }

  return {
    canonicalRepoKey: fallbackKey,
    remoteUrl: fallbackRemoteUrl,
  };
}

function buildGitConfigLogicalLines(configText: string): ReadonlyArray<string> {
  const logicalLines: Array<string> = [];
  let pending = "";
  let inQuotes = false;

  for (const rawLine of configText.split(/\r?\n/)) {
    let continued = false;
    let commentStart = -1;
    for (let i = 0; i < rawLine.length; i += 1) {
      const ch = rawLine[i]!;
      if (ch === "\\") {
        if (i === rawLine.length - 1) {
          pending += rawLine.slice(0, i);
          continued = true;
          break;
        }
        i += 1;
        continue;
      }
      if (ch === '"') {
        inQuotes = !inQuotes;
        continue;
      }
      if (!inQuotes && (ch === "#" || ch === ";")) {
        commentStart = i;
        break;
      }
    }
    if (continued) {
      continue;
    }
    const piece = commentStart >= 0 ? rawLine.slice(0, commentStart) : rawLine;
    logicalLines.push(pending + piece);
    pending = "";
    inQuotes = false;
  }
  if (pending.length > 0) {
    logicalLines.push(pending);
  }
  return logicalLines;
}

const isAsciiWhitespace = (ch: string): boolean =>
  ch === " " || ch === "\t" || ch === "\r" || ch === "\v" || ch === "\f";

const isGitConfigIdentChar = (ch: string): boolean => /[A-Za-z0-9-]/.test(ch);

function unsafeDirectiveForSection(sectionName: string): UnsafeGitConfigDirective | null {
  switch (sectionName) {
    case "includeif":
      return "includeIf";
    case "include":
      return "include";
    case "credential":
      return "credential";
    case "promisor":
      return "promisor";
    case "uploadpack":
      return "uploadpack";
    default:
      return null;
  }
}

function unsafeDirectiveForKey(
  currentSection: string,
  keyName: string,
): UnsafeGitConfigDirective | null {
  switch (keyName) {
    case "pushinsteadof":
      return "pushInsteadOf";
    case "insteadof":
      return "insteadOf";
    case "partialclone":
    case "partialclonefilter":
      return "partialClone";
    case "promisor":
      return "promisor";
    case "uploadpack":
      return "uploadpack";
    case "sshcommand":
      return "sshCommand";
    case "allow":
      return currentSection === "protocol" ? "protocolAllow" : null;
    default:
      return null;
  }
}

/**
 * Inspects repo-local `.git/config` and `config.worktree` for dangerous directives.
 * Scans `[section ...]` headers anywhere on a logical line (including chained headers and inline
 * `key = value` remainders after `]`) so inline Git config syntax cannot bypass safety checks.
 */
export function inspectGitConfigSafety(configText: string): GitConfigSafetyResult {
  const logicalLines = buildGitConfigLogicalLines(configText);
  let currentSection = "";

  for (const line of logicalLines) {
    let pos = 0;
    const len = line.length;

    while (pos < len) {
      while (pos < len && isAsciiWhitespace(line[pos]!)) pos += 1;
      if (pos >= len) break;

      if (line[pos] === "[") {
        pos += 1;
        while (pos < len && isAsciiWhitespace(line[pos]!)) pos += 1;
        const nameStart = pos;
        while (pos < len && isGitConfigIdentChar(line[pos]!)) pos += 1;
        const sectionName = line.slice(nameStart, pos).toLowerCase();

        const sectionDirective = unsafeDirectiveForSection(sectionName);
        if (sectionDirective !== null) {
          return { safe: false, directive: sectionDirective };
        }

        let headerInQuotes = false;
        let foundClose = false;
        while (pos < len) {
          const ch = line[pos]!;
          if (headerInQuotes) {
            if (ch === "\\" && pos + 1 < len) {
              pos += 2;
              continue;
            }
            if (ch === '"') {
              headerInQuotes = false;
            }
          } else {
            if (ch === '"') {
              headerInQuotes = true;
            } else if (ch === "]") {
              pos += 1;
              foundClose = true;
              break;
            }
          }
          pos += 1;
        }

        if (!foundClose) {
          return { safe: false };
        }
        currentSection = sectionName;
        // Continue scanning the remainder of the same logical line for chained `[section]` or `key = value`.
        continue;
      }

      const keyStart = pos;
      while (pos < len && isGitConfigIdentChar(line[pos]!)) pos += 1;
      const keyName = line.slice(keyStart, pos).toLowerCase();
      while (pos < len && isAsciiWhitespace(line[pos]!)) pos += 1;
      if (keyName.length > 0 && (pos >= len || line[pos] === "=")) {
        const keyDirective = unsafeDirectiveForKey(currentSection, keyName);
        if (keyDirective !== null) {
          return { safe: false, directive: keyDirective };
        }
      }
      // Everything remaining on this logical line belongs to the key's value.
      break;
    }
  }
  return { safe: true };
}

/** Extracts candidate object IDs from `git ls-remote` output, preferring HEAD and default branches. */
export function parseLsRemoteOids(stdout: string): ReadonlyArray<string> {
  const priority: Array<string> = [];
  const rest: Array<string> = [];
  const seen = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const oid = line.slice(0, tab).trim().toLowerCase();
    const ref = line.slice(tab + 1).trim();
    if (!OID_PATTERN.test(oid) || seen.has(oid)) continue;
    seen.add(oid);
    if (ref === "HEAD" || ref === "refs/heads/main" || ref === "refs/heads/master") {
      priority.push(oid);
    } else {
      rest.push(oid);
    }
  }
  return [...priority, ...rest].slice(0, MAX_CANDIDATE_OIDS);
}

/**
 * Pure repo-binding policy evaluator. Never produces new `RepoBindingVia` literals and never
 * silently binds unverified folders, agent-created checkouts, or explicitly unlinked projects.
 */
export function decideRepoBinding(input: RepoBindingDecisionInput): RepoBindingDecision {
  if (
    input.existingBinding?.boundVia === "unlinked" &&
    input.source !== "workspace_root_changed" &&
    input.source !== "clone"
  ) {
    return { action: "stay_local", reason: "existing_unlinked" };
  }

  const canonicalKey = input.canonicalRepoKey?.trim() || null;

  if (input.source === "clone") {
    if (canonicalKey === null) {
      return { action: "stay_local", reason: "no_remote" };
    }
    return {
      action: "bind",
      repoScopeKey: canonicalKey,
      via: "clone",
      remoteUrlAtBind: input.remoteUrl,
      reason: "onicode_clone",
      surfaceUndoNotice: false,
    };
  }

  if (input.source === "create_or_join") {
    if (canonicalKey === null) {
      return { action: "stay_local", reason: "no_remote" };
    }
    return {
      action: "bind",
      repoScopeKey: canonicalKey,
      via: "grandfathered",
      remoteUrlAtBind: input.remoteUrl,
      reason: "confirmed_create_or_join",
      surfaceUndoNotice: false,
    };
  }

  if (input.source === "agent_created") {
    if (canonicalKey === null) {
      return { action: "stay_local", reason: "no_remote" };
    }
    return {
      action: "prompt",
      repoScopeKey: canonicalKey,
      reason: "agent_created",
    };
  }

  const proof = input.proof ?? null;
  const boundParentKey =
    (input.boundParentRepoKey ?? proof?.boundParentRepoKey ?? null)?.trim() || null;

  if (
    proof !== null &&
    proof.isWorktree &&
    proof.hasRealGit &&
    proof.configSafe &&
    proof.reciprocalWorktreeParentRoot !== null &&
    boundParentKey !== null
  ) {
    return {
      action: "bind",
      repoScopeKey: boundParentKey,
      via: "worktree",
      remoteUrlAtBind: input.remoteUrl,
      reason: "reciprocal_worktree",
      surfaceUndoNotice: false,
    };
  }

  if (input.source === "worktree") {
    const promptKey = canonicalKey ?? boundParentKey;
    if (promptKey === null) {
      return { action: "stay_local", reason: "no_remote" };
    }
    const reason: RepoBindingReason =
      proof !== null && proof.isWorktree && proof.reciprocalWorktreeParentRoot === null
        ? "forged_worktree_gitdir"
        : proof === null || !proof.hasRealGit
          ? "missing_git_dir"
          : !proof.configSafe
            ? "unsafe_git_config"
            : "missing_git_dir";
    return { action: "prompt", repoScopeKey: promptKey, reason };
  }

  // `user_add_folder` and `workspace_root_changed` require proof before auto-binding.
  if (canonicalKey === null) {
    return { action: "stay_local", reason: "no_remote" };
  }
  if (proof === null || !proof.hasRealGit) {
    return {
      action: "prompt",
      repoScopeKey: canonicalKey,
      reason:
        proof?.isWorktree && proof.reciprocalWorktreeParentRoot === null
          ? "forged_worktree_gitdir"
          : "missing_git_dir",
    };
  }
  if (!proof.configSafe) {
    return {
      action: "prompt",
      repoScopeKey: canonicalKey,
      reason: "unsafe_git_config",
    };
  }
  if (proof.oidProofStatus === "passed") {
    return {
      action: "bind",
      repoScopeKey: canonicalKey,
      via: "clone",
      remoteUrlAtBind: input.remoteUrl,
      reason: "oid_proof_passed",
      surfaceUndoNotice: true,
    };
  }
  if (proof.oidProofStatus === "offline") {
    return {
      action: "prompt",
      repoScopeKey: canonicalKey,
      reason: "offline_or_unreachable",
    };
  }
  return {
    action: "prompt",
    repoScopeKey: canonicalKey,
    reason: "oid_proof_failed",
  };
}

/**
 * Compares canonical grouping keys so `https <-> ssh` URL changes do NOT emit `repo_remote_changed`,
 * while a real repository identity change keeps the sticky binding and surfaces a prompt.
 */
export function detectRemoteIdentityChange(input: RemoteChangeCheckInput): RemoteChangeResult {
  if (input.currentIdentity === null) {
    return { changed: false, currentGroupingKey: null, currentRemoteUrl: null };
  }
  const currentGroupingKey = repositoryGroupingKeyOf(input.currentIdentity).trim();
  const baseBoundKey = (input.boundRepoScopeKey.split("::")[0] ?? input.boundRepoScopeKey)
    .trim()
    .toLowerCase();
  const currentLower = currentGroupingKey.toLowerCase();
  const boundRemoteLower =
    input.remoteUrlAtBind !== null
      ? normalizeGitRemoteUrl(withoutRemoteUrlCredentials(input.remoteUrlAtBind))
          .trim()
          .toLowerCase()
      : null;
  const changed =
    currentLower !== baseBoundKey &&
    (boundRemoteLower === null || currentLower !== boundRemoteLower);
  return {
    changed,
    currentGroupingKey,
    currentRemoteUrl: canonicalRepoRemoteUrlFromIdentity(input.currentIdentity),
  };
}

/**
 * One-time upgrade pass for already-joined users: grandfather a project ONLY if it predates the
 * upgrade and its current canonical key matches `memory/config.json`'s `roots[root].key`.
 */
export function shouldGrandfatherOnUpgrade(
  input: UpgradeGrandfatherInput,
): UpgradeGrandfatherDecision {
  if (input.existingBinding !== undefined && input.existingBinding !== null) {
    return { grandfather: false, reason: "already_has_binding" };
  }
  const currentKey = input.currentCanonicalKey?.trim() ?? "";
  if (currentKey.length === 0) {
    return { grandfather: false, reason: "no_remote" };
  }
  if (input.projectCreatedAtMs > input.upgradeRecordedAtMs) {
    return { grandfather: false, reason: "created_after_upgrade" };
  }
  const roots = input.memoryConfigRoots;
  if (roots === undefined) {
    return { grandfather: false, reason: "no_matching_root_history" };
  }
  const candidateKeys = new Set<string>([`local:${input.workspaceRoot}`]);
  if (input.realWorkspaceRoot !== undefined && input.realWorkspaceRoot.length > 0) {
    candidateKeys.add(`local:${input.realWorkspaceRoot}`);
  }
  const currentLower = currentKey.toLowerCase();
  for (const rootKey of candidateKeys) {
    const known = roots[rootKey];
    if (known !== undefined && known.key.trim().toLowerCase() === currentLower) {
      return { grandfather: true, repoScopeKey: currentKey };
    }
  }
  return { grandfather: false, reason: "no_matching_root_history" };
}

export interface GitCommandRunInput {
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeout: Duration.Input;
}

export interface GitCommandRunOutput {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export interface CollectRepoBindingEvidenceInput {
  readonly workspaceRoot: string;
  readonly remoteUrl: string | null;
  /** Map from resolved realpath of already-bound project roots to their `repoScopeKey`. */
  readonly boundProjectRoots?: ReadonlyMap<string, string>;
  /** Override neutral cwd (defaults to `os.tmpdir()`). */
  readonly neutralCwd?: string;
  /** Test-only override to allow `file://` remotes against a temporary bare repo. */
  readonly allowFileRemoteForTest?: boolean;
  /** Optional git command runner override for deterministic unit tests. */
  readonly runGit?: (input: GitCommandRunInput) => Effect.Effect<GitCommandRunOutput>;
}

const SENSITIVE_GIT_CONFIG_ENV_KEYS = new Set([
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
]);

function buildSafeGitEnv(
  inherited: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const unsetRepo = unsetInheritedRepositoryEnv(inherited, platform);
  const unsetConfig: NodeJS.ProcessEnv = {};
  for (const name of Object.keys(inherited)) {
    const normalized = platform === "win32" ? name.toUpperCase() : name;
    if (SENSITIVE_GIT_CONFIG_ENV_KEYS.has(normalized)) {
      unsetConfig[name] = undefined;
    }
  }
  return {
    ...inherited,
    ...unsetRepo,
    ...unsetConfig,
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GCM_INTERACTIVE: "never",
    SSH_ASKPASS_REQUIRE: "never",
  };
}

const toProofEvidence = (value: RepoBindingProofEvidence): RepoBindingProofEvidence => value;

/**
 * Effectful evidence collector for repo-binding proof checks.
 * Runs `git ls-remote` from a neutral cwd with prompts disabled and empty `core.sshCommand`
 * so untrusted repo-local `.git/config` hooks, `sshCommand`, or `credential.helper` never run.
 */
export const collectRepoBindingEvidence = Effect.fn("RepoBindingPolicy.collectEvidence")(function* (
  input: CollectRepoBindingEvidenceInput,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const inheritedEnv = yield* HostProcess.Environment;
  const processRunnerOpt = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);

  const realPathOf = (value: string) =>
    fs.realPath(value).pipe(Effect.orElseSucceed(() => path.resolve(value)));

  type BoundedTextReadResult =
    | { readonly status: "ok"; readonly text: string }
    | { readonly status: "not_found" }
    | { readonly status: "too_large" }
    | { readonly status: "unreadable" };

  const readBoundedText = Effect.fn("RepoBindingPolicy.readBoundedText")(function* (
    filePath: string,
  ): Effect.fn.Return<BoundedTextReadResult> {
    const statResult = yield* fs.stat(filePath).pipe(
      Effect.map((info) => ({ ok: true as const, info })),
      Effect.catch((error) =>
        Effect.succeed({
          ok: false as const,
          notFound: error.reason._tag === "NotFound",
        }),
      ),
    );
    if (!statResult.ok) {
      return statResult.notFound ? { status: "not_found" } : { status: "unreadable" };
    }
    if (statResult.info.type !== "File") {
      return { status: "unreadable" };
    }
    if (Number(statResult.info.size) > MAX_GIT_CONFIG_BYTES) {
      return { status: "too_large" };
    }
    const readResult = yield* fs.readFileString(filePath).pipe(
      Effect.map((text) => ({ status: "ok" as const, text })),
      Effect.catch((error) =>
        Effect.succeed(
          error.reason._tag === "NotFound"
            ? ({ status: "not_found" } as const)
            : ({ status: "unreadable" } as const),
        ),
      ),
    );
    if (
      readResult.status === "ok" &&
      UTF8_ENCODER.encode(readResult.text).byteLength > MAX_GIT_CONFIG_BYTES
    ) {
      return { status: "too_large" };
    }
    return readResult;
  });

  const executeGit = (cmd: GitCommandRunInput): Effect.Effect<GitCommandRunOutput> => {
    if (input.runGit !== undefined) {
      return input.runGit(cmd);
    }
    if (Option.isNone(processRunnerOpt)) {
      return Effect.succeed({ code: 1, stdout: "", stderr: "no process runner", timedOut: false });
    }
    return processRunnerOpt.value
      .run({
        command: "git",
        args: cmd.args,
        cwd: cmd.cwd,
        env: cmd.env,
        timeout: cmd.timeout,
        maxOutputBytes: MAX_LS_REMOTE_OUTPUT_BYTES,
        outputMode: "truncate",
        timeoutBehavior: "timedOutResult",
      })
      .pipe(
        Effect.map((res) => ({
          code: res.code === null ? null : Number(res.code),
          stdout: res.stdout,
          stderr: res.stderr,
          timedOut: res.timedOut,
        })),
        Effect.orElseSucceed(() => ({
          code: 1,
          stdout: "",
          stderr: "spawn failed",
          timedOut: false,
        })),
      );
  };

  const dotGitPath = path.join(input.workspaceRoot, ".git");
  const dotGitStat = yield* fs.stat(dotGitPath).pipe(Effect.option);
  if (Option.isNone(dotGitStat)) {
    return toProofEvidence({
      hasRealGit: false,
      configSafe: false,
      isWorktree: false,
      reciprocalWorktreeParentRoot: null,
      boundParentRepoKey: null,
      oidProofStatus: "skipped",
    });
  }

  let isWorktree = false;
  let realGitDir: string | null = null;
  let realCommonDir: string | null = null;
  let reciprocalWorktreeParentRoot: string | null = null;
  let boundParentRepoKey: string | null = null;
  const configsToInspect: Array<{ readonly path: string; readonly required: boolean }> = [];

  if (dotGitStat.value.type === "Directory") {
    const headStat = yield* fs.stat(path.join(dotGitPath, "HEAD")).pipe(Effect.option);
    if (Option.isNone(headStat) || headStat.value.type !== "File") {
      return toProofEvidence({
        hasRealGit: false,
        configSafe: false,
        isWorktree: false,
        reciprocalWorktreeParentRoot: null,
        boundParentRepoKey: null,
        oidProofStatus: "skipped",
      });
    }
    realGitDir = yield* realPathOf(dotGitPath);
    realCommonDir = realGitDir;
    configsToInspect.push({ path: path.join(realCommonDir, "config"), required: true });
    configsToInspect.push({ path: path.join(realGitDir, "config.worktree"), required: false });
  } else if (dotGitStat.value.type === "File") {
    isWorktree = true;
    const dotGitRead = yield* readBoundedText(dotGitPath);
    const dotGitText = dotGitRead.status === "ok" ? dotGitRead.text : null;
    const match = dotGitText !== null ? /^gitdir:\s*(.+)$/m.exec(dotGitText) : null;
    if (match === null || match[1] === undefined) {
      return toProofEvidence({
        hasRealGit: false,
        configSafe: false,
        isWorktree: true,
        reciprocalWorktreeParentRoot: null,
        boundParentRepoKey: null,
        oidProofStatus: "skipped",
      });
    }
    const targetGitDir = path.resolve(input.workspaceRoot, match[1].trim());
    const targetStat = yield* fs.stat(targetGitDir).pipe(Effect.option);
    if (Option.isNone(targetStat) || targetStat.value.type !== "Directory") {
      return toProofEvidence({
        hasRealGit: false,
        configSafe: false,
        isWorktree: true,
        reciprocalWorktreeParentRoot: null,
        boundParentRepoKey: null,
        oidProofStatus: "skipped",
      });
    }
    realGitDir = yield* realPathOf(targetGitDir);

    // Reciprocal worktree verification: `<gitDir>/gitdir` must point back to `<workspaceRoot>/.git`.
    const backPointerRead = yield* readBoundedText(path.join(realGitDir, "gitdir"));
    const commonDirRead = yield* readBoundedText(path.join(realGitDir, "commondir"));
    const backPointerText = backPointerRead.status === "ok" ? backPointerRead.text : null;
    const commonDirText = commonDirRead.status === "ok" ? commonDirRead.text : null;
    if (backPointerText !== null && commonDirText !== null) {
      const resolvedBack = yield* realPathOf(path.resolve(realGitDir, backPointerText.trim()));
      const realDotGit = yield* realPathOf(dotGitPath);
      const resolvedCommon = yield* realPathOf(path.resolve(realGitDir, commonDirText.trim()));
      const worktreesRoot = yield* realPathOf(path.join(resolvedCommon, "worktrees"));
      const isChildOfWorktrees =
        path.dirname(realGitDir) === worktreesRoot &&
        resolvedBack === realDotGit &&
        path.basename(resolvedCommon) === ".git";
      if (isChildOfWorktrees) {
        realCommonDir = resolvedCommon;
        reciprocalWorktreeParentRoot = yield* realPathOf(path.dirname(resolvedCommon));
        if (input.boundProjectRoots !== undefined) {
          boundParentRepoKey = input.boundProjectRoots.get(reciprocalWorktreeParentRoot) ?? null;
          if (boundParentRepoKey === null) {
            for (const [rootPath, key] of input.boundProjectRoots.entries()) {
              const normalizedRoot = yield* realPathOf(rootPath);
              if (normalizedRoot === reciprocalWorktreeParentRoot) {
                boundParentRepoKey = key;
                break;
              }
            }
          }
        }
      }
    }

    if (realCommonDir === null) {
      // Non-reciprocal `.git` file is forged or unsupported; never treat as a trusted worktree.
      return toProofEvidence({
        hasRealGit: false,
        configSafe: false,
        isWorktree: true,
        reciprocalWorktreeParentRoot: null,
        boundParentRepoKey: null,
        oidProofStatus: "skipped",
      });
    }

    configsToInspect.push({ path: path.join(realCommonDir, "config"), required: true });
    configsToInspect.push({ path: path.join(realGitDir, "config.worktree"), required: false });
  } else {
    return toProofEvidence({
      hasRealGit: false,
      configSafe: false,
      isWorktree: false,
      reciprocalWorktreeParentRoot: null,
      boundParentRepoKey: null,
      oidProofStatus: "skipped",
    });
  }

  for (const configEntry of configsToInspect) {
    const readRes = yield* readBoundedText(configEntry.path);
    if (readRes.status === "not_found") {
      if (!configEntry.required) continue;
      return toProofEvidence({
        hasRealGit: true,
        configSafe: false,
        isWorktree,
        reciprocalWorktreeParentRoot,
        boundParentRepoKey,
        oidProofStatus: "skipped",
      });
    }
    if (readRes.status !== "ok") {
      return toProofEvidence({
        hasRealGit: true,
        configSafe: false,
        isWorktree,
        reciprocalWorktreeParentRoot,
        boundParentRepoKey,
        oidProofStatus: "skipped",
      });
    }
    const safety = inspectGitConfigSafety(readRes.text);
    if (!safety.safe) {
      return toProofEvidence({
        hasRealGit: true,
        configSafe: false,
        ...(safety.directive !== undefined ? { unsafeConfigDirective: safety.directive } : {}),
        isWorktree,
        reciprocalWorktreeParentRoot,
        boundParentRepoKey,
        oidProofStatus: "skipped",
      });
    }
  }

  // Verified reciprocal worktree of an already-bound parent repo requires no network round-trip.
  if (isWorktree && reciprocalWorktreeParentRoot !== null && boundParentRepoKey !== null) {
    return toProofEvidence({
      hasRealGit: true,
      configSafe: true,
      isWorktree: true,
      reciprocalWorktreeParentRoot,
      boundParentRepoKey,
      oidProofStatus: "skipped",
    });
  }

  const remoteUrl = input.remoteUrl?.trim() ?? "";
  if (
    remoteUrl.length === 0 ||
    remoteUrl.startsWith("-") ||
    (!input.allowFileRemoteForTest && isLocalRemoteUrl(remoteUrl))
  ) {
    return toProofEvidence({
      hasRealGit: true,
      configSafe: true,
      isWorktree,
      reciprocalWorktreeParentRoot,
      boundParentRepoKey,
      oidProofStatus: "failed",
    });
  }

  const neutralCwd = input.neutralCwd ?? NodeOS.tmpdir();
  const safeEnv = buildSafeGitEnv(inheritedEnv, platform);

  // Run `git ls-remote <explicit-url>` from neutral cwd so repo-local `.git/config` is never read.
  const lsRemote = yield* executeGit({
    args: [
      "-c",
      "protocol.ext.allow=never",
      "-c",
      "core.sshCommand=",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      "ls-remote",
      "--",
      remoteUrl,
    ],
    cwd: neutralCwd,
    env: safeEnv,
    timeout: LS_REMOTE_TIMEOUT,
  });

  if (lsRemote.timedOut || lsRemote.code !== 0) {
    return toProofEvidence({
      hasRealGit: true,
      configSafe: true,
      isWorktree,
      reciprocalWorktreeParentRoot,
      boundParentRepoKey,
      oidProofStatus: "offline",
    });
  }

  const candidateOids = parseLsRemoteOids(lsRemote.stdout);
  if (candidateOids.length === 0) {
    return toProofEvidence({
      hasRealGit: true,
      configSafe: true,
      isWorktree,
      reciprocalWorktreeParentRoot,
      boundParentRepoKey,
      oidProofStatus: "failed",
    });
  }

  for (const oid of candidateOids) {
    const check = yield* executeGit({
      args: [
        "--no-lazy-fetch",
        "--no-replace-objects",
        "--no-optional-locks",
        "-c",
        "protocol.allow=never",
        "-c",
        "protocol.ext.allow=never",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.sshCommand=",
        "-c",
        "credential.helper=",
        "-c",
        "core.hooksPath=/dev/null",
        `--git-dir=${realGitDir}`,
        "cat-file",
        "-e",
        oid,
      ],
      cwd: neutralCwd,
      env: safeEnv,
      timeout: CAT_FILE_TIMEOUT,
    });
    if (!check.timedOut && check.code === 0) {
      return toProofEvidence({
        hasRealGit: true,
        configSafe: true,
        isWorktree,
        reciprocalWorktreeParentRoot,
        boundParentRepoKey,
        oidProofStatus: "passed",
        matchedOid: oid,
      });
    }
  }

  return toProofEvidence({
    hasRealGit: true,
    configSafe: true,
    isWorktree,
    reciprocalWorktreeParentRoot,
    boundParentRepoKey,
    oidProofStatus: "failed",
  });
});
