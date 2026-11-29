/**
 * Loose text matching: finds a passage inside a larger text even when the
 * two differ only in whitespace (line breaks, runs of spaces, non-breaking
 * spaces), curly vs. straight quotes, or dash style. Models routinely
 * re-flow a quote onto one line or swap ’ for ', which should not turn a
 * genuine quote into "not found". Offsets returned are always into the
 * original, un-normalized text, so callers can slice or highlight it.
 */

const EQUIVALENTS: Record<string, string> = {
  "‘": "'",
  "’": "'",
  "‚": "'",
  "‛": "'",
  "′": "'",
  "“": '"',
  "”": '"',
  "„": '"',
  "‟": '"',
  "″": '"',
  "–": "-",
  "—": "-",
  "−": "-",
  "…": "...",
};

export interface NormalizedText {
  text: string;
  /** map[i] is the index in the original text of normalized char i. */
  map: number[];
}

/** Collapses every whitespace run to one space (dropping leading and
 *  trailing whitespace) and folds quote/dash variants to plain ASCII. */
export function normalizeForMatch(raw: string): NormalizedText {
  let text = "";
  const map: number[] = [];
  let pendingSpace = -1;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (/\s/.test(ch)) {
      if (text.length > 0 && pendingSpace < 0) pendingSpace = i;
      continue;
    }
    if (pendingSpace >= 0) {
      text += " ";
      map.push(pendingSpace);
      pendingSpace = -1;
    }
    const folded = EQUIVALENTS[ch] ?? ch;
    for (let k = 0; k < folded.length; k++) {
      text += folded[k];
      map.push(i);
    }
  }
  return { text, map };
}

export interface TextRange {
  from: number;
  to: number;
}

/** Where `needle` occurs in `haystack` at or after `fromIndex`: exactly if
 *  possible, else loosely (see normalizeForMatch). Null when it doesn't. */
export function looseIndexOf(haystack: string, needle: string, fromIndex = 0): TextRange | null {
  if (!needle) return null;
  const exact = haystack.indexOf(needle, fromIndex);
  if (exact !== -1) return { from: exact, to: exact + needle.length };

  const h = normalizeForMatch(haystack);
  const n = normalizeForMatch(needle).text;
  if (!n) return null;
  let start = 0;
  while (start < h.map.length && h.map[start]! < fromIndex) start++;
  const index = h.text.indexOf(n, start);
  if (index === -1) return null;
  const from = h.map[index]!;
  const to = h.map[index + n.length - 1]! + 1;
  return { from, to };
}
