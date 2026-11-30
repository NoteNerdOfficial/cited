import { Citation, CitedAnswer, Claim, ClaimRelation, QuestionContext } from "../model";
import { ToolCallRecord } from "./queryVault";
import { CITATIONS_DELIMITER } from "./streamText";
import type { PrefetchedNote } from "../retrieval/rank";
import { looseIndexOf } from "../util/textMatch";

/** How much source text is kept on each side of a located excerpt: enough
 *  for the panel's context window, without storing whole notes in history. */
export const STORED_CONTEXT_CHARS = 300;

export interface PromptOptions {
  /** The note or selection the question is explicitly about. */
  context?: QuestionContext;
  /** Obsidian's "Excluded files" entries (Settings > Files and links). */
  excluded?: string[];
  /** The vault's config folder (Vault#configDir), kept out of the search. */
  configDir?: string;
}

/** The notes Cited found itself before starting Claude (see
 *  retrieval/rank.ts), inlined so Claude can often answer without a single
 *  tool call. */
function prefetchedNotesSection(notes: PrefetchedNote[]): string {
  if (notes.length === 0) return "";
  const blocks = notes
    .map((note) => `<note path="${note.path}"${note.partial ? ' excerpt="most relevant passages only"' : ""}>\n${note.text}\n</note>`)
    .join("\n\n");
  return `\n\nThese notes look most relevant and are already loaded for you below (paths are vault-relative; long notes show only their most relevant passages, separated by […]). They were picked by keyword match, so they may be off-topic or incomplete. If they fully answer the question, answer straight away without using any tools. If they don't, search the vault with Read/Grep/Glob as usual for what's missing -- for example the rest of a note shown in part, or notes that use different words for the same thing.\n\n${blocks}`;
}

function contextInstruction(context: QuestionContext | undefined): string {
  if (!context) return "";
  if (context.kind === "note") {
    return `\n\nThe user is asking about the note "${context.path}" in particular; it's the first note loaded below. Answer about that note first, and bring in other notes only where they add to it.`;
  }
  return `\n\nThe user is asking about a passage they selected in "${context.path}"; it's loaded below as that note's excerpt. Answer about that passage first, and bring in other notes only where they add to it.`;
}

function excludedInstruction(excluded: string[] | undefined): string {
  if (!excluded || excluded.length === 0) return "";
  return `\n\nThe user has excluded these paths from search; don't read or cite anything in them: ${excluded.map((e) => `"${e}"`).join(", ")}.`;
}

/** Keeps Claude out of the vault's config folder (settings and plugin
 *  data, not notes). */
function configInstruction(configDir: string | undefined): string {
  return configDir ? ` Never search or cite anything inside the ${configDir} folder: it holds app settings and plugin data, not the user's notes.` : "";
}

export function buildVaultQuestionPrompt(
  question: string,
  scopePath: string | null,
  notes: PrefetchedNote[] = [],
  options: PromptOptions = {}
): string {
  // Real scoping is enforced by spawning claude with its cwd set to
  // scopePath (see queryVault.ts's runVaultQuery) -- Glob/Grep with no path
  // argument already only search there, so this is just orientation for
  // Claude's own answer, not the restriction mechanism. Telling it to pass
  // scopePath as a Glob/Grep argument again would double it up against the
  // already-scoped cwd (e.g. "Projects/Work/Projects/Work").
  const scopeInstruction = scopePath
    ? `\n\nYour search is already restricted to the "${scopePath}" folder -- that's your current working directory, so Glob/Grep with no path argument only look inside it. Don't pass an absolute path or ".." to search outside it.`
    : "";

  return `You are answering a question about the user's Obsidian vault (the current working directory). Use the Read, Grep, and Glob tools to search the vault and find the actual notes that answer the question -- don't answer from general knowledge alone if the vault has relevant notes. PDFs in the vault can be read with Read too.${configInstruction(options.configDir)}${scopeInstruction}${excludedInstruction(options.excluded)}${contextInstruction(options.context)}${prefetchedNotesSection(notes)}

Question: ${question}

Don't narrate your search -- no "Let me look..." text between tool calls. Only write text once you're giving the final answer.

Once you're confident, reply in exactly two parts, in this order:

1. The answer itself, for the user, as plain text or simple markdown. Start with the answer directly, no preamble -- it's shown to the user while you write it.

2. Then a line containing exactly ${CITATIONS_DELIMITER} and, after it, ONLY a raw JSON object (no markdown fences, nothing after it) in exactly this shape:
{
  "claims": [
    {
      "text": "<a specific claim or sentence, copied verbatim/word-for-word from your answer above -- must be an exact substring of the answer, not a paraphrase of it>",
      "citations": [
        { "file": "<vault-relative path of a note loaded above, or one you opened with Read or matched with Grep>", "excerpt": "<the specific text from that file supporting this claim, copied word for word>", "relation": "quoted" or "paraphrased" or "inferred" }
      ]
    }
  ]
}

Keep each excerpt to the shortest passage that supports the claim -- usually one sentence or line, never a whole paragraph -- and don't repeat the same excerpt across claims. Always copy the excerpt word for word from the file, whatever the relation: it's what the app finds and highlights in the note. "relation" says how the claim relates to that excerpt:
- "quoted": the claim repeats the excerpt's own words.
- "paraphrased": the claim says what the excerpt says, in other words, and adds nothing to it.
- "inferred": the excerpt doesn't state the claim but supports it -- the claim is your conclusion from it, combines it with another passage, or reads something into it. Use this whenever the claim goes beyond what the excerpt says.
Each claim's own "text" field must always be an exact substring of the answer though, whatever the relation -- this is what lets the app link a claim back to the right spot in your answer, so never summarize or reword it there.

Every "file" must be one of the notes loaded above or a file you actually opened with Read or matched with Grep during this turn -- never cite a file you didn't look at. For a note loaded above, the excerpt must come from the text shown for it. If part of your answer isn't backed by a specific vault file, just omit citations for that claim (or omit the claim from the list entirely) rather than inventing one. If nothing in the vault is relevant, say so in the answer and return an empty claims array.`;
}

