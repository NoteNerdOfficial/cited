import * as fs from "fs/promises";
import * as path from "path";
import { CitedAnswer, Conversation, newId, QuestionContext } from "../model";
import { QueryCallbacks, QueryProgress, QueryRunResult } from "../claude/queryVault";
import { parseVaultAnswer, STORED_CONTEXT_CHARS } from "../claude/parseAnswer";
import { QueryCancelledError } from "../claude/claudeProcess";
import { TypedEmitter } from "../util/emitter";
import { errorMessage, isEnoent } from "../util/errors";

export interface QueryRequest {
  question: string;
  scopePath: string | null;
  context?: QuestionContext;
}

export type QueryRunner = (
  request: QueryRequest,
  resumeSessionId: string | null,
  callbacks: QueryCallbacks,
  signal: AbortSignal
) => Promise<QueryRunResult>;

export interface PendingTurn extends QueryRequest {
  answerText: string;
  /** Every tool call so far, for the live step list. */
  steps: string[];
}

export type MtimeLookup = (vaultRelativePath: string) => number | null;

/** Bounds how many past conversations stay on disk once archived. */
const MAX_ARCHIVED_CONVERSATIONS = 50;

type ConversationStoreEvents = {
  /** Conversation content or state changed: re-render. */
  change: [];
  /** Search progress moved on (a tool call, a new turn). */
  progress: [];
  /** The in-progress answer text grew. Separate from "change" so the chat
   *  panel can update one element in place on each streamed token. */
  stream: [];
  /** Show this claim in the sources panel (from a chat marker). */
  "focus-claim": [string];
  /** Show this claim in the answer (from the sources panel). */
  "reveal-claim": [string];
};

/**
 * Holds the live conversation and the archive, and notifies ChatView and
 * CitedView. Takes its Claude-querying and file-mtime lookups as injected
 * callbacks rather than depending on Obsidian's App directly.
 */
export class ConversationStore extends TypedEmitter<ConversationStoreEvents> {
  private current: Conversation;
  private archived: Conversation[] = [];
  private loading = false;
  private error: string | null = null;
  private loaded = false;
  private progress: QueryProgress | null = null;
  private pending: PendingTurn | null = null;
  /** A question that failed or was stopped: offered back for editing or
   *  retrying instead of being lost. */
  private unanswered: QueryRequest | null = null;
  private abort: AbortController | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(private logFilePath: string, private runQuery: QueryRunner, private statMtime: MtimeLookup) {
    super();
    this.current = this.newConversation();
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    try {
      const raw = await fs.readFile(this.logFilePath, "utf8");
      const parsed = (raw.trim() ? JSON.parse(raw) : null) as { current?: Conversation; archived?: Conversation[] } | null;
      if (parsed?.archived && Array.isArray(parsed.archived)) this.archived = parsed.archived;
      if (parsed?.current) this.current = parsed.current;
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }
    const migrated = [this.current, ...this.archived].map((c) => migrateConversation(c)).some(Boolean);
    this.loaded = true;
    if (migrated) await this.persist();
    this.emit("change");
  }

  getConversation(): Conversation {
    return this.current;
  }

  isLoading(): boolean {
    return this.loading;
  }

  getError(): string | null {
    return this.error;
  }

  getProgress(): QueryProgress | null {
    return this.progress;
  }

  /** The question currently being answered, shown straight away, with the
   *  answer text streamed so far. Null when nothing is running. */
  getPending(): PendingTurn | null {
    return this.pending;
  }

  /** The last question that failed or was stopped, if not yet retried. */
  getUnanswered(): QueryRequest | null {
    return this.unanswered;
  }

  clearUnanswered(): void {
    this.unanswered = null;
  }

