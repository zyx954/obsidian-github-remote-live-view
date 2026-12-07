export interface OutlineHeadingPosition {
  line: number;
  top: number;
}

export interface ParsedOutlineHeading {
  line: number;
  level: number;
  text: string;
}

export interface RenderedOutlineHeading {
  level: number;
  text: string;
  top: number;
}

function normalizeHeadingText(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
    .replace(/\[\[([^\]]+)\]\]/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[`*_~]/g, "")
    .replace(/\s+#+\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Matches rendered headings to source headings without trusting index parity. */
export function matchRenderedHeadingPositions(
  parsed: ParsedOutlineHeading[],
  rendered: RenderedOutlineHeading[]
): OutlineHeadingPosition[] {
  const positions: OutlineHeadingPosition[] = [];
  let parsedIndex = 0;

  rendered.forEach((heading) => {
    const renderedText = normalizeHeadingText(heading.text);
    for (let index = parsedIndex; index < parsed.length; index++) {
      const candidate = parsed[index];
      if (
        candidate.level === heading.level &&
        normalizeHeadingText(candidate.text) === renderedText
      ) {
        positions.push({ line: candidate.line, top: heading.top });
        parsedIndex = index + 1;
        break;
      }
    }
  });

  return positions;
}

/**
 * Returns the last heading at or above the viewport threshold. Before the
 * first heading reaches the threshold, the first heading remains current.
 */
export function findActiveHeadingLine(
  headings: OutlineHeadingPosition[],
  threshold: number
): number | null {
  if (headings.length === 0) return null;

  let activeLine = headings[0].line;
  for (const heading of headings) {
    if (heading.top > threshold) break;
    activeLine = heading.line;
  }
  return activeLine;
}
