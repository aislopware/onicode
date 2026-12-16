import { defineConfig, type CodeRabbitContext } from "@coderabbitai/config";

const UNGATED_AUTHORS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const isGated = ({ pr }: CodeRabbitContext) => !UNGATED_AUTHORS.has(pr?.authorAssociation ?? "");

const DOC_RULES = [
  {
    files: "SECURITY.md",
    applyTo:
      "{apps/server/src/{auth,mcp,tailnet,assets,peer,policy,publicAccess,profileSync,secrets,workspace,scheduledTasks,codeMode,browserUse,preview,remoteDesktop,push,environment,ssh,tailscale}/**/*.ts,apps/server/src/{ws,http}.ts,apps/desktop/src/{app/DesktopCustomFrontend,window/DesktopFrontendPicker,preview/*,profileSync/*}.ts,infra/push-gateway/**/*.ts,packages/shared/src/zeroExposure.ts,packages/contracts/src/{auth,clientRpcPermissions,profileSync,pushGateway,secretBroker}.ts}",
    instructions:
      "Check security boundary changes against the trust model and real-finding criteria in SECURITY.md.",
  },
  {
    files: "AGENTS.md",
    applyTo: "{apps,packages,infra,scripts}/**/*.{ts,tsx}",
    instructions:
      "Focus on real correctness bugs, race conditions, trust-boundary regressions, wire-compatibility breaks, and missing desktop/mobile parity. Skip rules already enforced by oxlint and typecheck.",
  },
] as const;

export default defineConfig((ctx) => ({
  reviews: {
    high_level_summary: false,
    review_status: false,
    request_changes_workflow: false,
    allow_author_approval: !isGated(ctx),
    auto_review: {
      enabled: true,
      auto_incremental_review: false,
      drafts: false,
      ignore_title_keywords: ["chore(sync)", "WIP", "DO NOT MERGE"],
      labels: ["!skip-review"],
    },
    pre_merge_checks: {
      docstrings: { mode: "off" as const },
      override_requested_reviewers_only: isGated(ctx),
    },
    path_filters: [
      "!.repos/**",
      "!pnpm-lock.yaml",
      "!third-party-licenses/**",
      "!**/*.generated.*",
      "!apps/web/src/i18n/translations/**",
      "!apps/mobile/src/i18n/translations/**",
      "!scripts/upstream-sync.ledger.tsv",
    ],
    path_instructions: DOC_RULES.map((rule) => ({
      path: rule.applyTo,
      instructions: rule.instructions,
    })),
  },
  knowledge_base: {
    code_guidelines: {
      filePatterns: DOC_RULES.map(({ files, applyTo }) => ({ files, applyTo })),
    },
  },
}));
