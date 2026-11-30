import { ONI_MARK_WIDTH, oniLockupWidth, type OniWordmarkText } from "@onicode/shared/oniMark";

export interface BrandTitleForm {
  /** The wordmark beside the oni; null shows the oni alone. */
  readonly text: OniWordmarkText | null;
  readonly stage: boolean;
}

/**
 * The fullest title that fits `available` points: "onicode" first, and when the row is short the
 * word gives way before the stage badge does, down to the oni alone.
 */
export function pickBrandTitleForm(input: {
  readonly available: number;
  /** Points per cell of the lockup. */
  readonly unit: number;
  /** The stage badge's width with the gap before it, or null on a build that has none. */
  readonly stageWidth: number | null;
}): BrandTitleForm {
  const stage = input.stageWidth !== null;
  const candidates: BrandTitleForm[] = [
    { text: "onicode", stage },
    ...(stage ? [{ text: "oni", stage } as const] : []),
    { text: "oni", stage: false },
    { text: null, stage: false },
  ];
  const width = (form: BrandTitleForm) =>
    (form.text ? oniLockupWidth(form.text) : ONI_MARK_WIDTH) * input.unit +
    (form.stage ? (input.stageWidth ?? 0) : 0);
  return candidates.find((form) => width(form) <= input.available) ?? candidates.at(-1)!;
}
