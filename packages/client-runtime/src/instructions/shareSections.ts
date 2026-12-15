export interface ParsedInstructionSection {
  readonly id: string;
  readonly heading: string;
  readonly content: string;
  readonly isPreamble: boolean;
  readonly machineSpecificReasons: ReadonlyArray<string>;
  readonly defaultSelected: boolean;
}

export interface InstructionSectionLabels {
  readonly introduction?: string;
  readonly untitled?: string;
}

const MACHINE_SPECIFIC_CHECKS: ReadonlyArray<{
  readonly reason: string;
  readonly pattern: RegExp;
}> = [
  {
    reason: "hostname",
    pattern: /\b(?:Host:|hostname\b|localhost\b|[a-z0-9-]+\.(?:local|ts\.net)\b)/i,
  },
  {
    reason: "IP address",
    pattern:
      /(?:\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:^|[\s(])(?:fe80::|::1\b|[0-9a-f]{1,4}:[0-9a-f]{1,4}:))/im,
  },
  { reason: "ssh", pattern: /\bssh(?:-|\s|$)|~\/\.ssh\b/i },
  {
    reason: "local path",
    pattern: /(?:\/Users\/|\/home\/|[A-Za-z]:\\|~\/|\/opt\/homebrew\/|\/Volumes\/)/,
  },
];

function detectMachineSpecificMarkers(text: string): ReadonlyArray<string> {
  const reasons: string[] = [];
  for (const check of MACHINE_SPECIFIC_CHECKS) {
    if (check.pattern.test(text)) {
      reasons.push(check.reason);
    }
  }
  return reasons;
}

/**
 * Splits a Markdown instruction document into sections by `## ` headings, auto-unticking
 * sections that mention machine-specific hostnames, IPs, `ssh`, or local filesystem paths.
 */
export function parseInstructionSections(
  markdown: string,
  labels?: InstructionSectionLabels,
): ReadonlyArray<ParsedInstructionSection> {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (normalized.trim().length === 0) return [];

  const introLabel = labels?.introduction ?? "Introduction";
  const untitledLabel = labels?.untitled ?? "Untitled section";
  const lines = normalized.split("\n");
  const rawSections: Array<{
    readonly heading: string;
    readonly isPreamble: boolean;
    readonly lines: string[];
  }> = [];

  let current: {
    readonly heading: string;
    readonly isPreamble: boolean;
    readonly lines: string[];
  } | null = null;
  let openFence: { readonly char: "`" | "~"; readonly length: number } | null = null;

  for (const line of lines) {
    const trimmedStart = line.trimStart();
    if (openFence === null) {
      const fenceOpen = /^(`{3,}|~{3,})/.exec(trimmedStart);
      if (fenceOpen !== null) {
        const marker = fenceOpen[1]!;
        const rest = trimmedStart.slice(marker.length);
        // Backtick info strings cannot contain backticks per CommonMark.
        if (marker[0] !== "`" || !rest.includes("`")) {
          openFence = { char: marker[0] as "`" | "~", length: marker.length };
        }
      }
    } else {
      const fenceClose = new RegExp(`^${openFence.char}{${openFence.length},}[ \\t]*$`);
      if (fenceClose.test(trimmedStart)) {
        openFence = null;
      }
    }

    if (openFence === null && /^##\s+/.test(line)) {
      if (current !== null && current.lines.join("\n").trim().length > 0) {
        rawSections.push(current);
      }
      const heading = line.replace(/^##\s+/, "").trim();
      current = {
        heading: heading || untitledLabel,
        isPreamble: false,
        lines: [line],
      };
      continue;
    }
    if (current === null) {
      current = { heading: introLabel, isPreamble: true, lines: [line] };
    } else {
      current.lines.push(line);
    }
  }
  if (current !== null && current.lines.join("\n").trim().length > 0) {
    rawSections.push(current);
  }

  return rawSections.map((section, index) => {
    const content = section.lines.join("\n").trim();
    const reasons = detectMachineSpecificMarkers(content);
    return {
      id: `section-${index}`,
      heading: section.heading,
      content,
      isPreamble: section.isPreamble,
      machineSpecificReasons: reasons,
      defaultSelected: reasons.length === 0,
    };
  });
}

/** Moves selected sections from local instructions into shared instructions without duplicating text. */
export function splitInstructionsBySelection(input: {
  readonly sections: ReadonlyArray<ParsedInstructionSection>;
  readonly selectedIds: ReadonlySet<string>;
  readonly existingSharedText: string;
}): {
  readonly nextSharedText: string;
  readonly nextLocalText: string;
  readonly movedCount: number;
} {
  const moved: string[] = [];
  const keptLocal: string[] = [];

  for (const section of input.sections) {
    if (input.selectedIds.has(section.id)) {
      moved.push(section.content);
    } else {
      keptLocal.push(section.content);
    }
  }

  const trimmedShared = input.existingSharedText.trim();
  const movedBody = moved.join("\n\n").trim();
  const nextSharedText =
    trimmedShared.length === 0
      ? movedBody
      : movedBody.length === 0
        ? trimmedShared
        : `${trimmedShared}\n\n${movedBody}`;

  return {
    nextSharedText,
    nextLocalText: keptLocal.join("\n\n").trim(),
    movedCount: moved.length,
  };
}