  async askQuestion(request: QueryRequest): Promise<void> {
    if (this.loading) return;
    this.loading = true;
    this.error = null;
    this.unanswered = null;
    this.progress = null;
    this.pending = { ...request, answerText: "", steps: [] };
    const abort = new AbortController();
    this.abort = abort;
    this.emit("change");

    const turnId = newId("t");
    try {
      const result = await this.runQuery(
        request,
        this.current.sessionId,
        {
          onProgress: (progress) => {
            this.progress = progress;
            if (this.pending) this.pending.steps.push(...progress.steps);
            this.emit("progress");
          },
          onAnswerText: (text) => {
            if (!this.pending) return;
            this.pending.answerText = text;
            this.emit("stream");
          },
        },
        abort.signal
      );
      const answer = parseVaultAnswer(request.question, turnId, result.rawAnswer, result.toolCalls, request.scopePath);
      answer.timings = result.timings;
      answer.steps = result.steps;
      if (request.context) answer.context = request.context;
      if (result.partial) answer.partial = true;
      for (const claim of answer.claims) {
        for (const citation of claim.citations) citation.capturedMtime = this.statMtime(citation.file);
      }
      this.current.turns.push(answer);
      this.current.updatedAt = answer.createdAt;
      if (result.sessionId) this.current.sessionId = result.sessionId;
      this.finishQuery();
      await this.persist();
    } catch (err) {
      this.finishQuery();
      this.unanswered = request;
      if (!(err instanceof QueryCancelledError)) this.error = errorMessage(err);
    }
    this.emit("change");
  }

  /** Stops the question being answered. It's offered back in the box. */
  stop(): void {
    this.abort?.abort();
  }

  /** Asks the last failed or stopped question again. */
  retry(): void {
    const request = this.unanswered;
    if (request) void this.askQuestion(request);
  }

  private finishQuery(): void {
    this.loading = false;
    this.progress = null;
    this.pending = null;
    this.abort = null;
  }

  async startNewConversation(): Promise<void> {
    if (this.loading) return;
    this.archiveCurrent();
    this.current = this.newConversation();
    this.error = null;
    this.unanswered = null;
    await this.persist();
    this.emit("change");
  }

  listArchived(): Conversation[] {
    return [...this.archived];
  }

  /** Removes one archived conversation permanently; callers confirm with
   *  the user first. A no-op if `id` isn't found. */
  async deleteConversation(id: string): Promise<void> {
    const index = this.archived.findIndex((c) => c.id === id);
    if (index === -1) return;
    this.archived.splice(index, 1);
    await this.persist();
    this.emit("change");
  }

  /** Wipes every archived conversation; leaves the live one untouched. */
  async clearHistory(): Promise<void> {
    if (this.archived.length === 0) return;
    this.archived = [];
    await this.persist();
    this.emit("change");
  }

  /** Swaps an archived conversation back in as the live one, re-checking
   *  its sources for edits and deletions made while it was archived. */
  openConversation(id: string): void {
    if (this.loading) return;
    const index = this.archived.findIndex((c) => c.id === id);
    if (index === -1) return;
    const [reopened] = this.archived.splice(index, 1);
    if (!reopened) return;
    this.archiveCurrent();
    this.current = reopened;
    this.error = null;
    this.unanswered = null;
    this.recheckSources(reopened);
    void this.persist();
    this.emit("change");
  }

  /** Re-checks the live conversation's sources against the vault: once
   *  the vault is ready after start-up, since edits made while Obsidian
   *  was closed never fired a "modify" event. */
  recheckCurrentSources(): void {
    if (this.recheckSources(this.current)) {
      void this.persist();
      this.emit("change");
    }
  }

  /** Redraws the panels without changing anything -- e.g. after a display
   *  setting changed. */
  refresh(): void {
    this.emit("change");
  }

  /** A chat marker was clicked: CitedView scrolls to and expands it. */
  focusClaim(claimId: string): void {
    this.emit("focus-claim", claimId);
  }

  /** A claim was picked in the sources panel: ChatView highlights it. */
  revealClaim(claimId: string): void {
    this.emit("reveal-claim", claimId);
  }

  /** From the vault "modify" listener: flags the live conversation's
   *  citations of `filePath` as stale. */
  markFileStale(filePath: string): void {
    this.updateCitations([this.current], (citation) => {
      if (citation.file !== filePath || citation.stale) return false;
      citation.stale = true;
      return true;
    });
  }

  /** From the vault "delete" listener. */
  markFileMissing(filePath: string): void {
    this.updateCitations([this.current], (citation) => {
      if (citation.file !== filePath || citation.missing) return false;
      citation.missing = true;
      return true;
    });
  }

  /** From the vault "rename" listener: follows a moved file (or every file
   *  in a moved folder) in every conversation, archived ones included. */
  renameFile(oldPath: string, newPath: string): void {
    this.updateCitations([this.current, ...this.archived], (citation) => {
      if (citation.file === oldPath) citation.file = newPath;
      else if (citation.file.startsWith(`${oldPath}/`)) citation.file = `${newPath}${citation.file.slice(oldPath.length)}`;
      else return false;
      citation.missing = false;
      return true;
    });
  }