interface RawCitation {
  file?: unknown;
  excerpt?: unknown;
  relation?: unknown;
  /** The older field ("quote" / "inferred"), still read in case a reply
   *  uses it. */
  type?: unknown;
}

/** The relation Claude gave a citation. With none given, assume the
 *  weakest one that still has a passage behind it: "inferred". */
function requestedRelation(raw: RawCitation): ClaimRelation {
  if (raw.relation === "quoted" || raw.relation === "paraphrased" || raw.relation === "inferred") return raw.relation;
  if (raw.type === "quote") return "quoted";
  return "inferred";
}

/** True when `claim` and `excerpt` share their words: one contains the
 *  other (loosely, see looseIndexOf), ignoring trailing punctuation. */
export function claimQuotes(claim: string, excerpt: string): boolean {
  const trim = (s: string) => s.trim().replace(/[\s.,;:!?…]+$/u, "");
  const a = trim(claim);
  const b = trim(excerpt);
  if (!a || !b) return false;
  return looseIndexOf(a, b) !== null || looseIndexOf(b, a) !== null;
}

interface RawClaim {
  text?: unknown;
  citations?: unknown;
}

interface RawAnswer {
  answer?: unknown;
  claims?: unknown;
}

/** Same progressive-repair idea as Terminus's headlessAssist.ts
 *  parseSuggestion(): exact parse first, then fall back to extracting a
 *  {...} object out of surrounding prose, since instruction-following on
 *  "respond with ONLY raw JSON" occasionally slips (e.g. a stray sentence
 *  before/after the object) even when the instruction is unambiguous. */
function parseJsonLoose(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // fall through to extraction
  }
  const match = text.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      return JSON.parse(match[0]);
    } catch {
      // fall through to null
    }
  }
  return null;
}

/** The answer-first reply format (prose, delimiter line, citations JSON),
 *  falling back to the older single-JSON-object format for a model that
 *  ignored the instruction. Null when neither yields an answer string. */
function splitAnswer(rawAnswer: string): { answer: string; claims: unknown } | null {
  const delimiterIndex = rawAnswer.indexOf(CITATIONS_DELIMITER);
  if (delimiterIndex !== -1) {
    const answer = rawAnswer.slice(0, delimiterIndex).trim();
    const citations = parseJsonLoose(rawAnswer.slice(delimiterIndex + CITATIONS_DELIMITER.length).trim()) as RawAnswer | null;
    return { answer: answer || "(no response)", claims: citations?.claims };
  }
  const legacy = parseJsonLoose(rawAnswer) as RawAnswer | null;
  if (legacy && typeof legacy.answer === "string") return { answer: legacy.answer, claims: legacy.claims };
  return null;
}

/** True if `file` (a vault-relative path) is inside `scopePath` (also
 *  vault-relative) or is `scopePath` itself. Segment-aware -- "Projects"
 *  must not match "Projects2/note.md". */
function isWithinScope(file: string, scopePath: string): boolean {
  const normalizedScope = scopePath.replace(/\/+$/, "");
  return file === normalizedScope || file.startsWith(`${normalizedScope}/`);
}

interface PoolEntry {
  text: string;
  pageStarts?: number[];
}

/** 1-based page containing `offset`, given each page's start offset. */
function pageAt(pageStarts: number[], offset: number): number {
  let page = 0;
  while (page < pageStarts.length && pageStarts[page]! <= offset) page++;
  return Math.max(1, page);
}

/**
 * Turns Claude's raw final message plus the captured tool-call transcript
 * into a CitedAnswer, validating every claimed citation against what was
 * actually read/grepped. Outcomes for a claimed citation:
 *  - the file itself was never opened -> dropped entirely (hallucinated
 *    source access, not just a paraphrase issue)
 *  - the excerpt is found in what was read (exactly, or differing only in
 *    whitespace/quote style) -> kept with its highlight location
 *  - it isn't -> kept without a location; one Claude called quoted is
 *    flagged `demoted` ("quote not found") rather than passed off as a
 *    paraphrase.
 *
 * `scopePath`, if set, is enforced here too: tool calls against files
 * outside it are dropped from the citation pool before matching, so a
 * citation can't sneak through even if Claude's search wandered outside.
 *
 * Ids are prefixed with `turnId` so they're unique across every turn and
 * conversation (the panels key their expand/focus state by them).
 */
