import { Citation, CitedAnswer, Claim } from "../model";
import { stripMarkdown } from "../util/stripMarkdown";
import { looseIndexOf, TextRange } from "../util/textMatch";

export interface ClaimSpan {
  claim: Claim;
  /** Offsets into the text that was searched (see findClaimSpans). */
  start: number;
  end: number;
}

/**
 * Locates each claim's text inside `text` (the answer: raw markdown for
 * export, or the rendered plain text for the chat panel). The prompt asks
 * for every claim to be an exact substring of the answer, but models slip:
 * a claim may carry markdown the rendered text no longer has, differ in
 * whitespace or quote style, or be listed out of answer order. So each
 * claim is tried as is, then with its markdown stripped, loosely matched,
 * first after the previous claim and then from the start. A claim that
 * still can't be found is skipped: it shows in the sources panel, just
 * without a place in the answer. Returned in answer order.
 */
export function findClaimSpans(text: string, claims: Claim[]): ClaimSpan[] {
  const spans: ClaimSpan[] = [];
  let searchFrom = 0;
  for (const claim of claims) {
    const raw = claim.text.trim();
    if (!raw) continue;
    const stripped = stripMarkdown(raw);
    const needles = stripped && stripped !== raw ? [raw, stripped] : [raw];
    let found: TextRange | null = null;
    for (const from of [searchFrom, 0]) {
      for (const needle of needles) {
        found = looseIndexOf(text, needle, from);
        if (found) break;
      }
      if (found) break;
    }
    if (!found) continue;
    spans.push({ claim, start: found.from, end: found.to });
    if (found.from >= searchFrom) searchFrom = found.to;
  }
  return spans.sort((a, b) => a.start - b.start);
}

const numberCache = new WeakMap<CitedAnswer, Map<string, number>>();

/** Each claim's number, 1..n, in the order the claims appear in the answer
 *  (claims that can't be placed come last). The same numbers are used by
 *  the chat markers, the sources panel and exported footnotes. */
export function claimNumbers(turn: CitedAnswer): Map<string, number> {
  const cached = numberCache.get(turn);
  if (cached) return cached;
  const placed = findClaimSpans(stripMarkdown(turn.answer), turn.claims).map((s) => s.claim.id);
  const order = [...new Set(placed)];
  for (const claim of turn.claims) if (!order.includes(claim.id)) order.push(claim.id);
  const numbers = new Map(order.map((id, i) => [id, i + 1]));
  numberCache.set(turn, numbers);
  return numbers;
}

/**
 * The answer with a footnote reference after each claim, plus a trailing
 * "Sources" section with one footnote definition per claim. `label` turns
 * a claim number into its footnote label (plain numbers for a new note,
 * prefixed ones when inserting into an existing note so they can't clash
 * with its own footnotes); `cite` renders one citation's source line.
 */
export function buildFootnotedMarkdown(
  answer: string,
  spans: ClaimSpan[],
  numbers: Map<string, number>,
  cite: (citation: Citation) => string,
  label: (n: number) => string = String
): string {
  const placed = spans.filter((span) => numbers.has(span.claim.id));
  // After any emphasis the claim closes ("**Point.**"), not inside it.
  const insertAt = (end: number) => end + (/^[*_=~]+/.exec(answer.slice(end))?.[0].length ?? 0);
  let body = answer;
  for (const span of [...placed].sort((a, b) => insertAt(b.end) - insertAt(a.end))) {
    const at = insertAt(span.end);
    body = `${body.slice(0, at)}[^${label(numbers.get(span.claim.id)!)}]${body.slice(at)}`;
  }

  const definitions = [...placed]
    .sort((a, b) => numbers.get(a.claim.id)! - numbers.get(b.claim.id)!)
    .map((span) => `[^${label(numbers.get(span.claim.id)!)}]: ${span.claim.citations.map(cite).join("; ")}`);

  return definitions.length > 0 ? `${body}\n\n## Sources\n\n${definitions.join("\n")}\n` : body;
}