  private updateCitations(conversations: Conversation[], update: (citation: CitedAnswer["claims"][number]["citations"][number]) => boolean): void {
    let changed = false;
    for (const conversation of conversations) {
      for (const turn of conversation.turns) {
        for (const claim of turn.claims) {
          for (const citation of claim.citations) if (update(citation)) changed = true;
        }
      }
    }
    if (changed) {
      void this.persist();
      this.emit("change");
    }
  }

  /** Flags citations whose file changed or disappeared since capture.
   *  True if anything changed. */
  private recheckSources(conversation: Conversation): boolean {
    let changed = false;
    for (const turn of conversation.turns) {
      for (const claim of turn.claims) {
        for (const citation of claim.citations) {
          const mtime = this.statMtime(citation.file);
          const missing = mtime === null;
          if (!!citation.missing !== missing) {
            citation.missing = missing;
            changed = true;
          }
          if (!missing && !citation.stale && citation.capturedMtime !== null && mtime > citation.capturedMtime) {
            citation.stale = true;
            changed = true;
          }
        }
      }
    }
    return changed;
  }

  private archiveCurrent(): void {
    if (this.current.turns.length === 0) return;
    this.archived.unshift(this.current);
    if (this.archived.length > MAX_ARCHIVED_CONVERSATIONS) this.archived.length = MAX_ARCHIVED_CONVERSATIONS;
  }

  private newConversation(): Conversation {
    return { id: newId("conv"), sessionId: null, turns: [], createdAt: Date.now() };
  }

  /** Writes are chained so two saves never interleave on disk. */
  private persist(): Promise<void> {
    const payload = JSON.stringify({ current: this.current, archived: this.archived });
    this.writing = this.writing
      .catch(() => undefined)
      .then(async () => {
        await fs.mkdir(path.dirname(this.logFilePath), { recursive: true });
        await fs.writeFile(this.logFilePath, payload, "utf8");
      });
    return this.writing;
  }
}

/**
 * Brings a conversation saved by an earlier version up to date, in place:
 *  - ids: turns, claims and citations used to be numbered per turn
 *    ("claim1" in every turn), which made the panels confuse them; they're
 *    made unique by prefixing the turn's own (also made unique) id.
 *  - stored source text: whole notes used to be kept with every citation;
 *    only a window around the excerpt is needed.
 * Returns true if anything changed.
 */
export function migrateConversation(conversation: Conversation): boolean {
  let changed = false;
  const seenTurnIds = new Set<string>();
  for (const turn of conversation.turns) {
    if (!/^t[0-9a-z]{9,}$/.test(turn.turnId) || seenTurnIds.has(turn.turnId)) {
      turn.turnId = newId("t");
      changed = true;
    }
    seenTurnIds.add(turn.turnId);
    for (const claim of turn.claims) {
      if (!claim.id.startsWith(`${turn.turnId}-`)) {
        claim.id = `${turn.turnId}-${claim.id}`;
        changed = true;
      }
      for (const citation of claim.citations) {
        if (!citation.id.startsWith(`${turn.turnId}-`)) {
          citation.id = `${turn.turnId}-${citation.id}`;
          changed = true;
        }
        if (trimSourceText(citation)) changed = true;
        // Scoped questions used to store citations relative to the scope
        // folder ("note.md" for "Projects/note.md"), which broke opening
        // them and staleness checks. Only files inside the scope could be
        // cited, so any path without the prefix is one of those.
        const scope = turn.scopePath?.replace(/\/+$/, "");
        if (scope && !citation.file.startsWith(`${scope}/`)) {
          citation.file = `${scope}/${citation.file}`;
          citation.missing = false;
          changed = true;
        }
      }
    }
  }
  if (conversation.updatedAt === undefined && conversation.turns.length > 0) {
    conversation.updatedAt = conversation.turns[conversation.turns.length - 1]!.createdAt;
    changed = true;
  }
  return changed;
}

function trimSourceText(citation: CitedAnswer["claims"][number]["citations"][number]): boolean {
  if (!citation.location) {
    if (!citation.sourceText) return false;
    citation.sourceText = "";
    return true;
  }
  const { from, to } = citation.location;
  const start = Math.max(0, from - STORED_CONTEXT_CHARS);
  const end = Math.min(citation.sourceText.length, to + STORED_CONTEXT_CHARS);
  if (start === 0 && end === citation.sourceText.length) return false;
  citation.sourceText = citation.sourceText.slice(start, end);
  citation.location = { from: from - start, to: to - start };
  return true;
}
