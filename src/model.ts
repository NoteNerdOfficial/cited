export type CitationType = "quote" | "inferred";

/** How a claim relates to its cited passage: repeats its words, says the
 *  same thing in other words, or draws a conclusion the passage supports
 *  without stating it. */
export type ClaimRelation = "quoted" | "paraphrased" | "inferred";

export interface Citation {
  /** Unique across all conversations (prefixed with the turn's id). */
  id: string;
  /** Vault-relative path. */
  file: string;
  /** "quote" when Claude said the claim quotes the passage. On citations
   *  saved before `relation` existed, "quote" meant the excerpt was
   *  verbatim and "inferred" a paraphrase or synthesis. */
  type: CitationType;
  /** How the claim relates to the passage. "quoted" is confirmed by the
   *  app (the claim and the excerpt share the words); "paraphrased" vs.
   *  "inferred" is Claude's own account. Absent on older citations. */
  relation?: ClaimRelation;
  /** The excerpt text as Claude cited it. */
  excerpt: string;
  /** Text around the excerpt from what Claude actually read (a Read/Grep
   *  chunk or a pre-loaded note), trimmed to a window around the match --
   *  offsets in `location` are relative to this string, not to the live
   *  file on disk. Empty when the excerpt couldn't be located. */
  sourceText: string;
  /** Set only when `excerpt` was found inside `sourceText` (exactly, or
   *  differing only in whitespace/quote style). Null otherwise -- the panel
   *  falls back to showing the excerpt unhighlighted. */
  location: { from: number; to: number } | null;
  /** True if `excerpt` was found inside what Claude read. A citation whose
   *  `file` was never actually opened is dropped entirely before it
   *  reaches this type -- see parseAnswer.ts. */
  verified: boolean;
  /** Claude labelled this a verbatim quote, but it isn't in what Claude
   *  read: shown as "quote not found" rather than as a plain paraphrase.
   *  Absent on citations saved before this existed. */
  demoted?: boolean;
  /** 1-based PDF page the excerpt was found on, for PDF sources. */
  page?: number;
  /** `file`'s mtime (ms) at the moment this citation was captured, or null
   *  if the file couldn't be stat'd through the vault API at that point. */
  capturedMtime: number | null;
  /** Set once `file` is modified after this citation was captured. The
   *  panel keeps showing the originally-captured excerpt/highlight but
   *  flags it -- no attempt to re-locate the text in the changed file. */
  stale: boolean;
  /** Set when `file` has been deleted since. */
  missing?: boolean;
}

export interface Claim {
  /** Unique across all conversations (prefixed with the turn's id). */
  id: string;
  text: string;
  citations: Citation[];
}

/** Where one question's time went, all in ms from when the query started
 *  (before the login-shell env lookup and the spawn). Null where the
 *  matching event never arrived. */
export interface QueryTimings {
  totalMs: number;
  /** Login-shell env lookup before spawning (cached after the first call). */
  prepMs: number;
  /** Until claude's `system` init event: process start, settings, hooks. */
  readyMs: number | null;
  /** Until the first text of the final answer -- the wait before anything
   *  of the answer appears. */
  answerStartMs: number | null;
  /** Until the citations block began, i.e. the answer prose was done. */
  citationsStartMs: number | null;
  /** Assistant turns that called a tool. */
  searchTurns: number;
  /** claude's own `duration_api_ms`: time spent waiting on the model. */
  apiMs: number | null;
  model: string | null;
  /** Finding and loading likely notes before Claude starts (see
   *  retrieval/rank.ts). Included in totalMs; absent on older turns. */
  retrievalMs?: number;
  /** How many notes were handed to Claude up front. */
  prefetchedNotes?: number;
  /** True when the question went to a claude process that was already
   *  running (see claudeProcess.ts's ClaudePool), skipping start-up. */
  warmStart?: boolean;
}

/** What a question was explicitly about, beyond its folder scope: a whole
 *  note, or a passage selected in one. */
export interface QuestionContext {
  kind: "note" | "selection";
  /** Vault-relative path of the note. */
  path: string;
  /** The selected text, for kind "selection". */
  text?: string;
}

export interface CitedAnswer {
  turnId: string;
  question: string;
  answer: string;
  claims: Claim[];
  createdAt: number;
  /** Vault-relative folder this question was scoped to, or null for the
   *  whole vault. Recorded on the turn so history shows what a past answer
   *  was actually scoped to. */
  scopePath: string | null;
  /** The note or selection the question was asked about, if any. */
  context?: QuestionContext;
  /** Claims Claude listed whose every citation was dropped (file never
   *  opened, outside scope, or excluded). Absent on older turns. */
  droppedClaims?: number;
  /** What Claude did to find the answer, in order ("Read Projects/a.md",
   *  "Searched for \"budget\""...). Absent on older turns. */
  steps?: string[];
  /** Claude ran out of search turns and answered from what it had found
   *  by then. */
  partial?: boolean;
  /** Absent on turns saved before timings existed. */
  timings?: QueryTimings;
}

export interface Conversation {
  id: string;
  /** claude's own session id, captured from the first turn's `system`
   *  event and passed as --resume on every subsequent turn so follow-up
   *  questions carry real context. Null until the first turn resolves. */
  sessionId: string | null;
  turns: CitedAnswer[];
  createdAt: number;
  /** When the last turn was added. Absent on older conversations. */
  updatedAt?: number;
}

/** A fresh id that won't collide with any saved one. */
export function newId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}
