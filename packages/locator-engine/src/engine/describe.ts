import type { Step, StepsExpr, TextMatch } from "../expression.ts";

const text = (m: TextMatch) => ("s" in m ? JSON.stringify(m.s) : `/${m.re}/${m.flags}`);

const options = (entries: ReadonlyArray<readonly [string, unknown]>) => {
  const present = entries.filter(([, value]) => value !== undefined);
  if (present.length === 0) return "";
  return `, { ${present
    .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`)
    .join(", ")} }`;
};

const BUILDER = {
  text: "getByText",
  label: "getByLabel",
  placeholder: "getByPlaceholder",
  altText: "getByAltText",
  title: "getByTitle",
  testId: "getByTestId",
} as const;

const describeStep = (step: Step<StepsExpr>): string => {
  switch (step.k) {
    case "role":
      return `getByRole(${JSON.stringify(step.role)}${options([
        ["name", step.name === undefined ? undefined : text(step.name)],
        ["exact", step.exact],
        ["checked", step.checked],
        ["disabled", step.disabled],
        ["expanded", step.expanded],
        ["selected", step.selected],
        ["pressed", step.pressed],
        ["level", step.level],
        ["includeHidden", step.includeHidden],
      ])})`;
    case "css":
      return `locator(${JSON.stringify(step.selector)})`;
    case "filter":
      return `filter({ ${[
        step.hasText === undefined ? undefined : `hasText: ${text(step.hasText)}`,
        step.hasNotText === undefined ? undefined : `hasNotText: ${text(step.hasNotText)}`,
        step.has === undefined ? undefined : `has: ${describeExpr(step.has)}`,
        step.hasNot === undefined ? undefined : `hasNot: ${describeExpr(step.hasNot)}`,
        step.visible === undefined ? undefined : `visible: ${step.visible}`,
      ]
        .filter((part) => part !== undefined)
        .join(", ")} })`;
    case "nth":
      return step.n === 0 ? "first()" : step.n === -1 ? "last()" : `nth(${step.n})`;
    case "or":
    case "and":
      return `${step.k}(${describeExpr(step.other)})`;
    case "frame":
      return "contentFrame()";
    default:
      return `${BUILDER[step.k]}(${text(step.m)}${options([["exact", step.exact]])})`;
  }
};

/** A locator as the script wrote it, e.g. `getByRole("button", { name: "Save" }).first()`. */
export const describeExpr = (expr: StepsExpr): string => expr.steps.map(describeStep).join(".");
