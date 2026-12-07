import type { OnicodeSessionSkill } from "@onicode/provider-core/server/mcpSession";
import { SKILL_MENTION_PATTERN } from "@onicode/shared/composerInlineTokens";
import { graphemeFloor } from "@onicode/shared/String";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { FRONTMATTER_PATTERN } from "../provider/Drivers/ClaudeSkillDispatch.ts";
import { skillEntryName } from "./skillTree.ts";

/** Drivers Onicode hands skill folders to; every other provider gets a mentioned skill inline. */
const FOLDER_DELIVERY_DRIVERS: ReadonlySet<string> = new Set([
  "claudeAgent",
  "codex",
  "antigravity",
]);

const INLINE_BUDGET = 64 * 1024;

/** The delivered skills the text mentions as `$name`, in order, each once. */
export function mentionedSkills(
  text: string,
  skills: ReadonlyArray<OnicodeSessionSkill>,
  driver: string,
): ReadonlyArray<OnicodeSessionSkill> {
  if (FOLDER_DELIVERY_DRIVERS.has(driver)) return [];
  const byName = new Map(
    skills
      .filter((skill) => skill.nativeTo?.includes(driver) !== true)
      .map((skill) => [skill.name.toLowerCase(), skill] as const),
  );
  const found = new Map<string, OnicodeSessionSkill>();
  for (const match of text.matchAll(SKILL_MENTION_PATTERN)) {
    const skill = byName.get((match[2] ?? "").toLowerCase());
    if (skill !== undefined) found.set(skill.name.toLowerCase(), skill);
  }
  return [...found.values()];
}

/** The skill blocks to append, within a shared budget; the folder lets the agent read the rest. */
export function skillBlocks(
  skills: ReadonlyArray<{ readonly skill: OnicodeSessionSkill; readonly body: string }>,
  skillFile: (skill: OnicodeSessionSkill) => string,
): string {
  let budget = INLINE_BUDGET;
  const blocks: Array<string> = [];
  for (const { skill, body } of skills) {
    const instructions = body.replace(FRONTMATTER_PATTERN, "").trim();
    const kept =
      budget === 0
        ? `[It did not fit. Read ${skillFile(skill)}.]`
        : instructions.length > budget
          ? `${instructions.slice(0, graphemeFloor(instructions, budget))}\n[Truncated. The rest is in ${skillFile(skill)}.]`
          : instructions;
    budget = Math.max(0, budget - instructions.length);
    blocks.push(`<skill name="${skill.name}" folder="${skill.directory}">\n${kept}\n</skill>`);
  }
  return blocks.length === 0
    ? ""
    : `\n\n[The user invoked ${blocks.length === 1 ? "this skill" : "these skills"}. Follow the instructions; paths are relative to the skill's folder.]\n${blocks.join("\n")}`;
}

/**
 * The turn text with the instructions of each mentioned Onicode skill appended, for a provider
 * that can't load Onicode's skill folders. An unreadable skill is left as the user typed it.
 */
export const expandSkillMentions = Effect.fn("Skills.expandMentions")(function* (
  text: string,
  skills: ReadonlyArray<OnicodeSessionSkill>,
  driver: string,
) {
  const mentioned = mentionedSkills(text, skills, driver);
  if (mentioned.length === 0) return text;
  const fs = yield* FileSystem.FileSystem;
  const files = new Map<OnicodeSessionSkill, string>();
  const read = yield* Effect.forEach(mentioned, (skill) =>
    skillEntryName(skill.directory).pipe(
      Effect.flatMap((name) => {
        const file = `${skill.directory}/${name}`;
        files.set(skill, file);
        return fs.readFileString(file);
      }),
      Effect.map((body) => [{ skill, body }]),
      Effect.orElseSucceed(() => []),
    ),
  );
  return `${text}${skillBlocks(read.flat(), (skill) => files.get(skill) ?? `${skill.directory}/SKILL.md`)}`;
});
