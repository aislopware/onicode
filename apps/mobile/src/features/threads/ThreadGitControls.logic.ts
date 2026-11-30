import { graphemeCeil, graphemeFloor } from "@onicode/shared/String";

function truncateMiddle(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }

  const headLength = Math.ceil((maxLength - 1) / 2);
  const tailStart = value.length - Math.floor((maxLength - 1) / 2);
  // Never cut a character apart: surrogate pairs, combining marks, flags, ZWJ emoji.
  const headEnd = graphemeFloor(value, headLength);
  const tailFrom = graphemeCeil(value, tailStart);
  return `${value.slice(0, headEnd)}…${value.slice(tailFrom)}`;
}

export function compactMenuBranchLabel(branch: string): string {
  return truncateMiddle(branch, 24);
}
