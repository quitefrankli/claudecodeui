/** A title laid out for a circle of radius 1; multiply everything by the real radius. */
export type CircleLabel = { fontSize: number; lines: Array<{ text: string; y: number }> };

const LINE_HEIGHT = 1.15;
/** The part of the radius text may reach, which leaves a margin to the edge. */
const USABLE_RADIUS = 0.92;
// Largest first. Below the last one a title is cut off rather than made smaller.
const FONT_SIZES = [0.42, 0.36, 0.31, 0.27, 0.24];

/** Fills lines from the top; returns what was placed and whether everything fitted. */
function fillLines(words: string[], widths: number[], measure: (text: string) => number) {
  const lines: string[] = [];
  let next = 0;
  for (const width of widths) {
    let line = '';
    while (next < words.length) {
      const candidate = line ? `${line} ${words[next]}` : words[next];
      if (measure(candidate) > width) {
        break;
      }
      line = candidate;
      next += 1;
    }
    lines.push(line);
  }
  return { lines, isComplete: next === words.length, rest: words.slice(next).join(' ') };
}

function truncate(text: string, width: number, measure: (text: string) => number): string {
  let end = text.length;
  while (end > 1 && measure(`${text.slice(0, end).trimEnd()}…`) > width) {
    end -= 1;
  }
  return `${text.slice(0, end).trimEnd()}…`;
}

/**
 * Used by the map graph for the smallest text it may draw: the nearest step at
 * or above `fontSize`, so that zooming does not lay out every title anew each
 * frame. Null when even the largest would be too small.
 */
export function getFontStep(fontSize: number): number | null {
  return [...FONT_SIZES].reverse().find((step) => step >= fontSize) ?? null;
}

/**
 * Used by the map graph to write a title inside its bubble: the largest text
 * that fits, wrapped to the circle's width at each line. `measure` gives a
 * text's width at font size 1. A title that does not fit at `minFontSize` is cut.
 */
export function layoutCircleLabel(
  title: string,
  measure: (text: string) => number,
  minFontSize = FONT_SIZES[FONT_SIZES.length - 1],
): CircleLabel {
  const words = title.trim().split(/\s+/);
  const getRows = (count: number, fontSize: number) => {
    const height = fontSize * LINE_HEIGHT;
    const ys = Array.from({ length: count }, (_, index) => (index - (count - 1) / 2) * height);
    // The corner furthest from the middle decides how wide a line can be.
    const widths = ys.map((y) => 2 * Math.sqrt(Math.max(0, USABLE_RADIUS ** 2 - (Math.abs(y) + fontSize / 2) ** 2)));
    return { ys, widths };
  };

  for (const fontSize of FONT_SIZES.filter((step) => step >= minFontSize)) {
    const measureAtSize = (text: string) => measure(text) * fontSize;
    const maxLines = Math.floor((2 * USABLE_RADIUS) / (fontSize * LINE_HEIGHT));
    for (let count = 1; count <= maxLines; count += 1) {
      const { ys, widths } = getRows(count, fontSize);
      const { lines, isComplete } = fillLines(words, widths, measureAtSize);
      if (isComplete && lines.every(Boolean)) {
        return { fontSize, lines: lines.map((text, index) => ({ text, y: ys[index] })) };
      }
    }
  }

  // Fewer lines are wider but hold less: keep the attempt that shows most of
  // the title, and cut inside a word only when every attempt has to.
  const measureAtSize = (text: string) => measure(text) * minFontSize;
  const maxLines = Math.floor((2 * USABLE_RADIUS) / (minFontSize * LINE_HEIGHT));
  let best: { score: number; lines: CircleLabel['lines'] } = { score: -Infinity, lines: [] };
  for (let count = 1; count <= maxLines; count += 1) {
    const { ys, widths } = getRows(count, minFontSize);
    const { lines, rest } = fillLines(words, widths.slice(0, -1), measureAtSize);
    if (lines.some((line) => !line)) {
      continue;
    }
    const last = measureAtSize(rest) <= widths[count - 1] ? rest : truncate(rest, widths[count - 1], measureAtSize);
    const shown = [...lines, last].filter(Boolean);
    const score = shown.join(' ').length;
    if (score > best.score) {
      best = { score, lines: shown.map((text, index) => ({ text, y: ys[index] })) };
    }
  }
  return { fontSize: minFontSize, lines: best.lines };
}
