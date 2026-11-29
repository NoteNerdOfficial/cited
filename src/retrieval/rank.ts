/**
 * Finds the notes most likely to answer a question before Claude starts
 * searching, so it can often answer in one turn instead of several
 * grep -> read round trips. Pure (no Obsidian import): main.ts feeds it
 * note text and metadata from the vault API.
 */

export interface NoteForRanking {
  /** Vault-relative path. */
  path: string;
  content: string;
  headings: string[];
  tags: string[];
}

export interface PrefetchedNote {
  path: string;
  /** What Claude is given: the whole note, or its most relevant passages
   *  joined by PASSAGE_SEPARATOR when the note is long. Citations from this
   *  note are checked against exactly this text. */
  text: string;
  /** True when `text` is only part of the note. */
  partial: boolean;
}

export interface RankOptions {
  maxNotes: number;
  /** Across all notes. */
  maxTotalChars: number;
  /** One note's share; longer notes are cut down to their best passages. */
  maxNoteChars: number;
}

export const DEFAULT_RANK_OPTIONS: RankOptions = { maxNotes: 5, maxTotalChars: 30_000, maxNoteChars: 12_000 };

export const PASSAGE_SEPARATOR = "\n[…]\n";

const STOPWORDS = new Set(
  (
    "the and for are but not you your yours with what when where which who whom why how this that these those there their them they then than " +
    "was were has have had does did done its into from about over under again more most some such only own same very can will just should could would " +
    "our ours out off all any both each few other also been being here her hers his him she shes himself herself itself myself yourself " +
    "tell show give find say said says make made know think want need like get got use used using please vault note notes"
  ).split(" ")
);

/** Lowercased words of 3+ letters, minus stopwords, with a light suffix
 *  strip ("tomatoes" -> "tomato", "buying" -> "buy"); matching is by word
 *  prefix, so the stem still finds every inflection. */
export function questionTerms(question: string): string[] {
  const words = question.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const terms = new Set<string>();
  for (const word of words) {
    if (word.length < 3 || STOPWORDS.has(word)) continue;
    terms.add(stem(word));
  }
  return [...terms];
}

function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return word.slice(0, -3) + "y";
  if (word.length > 4 && word.endsWith("es")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  return word;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Words starting with the term, so a stem matches its inflections. */
function termPattern(term: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(term)}`, "giu");
}

function countMatches(text: string, pattern: RegExp): number {
  pattern.lastIndex = 0;
  let count = 0;
  while (pattern.exec(text)) count++;
  return count;
}

interface Scored {
  note: NoteForRanking;
  score: number;
}

/** BM25-style score over note body, plus boosts for the term appearing in
 *  the note's name, headings or tags. */
export function rankNotes(notes: NoteForRanking[], terms: string[]): Scored[] {
  if (terms.length === 0 || notes.length === 0) return [];
  const patterns = terms.map(termPattern);
  const avgLength = notes.reduce((sum, n) => sum + n.content.length, 0) / notes.length || 1;

  const perNote = notes.map((note) => {
    const name = note.path.toLowerCase();
    const headings = note.headings.join("\n");
    const tags = note.tags.join(" ");
    return patterns.map((pattern) => ({
      tf: countMatches(note.content, pattern),
      inName: countMatches(name, pattern) > 0,
      inHeading: countMatches(headings, pattern) > 0,
      inTag: countMatches(tags, pattern) > 0,
    }));
  });

  const docFreq = terms.map((_, i) => perNote.filter((hits) => hits[i]!.tf > 0 || hits[i]!.inName).length);
  const k1 = 1.2;
  const b = 0.75;

  const scored: Scored[] = notes.map((note, n) => {
    const lengthNorm = 1 - b + (b * note.content.length) / avgLength;
    let score = 0;
    perNote[n]!.forEach((hit, i) => {
      const idf = Math.log(1 + (notes.length - docFreq[i]! + 0.5) / (docFreq[i]! + 0.5));
      const body = (hit.tf * (k1 + 1)) / (hit.tf + k1 * lengthNorm);
      score += idf * (body + (hit.inName ? 3 : 0) + (hit.inHeading ? 1.5 : 0) + (hit.inTag ? 1.5 : 0));
    });
    return { note, score };
  });

  return scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score);
}

/** The note's text cut down to `maxChars`: whole if it fits, else windows
 *  of lines around term matches, best windows first, shown in document
 *  order. */
export function selectPassages(content: string, terms: string[], maxChars: number): { text: string; partial: boolean } {
  if (content.length <= maxChars) return { text: content, partial: false };

  const lines = content.split("\n");
  const patterns = terms.map(termPattern);
  const radius = 4;
  const windows: Array<{ from: number; to: number; score: number }> = [];
  lines.forEach((line, i) => {
    const hits = patterns.reduce((sum, p) => sum + (countMatches(line, p) > 0 ? 1 : 0), 0);
    if (hits === 0) return;
    windows.push({ from: Math.max(0, i - radius), to: Math.min(lines.length - 1, i + radius), score: hits });
  });

  // Merge overlapping windows, adding up their scores.
  windows.sort((a, b) => a.from - b.from);
  const merged: typeof windows = [];
  for (const w of windows) {
    const last = merged[merged.length - 1];
    if (last && w.from <= last.to + 1) {
      last.to = Math.max(last.to, w.to);
      last.score += w.score;
    } else {
      merged.push({ ...w });
    }
  }

  const chosen: typeof merged = [];
  let used = 0;
  for (const w of [...merged].sort((a, b) => b.score - a.score)) {
    const size = lines.slice(w.from, w.to + 1).join("\n").length + PASSAGE_SEPARATOR.length;
    if (used + size > maxChars) continue;
    chosen.push(w);
    used += size;
  }
  if (chosen.length === 0) return { text: content.slice(0, maxChars), partial: true };

  chosen.sort((a, b) => a.from - b.from);
  return { text: chosen.map((w) => lines.slice(w.from, w.to + 1).join("\n")).join(PASSAGE_SEPARATOR), partial: true };
}

/** The notes to hand Claude up front: the best matches, skipping weak ones
 *  (under a quarter of the top score), within the size budget. */
export function pickNotes(notes: NoteForRanking[], question: string, options: RankOptions = DEFAULT_RANK_OPTIONS): PrefetchedNote[] {
  const terms = questionTerms(question);
  const ranked = rankNotes(notes, terms);
  const top = ranked[0]?.score ?? 0;
  const picked: PrefetchedNote[] = [];
  let used = 0;
  for (const { note, score } of ranked) {
    if (picked.length >= options.maxNotes) break;
    if (score < top * 0.25) break;
    const budget = Math.min(options.maxNoteChars, options.maxTotalChars - used);
    if (budget < 500) break;
    const { text, partial } = selectPassages(note.content, terms, budget);
    picked.push({ path: note.path, text, partial });
    used += text.length;
  }
  return picked;
}