/** One citation as a footnote line: link, excerpt, and how it was checked. */
export function citationLine(citation: Citation, link: string): string {
  const excerpt = citation.excerpt.replace(/\s+/g, " ").trim();
  return `${link} — "${excerpt}" (${citationKindLabel(citation)})`;
}

export type CitationKind = "quoted" | "paraphrased" | "inferred" | "unlocated" | "quote not found";

/** How a citation checked out, weakest last:
 *  - quoted: the claim shares the words of a passage found in the note
 *  - paraphrased: the claim says what a passage found in the note says
 *  - inferred: the claim is drawn from a passage found in the note, which
 *    supports it without stating it
 *  - unlocated: the passage it draws on couldn't be found
 *  - quote not found: called a quote, but it isn't in what Claude read */
export function citationKind(citation: Citation): CitationKind {
  if (citation.demoted) return "quote not found";
  if (!citation.verified) return "unlocated";
  if (citation.relation) return citation.relation;
  // Saved before relations: "inferred" covered paraphrase and synthesis
  // alike, so it keeps the weaker of the two.
  return citation.type === "quote" ? "quoted" : "inferred";
}

export const KIND_ORDER: CitationKind[] = ["quoted", "paraphrased", "inferred", "unlocated", "quote not found"];

/** The weakest kind among `citations`: what a claim's support amounts to. */
export function weakestKind(citations: Citation[]): CitationKind {
  let weakest = 0;
  for (const c of citations) weakest = Math.max(weakest, KIND_ORDER.indexOf(citationKind(c)));
  return KIND_ORDER[weakest]!;
}

export type ClaimStrength = "strong" | "moderate" | "weak";

/** How well a claim is backed, by its weakest citation: the note says it
 *  (quoted or paraphrased), the note supports it (inferred from a passage
 *  that was found), or it rests on a passage that couldn't be found. */
export function claimStrength(citations: Citation[]): ClaimStrength {
  const kind = weakestKind(citations);
  if (kind === "quoted" || kind === "paraphrased") return "strong";
  return kind === "inferred" ? "moderate" : "weak";
}

export function citationKindLabel(citation: Citation): string {
  return citationKind(citation);
}

/** Sentences of `text` worth counting: at least 20 characters, so headings
 *  and list labels ("What's working well") don't count against coverage. */
export function sentenceRanges(text: string): TextRange[] {
  const ranges: TextRange[] = [];
  const pattern = /[^.!?\n]+(?:[.!?]+|$)/gm;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(text))) {
    if (m[0].trim().length >= 20) ranges.push({ from: m.index, to: m.index + m[0].length });
  }
  return ranges;
}

/** Sentences that do and don't overlap a sourced claim. */
export function sentenceCoverageRanges(
  text: string,
  spans: Array<{ start: number; end: number }>
): { covered: TextRange[]; uncovered: TextRange[] } {
  const covered: TextRange[] = [];
  const uncovered: TextRange[] = [];
  for (const s of sentenceRanges(text)) {
    (spans.some((span) => span.start < s.to && span.end > s.from) ? covered : uncovered).push(s);
  }
  return { covered, uncovered };
}

/** How many of the answer's sentences overlap a sourced claim. */
export function sentenceCoverage(text: string, spans: Array<{ start: number; end: number }>): { covered: number; total: number } {
  const { covered, uncovered } = sentenceCoverageRanges(text, spans);
  return { covered: covered.length, total: covered.length + uncovered.length };
}

export type CitationTally = Record<"quoted" | "paraphrased" | "inferred" | "unlocated" | "notFound", number> & { files: number };

export function tallyCitations(turn: CitedAnswer): CitationTally {
  const citations = turn.claims.flatMap((c) => c.citations);
  const count = (kind: CitationKind) => citations.filter((c) => citationKind(c) === kind).length;
  return {
    quoted: count("quoted"),
    paraphrased: count("paraphrased"),
    inferred: count("inferred"),
    unlocated: count("unlocated"),
    notFound: count("quote not found"),
    files: new Set(citations.map((c) => c.file)).size,
  };
}
