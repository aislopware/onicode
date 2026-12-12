import { definePlugin } from "@oxlint/plugins";

import effectServiceConventions from "./rules/effect-service-conventions.ts";
import maxSettingsDescriptionLength from "./rules/max-settings-description-length.ts";
import namespaceNodeImports from "./rules/namespace-node-imports.ts";
import noBareBodyPortal from "./rules/no-bare-body-portal.ts";
import noClaudeRunCodeAllowlist from "./rules/no-claude-run-code-allowlist.ts";
import noCustomFrontendMutation from "./rules/no-custom-frontend-mutation.ts";
import noDirectDisplayMediaHandler from "./rules/no-direct-display-media-handler.ts";
import noDomTestEnvironment from "./rules/no-dom-test-environment.ts";
import noEffectRunInServices from "./rules/no-effect-run-in-services.ts";
import noEmDashCopy from "./rules/no-em-dash-copy.ts";
import noFrameWaitsInBrowserTests from "./rules/no-frame-waits-in-browser-tests.ts";
import noGlobalProcessRuntime from "./rules/no-global-process-runtime.ts";
import noGtExtractionReexport from "./rules/no-gt-extraction-reexport.ts";
import noHeavyImportActualInMock from "./rules/no-heavy-import-actual-in-mock.ts";
import noHermesUnsupportedApis from "./rules/no-hermes-unsupported-apis.ts";
import noHooklessUseFunction from "./rules/no-hookless-use-function.ts";
import noInlineSchemaCompile from "./rules/no-inline-schema-compile.ts";
import noJsxStyleTag from "./rules/no-jsx-style-tag.ts";
import noLowValueComments from "./rules/no-low-value-comments.ts";
import noManualMemo from "./rules/no-manual-memo.ts";
import noManualEffectRuntimeInTests from "./rules/no-manual-effect-runtime-in-tests.ts";
import noMobileHourCycleWithDateStyle from "./rules/no-mobile-hour-cycle-with-date-style.ts";
import noMockSoupInTests from "./rules/no-mock-soup-in-tests.ts";
import noMobileUniwindThemeEscapeHatches from "./rules/no-mobile-uniwind-theme-escape-hatches.ts";
import noAmbiguousDetailNavigation from "./rules/no-ambiguous-detail-navigation.ts";
import noMobilePullRequestGlyphLiterals from "./rules/no-mobile-pull-request-glyph-literals.ts";
import noNativeTitleTooltip from "./rules/no-native-title-tooltip.ts";
import noSparklesIcon from "./rules/no-sparkles-icon.ts";
import noSystemLocaleFormat from "./rules/no-system-locale-format.ts";
import noUnreasonedStateSync from "./rules/no-unreasoned-state-sync.ts";
import noUntranslatedCopy from "./rules/no-untranslated-copy.ts";
import requireRegisteredListScroll from "./rules/require-registered-list-scroll.ts";
import noOutsetStateIndicators from "./rules/no-outset-state-indicators.ts";
import noPollingLoopInTests from "./rules/no-polling-loop-in-tests.ts";
import noLayoutCommandApprovalWrites from "./rules/no-layout-command-approval-writes.ts";
import noRawMcpRegistration from "./rules/no-raw-mcp-registration.ts";
import noRawResizeObserver from "./rules/no-raw-resize-observer.ts";
import noRealTimeWaitInTests from "./rules/no-real-time-wait-in-tests.ts";
import noTestInLoop from "./rules/no-test-in-loop.ts";
import noTestTimeoutOrUnreasonedSkip from "./rules/no-test-timeout-or-unreasoned-skip.ts";
import noRpcPermissionBypass from "./rules/no-rpc-permission-bypass.ts";
import noUnboundedRetry from "./rules/no-unbounded-retry.ts";
import noUnscopedHas from "./rules/no-unscoped-has.ts";
import noWallClockInTests from "./rules/no-wall-clock-in-tests.ts";
import noWireDefectCause from "./rules/no-wire-defect-cause.ts";
import preferCatchTags from "./rules/prefer-catch-tags.ts";
import preferEffectFn from "./rules/prefer-effect-fn.ts";
import preferRedactedConfig from "./rules/prefer-redacted-config.ts";
import requireCenteredScrollGutter from "./rules/require-centered-scroll-gutter.ts";
import requireDisposableRender from "./rules/require-disposable-render.ts";
import requireErrorCause from "./rules/require-error-cause.ts";
import requireScriptImportMetaMain from "./rules/require-script-import-meta-main.ts";
import requireSuppressionReason from "./rules/require-suppression-reason.ts";
import scenarioConventions from "./rules/scenario-conventions.ts";