export function parseVaultAnswer(
  question: string,
  turnId: string,
  rawAnswer: string,
  toolCalls: ToolCallRecord[],
  scopePath: string | null
): CitedAnswer {
  const parsed = splitAnswer(rawAnswer);

  if (!parsed) {
    return {
      turnId,
      question,
      answer: rawAnswer.trim() || "(no response)",
      claims: [],
      createdAt: Date.now(),
      scopePath,
    };
  }

  const poolByFile = new Map<string, PoolEntry>();
  for (const call of toolCalls) {
    if (!call.file) continue;
    if (scopePath && !isWithinScope(call.file, scopePath)) continue;
    const existing = poolByFile.get(call.file);
    if (!existing) {
      poolByFile.set(call.file, { text: call.resultText, pageStarts: call.pageStarts });
    } else if (!existing.pageStarts) {
      existing.text = `${existing.text}\n${call.resultText}`;
    }
  }

  // Claude is told the scope folder *is* its cwd, so it's as likely to cite
  // files relative to that cwd as relative to the vault root -- e.g.
  // "note.md" instead of "Projects/Work/note.md". Alias every entry under
  // its scope-relative form too, so a citation matches either way.
  if (scopePath) {
    const prefix = `${scopePath.replace(/\/+$/, "")}/`;
    for (const [file, entry] of [...poolByFile]) {
      if (!file.startsWith(prefix)) continue;
      const scopeRelative = file.slice(prefix.length);
      if (scopeRelative && !poolByFile.has(scopeRelative)) poolByFile.set(scopeRelative, entry);
    }
  }
  const canonicalPath = (file: string): string => {
    if (!scopePath) return file;
    const prefix = `${scopePath.replace(/\/+$/, "")}/`;
    return file.startsWith(prefix) || !poolByFile.has(`${prefix}${file}`) ? file : `${prefix}${file}`;
  };

  const rawClaims = Array.isArray(parsed.claims) ? (parsed.claims as RawClaim[]) : [];
  const claims: Claim[] = [];
  let claimCounter = 0;
  let citationCounter = 0;
  let droppedClaims = 0;

  for (const rawClaim of rawClaims) {
    if (typeof rawClaim.text !== "string" || !rawClaim.text.trim()) continue;
    const rawCitations = Array.isArray(rawClaim.citations) ? (rawClaim.citations as RawCitation[]) : [];
    const citations: Citation[] = [];

    for (const rawCitation of rawCitations) {
      if (typeof rawCitation.file !== "string" || typeof rawCitation.excerpt !== "string") continue;
      const entry = poolByFile.get(rawCitation.file);
      if (entry === undefined) continue;

      const excerpt = rawCitation.excerpt.trim();
      if (!excerpt) continue;
      const match = looseIndexOf(entry.text, excerpt);
      const requested = requestedRelation(rawCitation);
      // "Quoted" is checked here rather than taken on trust: a claim Claude
      // called quoted or paraphrased is quoted exactly when it shares the
      // excerpt's words. Both stay strong; "inferred" is never upgraded,
      // since containing the passage doesn't mean adding nothing to it.
      const relation: ClaimRelation =
        match && requested !== "inferred" ? (claimQuotes(rawClaim.text, excerpt) ? "quoted" : "paraphrased") : requested;

      let sourceText = "";
      let location: Citation["location"] = null;
      if (match) {
        const start = Math.max(0, match.from - STORED_CONTEXT_CHARS);
        const end = Math.min(entry.text.length, match.to + STORED_CONTEXT_CHARS);
        sourceText = entry.text.slice(start, end);
        location = { from: match.from - start, to: match.to - start };
      }

      citations.push({
        id: `${turnId}-c${++citationCounter}`,
        file: canonicalPath(rawCitation.file),
        type: match && relation === "quoted" ? "quote" : "inferred",
        relation,
        excerpt,
        sourceText,
        location,
        verified: match !== null,
        demoted: !match && requested === "quoted",
        ...(match && entry.pageStarts ? { page: pageAt(entry.pageStarts, match.from) } : {}),
        // Stamped in by ConversationStore right after this CitedAnswer is
        // built, using the Obsidian vault API -- this module has no
        // Obsidian dependency and stays that way.
        capturedMtime: null,
        stale: false,
      });
    }

    if (citations.length === 0) {
      droppedClaims++;
      continue;
    }
    claims.push({ id: `${turnId}-claim${++claimCounter}`, text: rawClaim.text, citations });
  }

  return {
    turnId,
    question,
    answer: parsed.answer,
    claims,
    createdAt: Date.now(),
    scopePath,
    droppedClaims,
  };
}
