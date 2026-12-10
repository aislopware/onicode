import * as Result from "effect/Result";

import { parseBlockClassesStrict } from "../page/intercept.ts";
import { ObuWorkerError } from "../rpc/errors.ts";
import type { SeeArgs, StateOp, VisionArgs, VisionFormat } from "../rpc/schemas.ts";

export interface ParsedVisionSize {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
}

const badArg = (message: string): ObuWorkerError =>
  new ObuWorkerError({
    code: "BAD_ARGUMENT",
    message,
    dispatched: "no",
  });

const SIZE_PATTERN = /^(\d+)x(\d+)(?:@(\d+(?:\.\d+)?))?$/i;
const MAX_VISION_SIDE = 16_384;
const MAX_VISION_PIXELS = 40_000_000;

export const parseVisionSize = (raw: string): Result.Result<ParsedVisionSize, ObuWorkerError> => {
  const match = SIZE_PATTERN.exec(raw.trim());
  if (match === null) {
    return Result.fail(badArg(`invalid vision size '${raw}'; expected WxH or WxH@scale`));
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  const scale = match[3] === undefined ? 1 : Number(match[3]);
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 16 ||
    width > 8_192 ||
    height < 16 ||
    height > 8_192
  ) {
    return Result.fail(badArg("vision size width and height must be between 16 and 8192"));
  }
  if (!Number.isFinite(scale) || scale < 0.25 || scale > 4) {
    return Result.fail(badArg("vision size scale must be between 0.25 and 4"));
  }
  const outW = Math.round(width * scale);
  const outH = Math.round(height * scale);
  if (outW > MAX_VISION_SIDE || outH > MAX_VISION_SIDE || outW * outH > MAX_VISION_PIXELS) {
    return Result.fail(
      badArg("vision size exceeds maximum output dimensions (16384 px per side, 40 MP total)"),
    );
  }
  return Result.succeed({ width, height, scale });
};

export const validateSeeArgs = (args: SeeArgs): Result.Result<void, ObuWorkerError> => {
  let readKinds = 0;
  if (args.artifact !== undefined) readKinds += 1;
  if (args.changes === true) readKinds += 1;
  if (args.logs !== undefined) readKinds += 1;
  if (args.extract !== undefined) readKinds += 1;
  if (args.find !== undefined) readKinds += 1;
  if (args.mode === "content" || args.mode === "outline") readKinds += 1;

  if (readKinds > 1) {
    return Result.fail(
      badArg(
        "see accepts only one read kind per call (artifact, changes, logs, extract, find, or mode=content|outline)",
      ),
    );
  }

  if (
    args.format === "json" &&
    args.extract === undefined &&
    args.artifact === undefined &&
    args.logs === undefined &&
    args.find === undefined &&
    args.changes !== true
  ) {
    return Result.fail(
      badArg("format=json is only supported with extract, artifact, logs, find, or changes"),
    );
  }

  if (args.sort !== undefined && args.extract !== "auto") {
    return Result.fail(badArg("sort requires extract=auto"));
  }
  if (args.items === true && args.artifact === undefined) {
    return Result.fail(badArg("items=true requires artifact"));
  }
  if (args.preview === true && args.extract !== "auto") {
    return Result.fail(badArg("preview=true requires extract=auto"));
  }
  if (args.extract === "json") {
    if (args.template === undefined || Object.keys(args.template).length === 0) {
      return Result.fail(badArg("extract=json requires a non-empty template object"));
    }
  }
  return Result.succeed(undefined);
};

export const validateVisionArgs = (
  args: VisionArgs,
  _format: VisionFormat,
): Result.Result<ParsedVisionSize | undefined, ObuWorkerError> => {
  if (args.full === true && (args.ref !== undefined || args.selector !== undefined)) {
    return Result.fail(badArg("vision full=true cannot be combined with ref or selector"));
  }
  if (args.ref !== undefined && args.selector !== undefined) {
    return Result.fail(badArg("vision cannot combine ref and selector"));
  }
  if (args.size !== undefined) {
    return parseVisionSize(args.size);
  }
  return Result.succeed(undefined);
};

export const parseStateBlockSpec = (spec: string): Result.Result<number, ObuWorkerError> => {
  const trimmed = spec.trim().toLowerCase();
  if (trimmed === "" || trimmed === "none" || trimmed === "off") {
    return Result.succeed(0);
  }
  const parsed = parseBlockClassesStrict(spec);
  if (!parsed.ok) {
    return Result.fail(
      badArg(
        `unknown block class '${parsed.unknown}'; expected images, fonts, media, trackers, all, none, or off`,
      ),
    );
  }
  return Result.succeed(parsed.mask);
};

export const validateStateOp = (op: StateOp): Result.Result<void, ObuWorkerError> => {
  if (op.op === "block" && op.classes !== undefined) {
    const parsed = parseStateBlockSpec(op.classes);
    if (Result.isFailure(parsed)) return Result.fail(parsed.failure);
  }
  if (
    (op.op === "set-ls" || op.op === "set-ss" || op.op === "rm-ls" || op.op === "rm-ss") &&
    op.name.length === 0
  ) {
    return Result.fail(badArg(`${op.op} requires a non-empty name`));
  }
  return Result.succeed(undefined);
};

export const validateEvaluateJs = (js: string): Result.Result<string, ObuWorkerError> => {
  const trimmed = js.trim();
  if (trimmed.length === 0) {
    return Result.fail(badArg("evaluate requires non-empty js code"));
  }
  return Result.succeed(trimmed);
};
