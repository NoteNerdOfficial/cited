/** Where a passage's context starts and ends: up to `context` characters
 *  on each side of from..to, but never reaching back past a `---` line
 *  (the end of the note's properties block, or a horizontal rule), so a
 *  passage near the top of a note doesn't show its raw YAML. */
export function excerptWindow(text: string, from: number, to: number, context: number): { start: number; end: number } {
  let start = Math.max(0, from - context);
  const before = text.slice(start, from);
  const rule = /(?:^|\n)---[ \t]*(?:\n|$)/g;
  let m: RegExpExecArray | null;
  let cut = -1;
  while ((m = rule.exec(before))) cut = m.index + m[0].length;
  if (cut !== -1) start += cut;
  // Don't open on blank lines.
  while (start < from && /\s/.test(text[start]!)) start++;
  return { start, end: Math.min(text.length, to + context) };
}