export default definePlugin({
  meta: {
    name: "onicode",
  },
  rules: {
    "effect-service-conventions": effectServiceConventions,
    "max-settings-description-length": maxSettingsDescriptionLength,
    "namespace-node-imports": namespaceNodeImports,
    "no-bare-body-portal": noBareBodyPortal,
    "no-claude-run-code-allowlist": noClaudeRunCodeAllowlist,
    "no-custom-frontend-mutation": noCustomFrontendMutation,
    "no-direct-display-media-handler": noDirectDisplayMediaHandler,
    "no-dom-test-environment": noDomTestEnvironment,
    "no-effect-run-in-services": noEffectRunInServices,
    "no-em-dash-copy": noEmDashCopy,
    "no-frame-waits-in-browser-tests": noFrameWaitsInBrowserTests,
    "no-global-process-runtime": noGlobalProcessRuntime,
    "no-gt-extraction-reexport": noGtExtractionReexport,
    "no-heavy-import-actual-in-mock": noHeavyImportActualInMock,
    "no-hermes-unsupported-apis": noHermesUnsupportedApis,
    "no-hookless-use-function": noHooklessUseFunction,
    "no-inline-schema-compile": noInlineSchemaCompile,
    "no-jsx-style-tag": noJsxStyleTag,
    "no-low-value-comments": noLowValueComments,
    "no-manual-effect-runtime-in-tests": noManualEffectRuntimeInTests,
    "no-manual-memo": noManualMemo,
    "no-mobile-hour-cycle-with-date-style": noMobileHourCycleWithDateStyle,
    "no-mock-soup-in-tests": noMockSoupInTests,
    "no-mobile-uniwind-theme-escape-hatches": noMobileUniwindThemeEscapeHatches,
    "no-ambiguous-detail-navigation": noAmbiguousDetailNavigation,
    "no-mobile-pull-request-glyph-literals": noMobilePullRequestGlyphLiterals,
    "no-native-title-tooltip": noNativeTitleTooltip,
    "no-sparkles-icon": noSparklesIcon,
    "no-system-locale-format": noSystemLocaleFormat,
    "no-unreasoned-state-sync": noUnreasonedStateSync,
    "no-untranslated-copy": noUntranslatedCopy,
    "require-registered-list-scroll": requireRegisteredListScroll,
    "no-outset-state-indicators": noOutsetStateIndicators,
    "no-polling-loop-in-tests": noPollingLoopInTests,
    "no-layout-command-approval-writes": noLayoutCommandApprovalWrites,
    "no-raw-mcp-registration": noRawMcpRegistration,
    "no-raw-resize-observer": noRawResizeObserver,
    "no-real-time-wait-in-tests": noRealTimeWaitInTests,
    "no-test-in-loop": noTestInLoop,
    "no-test-timeout-or-unreasoned-skip": noTestTimeoutOrUnreasonedSkip,
    "no-rpc-permission-bypass": noRpcPermissionBypass,
    "no-unbounded-retry": noUnboundedRetry,
    "no-unscoped-has": noUnscopedHas,
    "no-wall-clock-in-tests": noWallClockInTests,
    "no-wire-defect-cause": noWireDefectCause,
    "prefer-catch-tags": preferCatchTags,
    "prefer-effect-fn": preferEffectFn,
    "prefer-redacted-config": preferRedactedConfig,
    "require-centered-scroll-gutter": requireCenteredScrollGutter,
    "require-disposable-render": requireDisposableRender,
    "require-error-cause": requireErrorCause,
    "require-script-import-meta-main": requireScriptImportMetaMain,
    "require-suppression-reason": requireSuppressionReason,
    "scenario-conventions": scenarioConventions,
  },
});
