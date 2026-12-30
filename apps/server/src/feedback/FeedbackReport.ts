import { AgentFeedbackKind, AgentFeedbackTrace } from "@onicode/contracts/agentFeedback";
import { resolveOniMcpToolId } from "@onicode/shared/oniMcpToolPresentation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

// Code points, as the scrubber caps them, so a valid input stays a valid report after redaction.
const FeedbackText = Schema.String.check(Schema.isMaxCodePoints(300));

/** Turns the outline of a requested report covers at least. */
export const FEEDBACK_TRACE_TURNS = 5;

const reportFields = {
  kind: AgentFeedbackKind,
  subject: Schema.String.annotate({
    description: "Onicode tool name, `onicode` command, or `general`.",
  }),
  expected: FeedbackText,
  actual: FeedbackText,
  workaround: FeedbackText.annotate({ description: "What you did instead, or empty." }),
  // Annotate before the default: an annotation after it never reaches the JSON schema.
  userRequested: Schema.Boolean.annotate({ description: "The user asked for this report." }).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
};

export const FeedbackInput = Schema.Struct({
  ...reportFields,
  turns: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
    .annotate({
      description: "How many recent turns, counting this one, the problem spans.",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
});

export const FeedbackTrace = AgentFeedbackTrace;
export type FeedbackTrace = AgentFeedbackTrace;

const storedFields = {
  id: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  source: Schema.Literals(["mcp", "cli"]),
  sent: Schema.Boolean,
};

export const FeedbackReport = Schema.Struct({
  ...reportFields,
  ...storedFields,
  trace: Schema.NullOr(FeedbackTrace),
});

export const automaticFeedbackNote = (sent: boolean) =>
  sent
    ? "Queued metadata for delivery, including kind and subject. The report text (expected, actual, workaround), threadId, id and createdAt stayed local. No conversation was sent."
    : "Saved locally. Nothing was sent.";

/** The local report and delivery status for automatic feedback. */
export const FeedbackSubmitResult = Schema.Struct({
  ...reportFields,
  ...storedFields,
  note: Schema.optionalKey(Schema.String),
  trace: Schema.NullOr(FeedbackTrace.mapFields(Struct.omit(["entries"]))),
});

export const FEEDBACK_AWAITING_APPROVAL_NOTE =
  "The user sees this report in a card and chooses there whether to send it and whether to include the conversation. Nothing is sent until they do, and you will not learn their choice. Do not wait for it or send it another way. Call again only if the user asks to change it; that shows a new card.";

/** What `oni_feedback` answers for a requested report: shown to the user, not yet sent. */
export const FeedbackAwaitingApproval = Schema.Struct({
  status: Schema.Literal("awaiting_approval"),
  note: Schema.String,
});
export type FeedbackAwaitingApproval = typeof FeedbackAwaitingApproval.Type;

const FEEDBACK_OFF_MESSAGE =
  "Agent feedback is off. Turn it on in Onicode under Settings > Maintenance, then try again.";

export class FeedbackOffError extends Schema.TaggedError<FeedbackOffError>()(
  "FeedbackOffError",
  {},
) {
  override get message() {
    return FEEDBACK_OFF_MESSAGE;
  }
}

export type FeedbackSource = "mcp" | "cli";

// Requested reports count when their card is shown, unprompted ones when stored.
export const MAX_REPORTS_PER_TURN = 3;
// Reports from no turn, such as `onicode feedback`, have no turn to count in.
export const MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR = 10;

// One machine sends a problem (a subject and the failed call it follows) once in this long, so a
// day's reports of a problem count machines. Repeats are kept here and not sent.
export const REPEAT_REPORT_WINDOW_HOURS = 24;

export class FeedbackLimitError extends Schema.TaggedError<FeedbackLimitError>()(
  "FeedbackLimitError",
  { scope: Schema.Literals(["turn", "hour", "cards"]) },
) {
  override get message() {
    switch (this.scope) {
      case "turn":
        return `This turn already sent ${MAX_REPORTS_PER_TURN} agent feedback reports; nothing was sent.`;
      case "cards":
        return `This turn already showed the user ${MAX_REPORTS_PER_TURN} agent feedback reports to approve; nothing was shown.`;
      case "hour":
        return `This machine already sent ${MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR} agent feedback reports outside a turn in the last hour; nothing was sent.`;
    }
  }
}

export class FeedbackNotRequestedError extends Schema.TaggedError<FeedbackNotRequestedError>()(
  "FeedbackNotRequestedError",
  { source: Schema.Literals(["mcp", "cli"]) },
) {
  override get message() {
    return this.source === "cli"
      ? "Agent feedback is set to When I ask: ask your agent in a thread to send it, so you can approve what is sent."
      : "Agent feedback is set to When I ask: send a report only when the user asks for one.";
  }
}

export class FeedbackStorageError extends Schema.TaggedError<FeedbackStorageError>()(
  "FeedbackStorageError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Could not save agent feedback.";
  }
}

/** The MCP client label `onicode feedback` signs in with, so its reports count as `cli`. */
export const FEEDBACK_CLI_CLIENT_LABEL = "onicode feedback cli";

/** Listed `onicode` command paths a report may name. */
const ONICODE_CLI_COMMANDS: ReadonlyArray<string> = [
  "onicode",
  "onicode help",
  "onicode serve",
  "onicode app",
  "onicode pair",
  "onicode auth",
  "onicode auth connect-device",
  "onicode auth connect-device approve",
  "onicode auth connect-device list",
  "onicode auth connect-device revoke",
  "onicode auth pairing",
  "onicode auth pairing create",
  "onicode auth pairing list",
  "onicode auth pairing revoke",
  "onicode auth session",
  "onicode auth session issue",
  "onicode auth session list",
  "onicode auth session revoke",
  "onicode environment",
  "onicode environment name",
  "onicode environment link",
  "onicode environment list",
  "onicode environment unlink",
  "onicode mcp",
  "onicode mcp url",
  "onicode browser",
  "onicode browser open",
  "onicode browser setup",
  "onicode project",
  "onicode project add",
  "onicode project remove",
  "onicode project rename",
  "onicode thread",
  "onicode thread list",
  "onicode thread start",
  "onicode thread send",
  "onicode thread show",
  "onicode thread configure",
  "onicode thread settle",
  "onicode thread unsettle",
  "onicode usage",
  "onicode usage limits",
  "onicode usage tokens",
  "onicode usage cost",
  "onicode feedback",
  "onicode feedback list",
  "onicode workflow",
  "onicode workflow start",
  "onicode workflow list",
  "onicode workflow show",
  "onicode workflow resume",
  "onicode workflow cancel",
  "onicode workflow signal",
  "onicode workflow withdraw",
  "onicode workflow questions",
  "onicode workflow hooks",
  "onicode workflow store",
  "onicode workflow store list",
  "onicode workflow store set",
  "onicode workflow store delete",
  "onicode up",
  "onicode status",
  "onicode service",
  "onicode service install",
  "onicode service restart",
  "onicode service uninstall",
  "onicode service status",
  "onicode service protect",
  "onicode update",
  "onicode install",
  "onicode uninstall",
  "onicode theme",
  "onicode theme set",
  "onicode theme clear",
  "onicode theme show",
  "onicode trace",
  "onicode trace summary",
  "onicode doctor",
  "onicode policy",
  "onicode policy show",
  "onicode policy check",
  "onicode policy templates",
  "onicode policy settings",
  "onicode policy sign",
  "onicode triage",
  "onicode connect",
  "onicode connect link",
  "onicode connect login",
  "onicode connect logout",
  "onicode connect publish",
  "onicode connect request",
  "onicode connect request status",
  "onicode connect request cancel",
  "onicode connect status",
  "onicode connect unlink",
];

export type FeedbackInput = typeof FeedbackInput.Type;
export type FeedbackReport = typeof FeedbackReport.Type;

// The shared resolver knows the presented tools; the prefix covers the rest, such as these.
// Codex also registers `onicode-direct` for Onicode tools it keeps out of Code Mode.
const ONICODE_PREFIX = /^(?:mcp[-_]{1,2})?onicode(?:[-_]direct)?(?:_{1,2}|[.:/])/iu;

/** The bare name of a registered Onicode tool however a provider prefixed it, else undefined. */
export const resolveOniToolName = (name: string, toolNames: ReadonlyArray<string>) => {
  const tool = resolveOniMcpToolId(name) ?? name.replace(ONICODE_PREFIX, "");
  if (toolNames.includes(tool)) return tool;
  // OpenCode 2 prefixes tools with `onicode-<thread>_`, underscores and all: the longest name wins.
  if (!/^onicode-/iu.test(name)) return undefined;
  return toolNames
    .filter((candidate) => name.endsWith(`_${candidate}`))
    .toSorted((a, b) => b.length - a.length)[0];
};

/**
 * The stored subject: a Onicode tool, a `onicode` command, or `general` for anything else. An agent names
 * what it had trouble with, such as a bundled CLI; refusing that loses the report, and storing it
 * would send its free text.
 */
export const resolveFeedbackSubject = (value: string, toolNames: ReadonlyArray<string>) => {
  const subject = value.trim();
  if (ONICODE_CLI_COMMANDS.includes(subject)) return subject;
  return resolveOniToolName(subject, toolNames) ?? "general";
};
