import { Component, ItemView, MarkdownRenderer, Menu, Notice, setIcon, TFile, WorkspaceLeaf } from "obsidian";
import { CitedAnswer, QueryTimings, QuestionContext } from "../model";
import { LivePhase, visibleAnswerText } from "../claude/streamText";
import { claimNumbers, claimStrength, tallyCitations } from "../citations/markers";
import { AnswerSentence, decorateAnswer } from "../citations/decorate";
import { copyAnswerWithCitations, exportAnswerToNote, insertAnswerAtCursor } from "../export/exportToNote";
import { FolderPicker } from "../ui/FolderPicker";
import { ClaimPopover } from "../ui/ClaimPopover";
import { iconButton } from "../ui/excerpt";
import { STRENGTH_LABEL } from "../ui/strength";
import { errorMessage } from "../util/errors";
import type CitedPlugin from "../main";
import { MODEL_OPTIONS } from "../settings";

export const CHAT_VIEW_TYPE = "cited-chat";

const LIVE_RENDER_MS = 80;
const PREWARM_AFTER_RENDER_MS = 300;
/** How long a picked sentence flashes before settling to a soft tint. */
const FLASH_MS = 1200;
/** Below this share of sentences sourced, the verdict shows as a warning. */
const LOW_COVERAGE = 0.6;
const LIVE_STEPS_SHOWN = 5;
const INPUT_MAX_HEIGHT = 200;

const EXAMPLE_QUESTIONS = [
  "Summarize what my notes say about …",
  "What did I decide about …, and why?",
  "Where do my notes disagree about …?",
];

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** e.g. "First text 6.2s · total 18.4s — start-up 1.1s · searching 5.1s
 *  (3 turns) · answer 4.0s · sources 8.1s · claude-opus-5-5". Phases whose
 *  boundary event never arrived are left out rather than guessed. */
export function formatTimings(t: QueryTimings): string {
  const head = [t.answerStartMs !== null ? `First text ${seconds(t.answerStartMs)}` : null, `total ${seconds(t.totalMs)}`]
    .filter(Boolean)
    .join(" · ");
  const phases: string[] = [];
  const retrievalMs = t.retrievalMs ?? 0;
  if (t.prefetchedNotes !== undefined) {
    const notes = t.prefetchedNotes === 1 ? "1 note" : `${t.prefetchedNotes} notes`;
    phases.push(`pre-loaded ${notes} ${seconds(retrievalMs)}`);
  }
  if (t.readyMs !== null) phases.push(`start-up ${seconds(t.readyMs - retrievalMs)}${t.warmStart ? " (kept ready)" : ""}`);
  if (t.readyMs !== null && t.answerStartMs !== null) {
    const turns = t.searchTurns === 1 ? "1 turn" : `${t.searchTurns} turns`;
    phases.push(`searching ${seconds(t.answerStartMs - t.readyMs)} (${turns})`);
  }
  if (t.answerStartMs !== null && t.citationsStartMs !== null) {
    phases.push(`answer ${seconds(t.citationsStartMs - t.answerStartMs)}`);
    phases.push(`sources ${seconds(t.totalMs - t.citationsStartMs)}`);
  }
  if (t.model) phases.push(t.model);
  return phases.length ? `${head} — ${phases.join(" · ")}` : head;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** One rendered past turn, kept between renders so its markdown isn't
 *  rebuilt on every store change. */
interface RenderedTurn {
  el: HTMLElement;
  component: Component;
  /** The claims' DOM ranges in the rendered answer (see decorateAnswer). */
  ranges: Map<string, Range>;
  /** Sentences no claim covers, tinted while "Show unsourced" is on. */
  unsourced: Range[];
}

/** The CSS Custom Highlight API: underlines sourced text without wrapping
 *  it in elements (which would fight with the rendered markdown). */
interface HighlightLike {
  priority?: number;
  add(range: Range): void;
  delete(range: Range): void;
  clear(): void;
}
interface HighlightWindow {
  Highlight?: new () => HighlightLike;
  CSS: { highlights?: Map<string, HighlightLike> };
}

export class ChatView extends ItemView {
  private historyEl!: HTMLElement;
  private inputEl!: HTMLTextAreaElement;
  private scopeBtn!: HTMLButtonElement;
  private modelSelect!: HTMLSelectElement;
  private sendBtn!: HTMLButtonElement;
  private contextRow!: HTMLElement;
  private hintEl!: HTMLElement;

  /** The folder the next question is limited to ("" for the whole vault). */
  private scopePath = "";

  /** What the next question is about (set by "Ask about this note" and
   *  similar); shown as a chip above the question box. */
  private context: QuestionContext | null = null;

  private turns = new Map<string, RenderedTurn>();
  private turnsKey = "";
  private shownTurnCount = 0;

  // The question being answered. Its elements live until it finishes, so a
  // progress update or streamed token never rebuilds them.
  private pendingEl: HTMLElement | null = null;
  private liveAnswerEl: HTMLElement | null = null;
  private progressEl: HTMLElement | null = null;
  private liveComponent: Component | null = null;
  private liveRenderedText = "";
  private liveRenderSeq = 0;
  private liveRenderTimer: number | null = null;
  private livePhase: LivePhase = "searching";

  private prewarmTimer: number | null = null;
  private flashTimer: number | null = null;
  private wasLoading = false;
  private restoredRequest: unknown = null;

  private popover: ClaimPopover;
  private sourced: HighlightLike | null = null;
  /** The sentence or claim last picked (strip, marker, sources panel):
   *  tinted until something else is picked. */
  private selected: HighlightLike | null = null;
  /** The same, strongly, for FLASH_MS after it's picked. */
  private flash: HighlightLike | null = null;
  private unsourced: HighlightLike | null = null;
  /** The sentence under the pointer in the coverage strip. */
  private hovered: HighlightLike | null = null;

  constructor(leaf: WorkspaceLeaf, private plugin: CitedPlugin) {
    super(leaf);
    this.popover = new ClaimPopover(this.app, (claimId) => {
      this.plugin.conversationStore.focusClaim(claimId);
      this.flashClaim(claimId);
    });
  }

  getViewType(): string {
    return CHAT_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "Cited";
  }

  getIcon(): string {
    return "quote-glyph";
  }

  async onOpen(): Promise<void> {
    this.addAction("history", "Conversation history", () => this.plugin.openHistory());
    this.addAction("square-pen", "New conversation", () => void this.plugin.conversationStore.startNewConversation());

    this.contentEl.empty();
    this.contentEl.addClass("cited-chat-view");
    this.historyEl = this.contentEl.createDiv({ cls: "cited-chat-history" });
    // A click elsewhere in the answers, or Esc, lets go of the picked sentence.
    this.historyEl.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest(".cited-marker, .cited-strip-segment, button, a")) return;
      if (!this.historyEl.win.getSelection()?.isCollapsed) return;
      this.clearSelection();
    });
    this.contentEl.addEventListener("keydown", (e) => {
      if (e.key === "Escape") this.clearSelection();
    });
    this.buildComposer(this.contentEl.createDiv({ cls: "cited-composer" }));
    this.setUpHighlights();

    const store = this.plugin.conversationStore;
    store.on("change", this.render);
    store.on("progress", this.renderProgress);
    store.on("stream", this.onStream);
    store.on("reveal-claim", this.revealClaim);
    this.render();
  }

  async onClose(): Promise<void> {
    const store = this.plugin.conversationStore;
    store.off("change", this.render);
    store.off("progress", this.renderProgress);
    store.off("stream", this.onStream);
    store.off("reveal-claim", this.revealClaim);
    this.popover.hide();
    this.resetLive();
    this.clearTurns();
    const registry = (this.contentEl.win as unknown as HighlightWindow).CSS.highlights;
    registry?.delete("cited-sourced");
    registry?.delete("cited-selected");
    registry?.delete("cited-flash");
    registry?.delete("cited-unsourced");
    registry?.delete("cited-hover");
    if (this.prewarmTimer !== null) window.clearTimeout(this.prewarmTimer);
    if (this.flashTimer !== null) window.clearTimeout(this.flashTimer);
  }

  /** Puts the cursor in the question box (ribbon icon / command). */
  focusInput(): void {
    this.inputEl?.focus();
  }

  /** Narrows the next question to `folder` ("" for the whole vault). */
  setScope(folder: string): void {
    this.scopePath = folder.trim().replace(/^\/+|\/+$/g, "");
    this.renderScope();
    this.schedulePrewarm(PREWARM_AFTER_RENDER_MS);
    this.focusInput();
  }

  /** Makes the next question about a note or a selection in one. */
  setContext(context: QuestionContext | null): void {
    this.context = context;
    this.renderContextRow();
    this.focusInput();
  }

  private setUpHighlights(): void {
    const win = this.contentEl.win as unknown as HighlightWindow;
    if (!win.Highlight || !win.CSS.highlights) return;
    this.sourced = new win.Highlight();
    this.selected = new win.Highlight();
    this.flash = new win.Highlight();
    this.flash.priority = 1;
    this.unsourced = new win.Highlight();
    this.hovered = new win.Highlight();
    win.CSS.highlights.set("cited-sourced", this.sourced);
    win.CSS.highlights.set("cited-hover", this.hovered);
    win.CSS.highlights.set("cited-selected", this.selected);
    win.CSS.highlights.set("cited-flash", this.flash);
    win.CSS.highlights.set("cited-unsourced", this.unsourced);
  }

  // ---- History ----

  private render = (): void => {
    const store = this.plugin.conversationStore;
    const conversation = store.getConversation();
    const loading = store.isLoading();
    const pending = loading ? store.getPending() : null;
    const history = this.historyEl;

    const key = `${conversation.id}|${this.plugin.settings.showTimings}`;
    if (key !== this.turnsKey) {
      this.clearTurns();
      this.turnsKey = key;
    }
    if (!pending) this.resetLive();

    const nearBottom = history.scrollHeight - history.scrollTop - history.clientHeight < 48;
    const scrollTop = history.scrollTop;

    const nodes: HTMLElement[] = [];
    const error = store.getError();
    if (conversation.turns.length === 0 && !pending && !error) nodes.push(this.buildEmptyState());
    for (const turn of conversation.turns) nodes.push(this.renderedTurn(turn).el);
    if (error) nodes.push(this.buildError(error));
    if (pending) nodes.push(this.pendingTurnEl(pending.question, pending.scopePath, pending.context));
    history.replaceChildren(...nodes);
    if (pending) this.renderProgress();

    const grew = conversation.turns.length !== this.shownTurnCount || (loading && !this.wasLoading);
    this.shownTurnCount = conversation.turns.length;
    history.scrollTop = grew || nearBottom ? history.scrollHeight : scrollTop;

    this.updateComposer(loading);
    this.restoreUnanswered(loading);
    // An answer just finished: a follow-up is likely, so keep claude ready.
    if (this.wasLoading && !loading) this.schedulePrewarm(PREWARM_AFTER_RENDER_MS);
    this.wasLoading = loading;
  };

  private clearTurns(): void {
    for (const turn of this.turns.values()) {
      this.removeChild(turn.component);
      for (const range of turn.ranges.values()) this.sourced?.delete(range);
      for (const range of turn.unsourced) this.unsourced?.delete(range);
    }
    this.turns.clear();
    this.clearSelection();
    this.hovered?.clear();
  }

  private buildEmptyState(): HTMLElement {
    const el = createDiv({ cls: "cited-empty" });
    el.createDiv({ cls: "cited-empty-title", text: "Ask your notes" });
    el.createEl("p", {
      text: "Answers come with the passages they rest on. Every source is checked against what Claude actually read, and anything it couldn't back up is marked.",
    });
    const examples = el.createDiv({ cls: "cited-empty-examples" });
    for (const example of EXAMPLE_QUESTIONS) {
      const button = examples.createEl("button", { cls: "cited-example", text: example, attr: { type: "button" } });
      button.addEventListener("click", () => {
        this.inputEl.value = example;
        this.fitInput();
        this.inputEl.focus();
        const gap = example.indexOf("…");
        if (gap !== -1) this.inputEl.setSelectionRange(gap, gap + 1);
      });
    }
    el.createEl("p", {
      cls: "cited-empty-hint",
      text: "To ask about one folder only, pick it from the folder button beside the question box.",
    });
    return el;
  }

  private buildError(error: string): HTMLElement {
    const el = createDiv({ cls: "cited-error" });
    el.createDiv({ cls: "cited-error-text", text: error });
    if (this.plugin.conversationStore.getUnanswered()) {
      const retry = el.createEl("button", { cls: "cited-btn", text: "Try again", attr: { type: "button" } });
      retry.addEventListener("click", () => this.plugin.conversationStore.retry());
    }
    return el;
  }

  private renderedTurn(turn: CitedAnswer): RenderedTurn {
    const cached = this.turns.get(turn.turnId);
    if (cached) return cached;

    const component = new Component();
    this.addChild(component);
    const rendered: RenderedTurn = { el: createDiv({ cls: "cited-turn" }), component, ranges: new Map(), unsourced: [] };
    this.turns.set(turn.turnId, rendered);
    const el = rendered.el;

    el.createDiv({ cls: "cited-turn-question", text: turn.question });
    this.renderTurnMeta(el, turn.scopePath, turn.context);
    const verdict = el.createDiv({ cls: "cited-verdict" });
    const answerEl = el.createDiv({ cls: "cited-turn-answer" });
    if (turn.partial) {
      el.createDiv({
        cls: "cited-turn-note",
        text: "Claude ran out of search turns, so this answer is based on what it had found by then. Raise “Max search turns” in settings for a fuller search.",
      });
    }
    const footer = el.createDiv({ cls: "cited-turn-footer" });
    this.renderTurnActions(footer, turn);
    if (turn.steps?.length) this.renderTrail(el, footer, turn.steps);
    if (this.plugin.settings.showTimings && turn.timings) {
      el.createDiv({ cls: "cited-turn-timings", text: formatTimings(turn.timings) });
    }

    const numbers = claimNumbers(turn);
    void MarkdownRenderer.render(this.app, turn.answer, answerEl, "", component).then(() => {
      const decorated = decorateAnswer(answerEl, turn, numbers, {
        onActivate: (claimId) => {
          this.popover.hide();
          this.plugin.conversationStore.focusClaim(claimId);
          this.flashClaim(claimId);
        },
        onHover: (claimId, marker) => {
          const claim = turn.claims.find((c) => c.id === claimId);
          if (claim) this.popover.scheduleShow(marker, claim, numbers.get(claimId) ?? 0);
          this.markSegments(verdict, claimId);
        },
        onHoverEnd: () => {
          this.popover.scheduleHide();
          this.markSegments(verdict, null);
        },
        onOpen: (claimId, marker) => {
          const claim = turn.claims.find((c) => c.id === claimId);
          if (claim) this.popover.open(marker, claim, numbers.get(claimId) ?? 0);
        },
      });
      rendered.ranges = decorated.ranges;
      rendered.unsourced = decorated.unsourced;
      for (const range of decorated.ranges.values()) this.sourced?.add(range);
      this.renderVerdict(verdict, rendered, turn, decorated.coverage, decorated.sentences);
    });
    return rendered;
  }

  /** The folder and note a question was limited to, under the question. */
  private renderTurnMeta(el: HTMLElement, scopePath: string | null, context: QuestionContext | undefined): void {
    const meta = el.createDiv({ cls: "cited-turn-meta" });
    setIcon(meta.createSpan({ cls: "cited-turn-meta-icon", attr: { "aria-hidden": "true" } }), "folder");
    meta.createSpan({ text: scopePath ?? "Whole vault", attr: scopePath ? { title: scopePath } : {} });
    if (context) {
      meta.createSpan({ cls: "cited-turn-meta-sep", text: "·", attr: { "aria-hidden": "true" } });
      meta.createSpan({ text: contextLabel(context) });
    }
  }

  /** The verdict, first thing above the answer: "5 of 7 sentences
   *  sourced", a button that tints the sentences nothing backs, and a strip
   *  with one segment per sentence (as wide as the sentence is long),
   *  coloured by how well it's backed. Hovering a segment points out its
   *  sentence; clicking it goes to the sentence and its claim. */
  private renderVerdict(
    el: HTMLElement,
    rendered: RenderedTurn,
    turn: CitedAnswer,
    coverage: { covered: number; total: number },
    sentences: AnswerSentence[]
  ): void {
    el.empty();
    const total = coverage.total;
    const ratio = turn.claims.length === 0 ? 0 : total === 0 ? 1 : coverage.covered / total;
    el.toggleClass("is-low", ratio < LOW_COVERAGE);

    const line = el.createDiv({ cls: "cited-verdict-line" });
    const files = tallyCitations(turn).files;
    if (turn.claims.length === 0) {
      line.createSpan({ cls: "cited-verdict-text", text: "Nothing in this answer is backed by a note" });
    } else {
      const text = line.createSpan({ cls: "cited-verdict-text", attr: { title: "Underlined text is backed by a source; the rest isn't." } });
      if (total === 0) text.createEl("strong", { text: "Sourced" });
      else if (coverage.covered === total) {
        text.createEl("strong", { text: `All ${total}` });
        text.appendText(` ${total === 1 ? "sentence" : "sentences"} sourced`);
      } else {
        text.createEl("strong", { text: `${coverage.covered} of ${total}` });
        text.appendText(` ${total === 1 ? "sentence" : "sentences"} sourced`);
      }
      line.createSpan({ cls: "cited-verdict-files", text: `· ${plural(files, "note")}` });
    }

    const unsourced = rendered.unsourced.length;
    if (unsourced > 0 && turn.claims.length > 0) {
      const toggle = line.createEl("button", {
        cls: "cited-verdict-toggle",
        attr: { type: "button", "aria-pressed": "false", title: "Tint the sentences no note backs" },
      });
      toggle.createSpan({ cls: "cited-verdict-dot", attr: { "aria-hidden": "true" } });
      toggle.createSpan({ text: `${unsourced} unsourced` });
      toggle.addEventListener("click", () => {
        const on = toggle.getAttribute("aria-pressed") !== "true";
        toggle.setAttribute("aria-pressed", String(on));
        for (const range of rendered.unsourced) {
          if (on) this.unsourced?.add(range);
          else this.unsourced?.delete(range);
        }
      });
    }

    if (turn.claims.length > 0 && sentences.length > 0) this.renderStrip(el, turn, sentences);
    this.renderVerdictNote(el, turn);
  }

  private renderStrip(el: HTMLElement, turn: CitedAnswer, sentences: AnswerSentence[]): void {
    const strip = el.createDiv({ cls: "cited-strip", attr: { role: "group", "aria-label": "Sources, sentence by sentence" } });
    const numbers = claimNumbers(turn);
    for (const sentence of sentences) {
      const claim = sentence.claimId ? turn.claims.find((c) => c.id === sentence.claimId) : undefined;
      const strength = claim ? claimStrength(claim.citations) : null;
      const n = claim ? numbers.get(claim.id) : undefined;
      const label = strength ? `Claim ${n} · ${STRENGTH_LABEL[strength]}` : "Unsourced";
      const preview = sentence.range.toString().trim().replace(/\s+/g, " ");
      // Obsidian shows aria-label as the tooltip, so no title as well.
      const segment = strip.createEl("button", {
        cls: `cited-strip-segment is-${strength ?? "unsourced"}`,
        attr: { type: "button", "aria-label": `${label} · ${preview.length > 90 ? `${preview.slice(0, 90)}…` : preview}` },
      });
      segment.setCssStyles({ flexGrow: String(sentence.length) });
      if (claim) segment.dataset.claimId = claim.id;
      segment.addEventListener("mouseenter", () => this.hovered?.add(sentence.range));
      segment.addEventListener("mouseleave", () => this.hovered?.clear());
      segment.addEventListener("click", () => {
        sentence.range.startContainer.parentElement?.scrollIntoView({ behavior: "smooth", block: "center" });
        this.hovered?.clear();
        if (claim) {
          this.plugin.conversationStore.focusClaim(claim.id);
          this.flashClaim(claim.id);
        } else {
          this.select(sentence.range, [segment]);
        }
      });
    }
  }

  /** Lights the strip segments of one claim while its marker is hovered. */
  private markSegments(verdict: HTMLElement, claimId: string | null): void {
    verdict.querySelectorAll<HTMLElement>(".cited-strip-segment").forEach((segment) => {
      segment.toggleClass("is-active", claimId !== null && segment.dataset.claimId === claimId);
    });
    verdict.querySelector(".cited-strip")?.toggleClass("has-active", claimId !== null);
  }

  /** What needs a second look, under the strip: citations that didn't
   *  check out, and a next step when nothing did. */
  private renderVerdictNote(el: HTMLElement, turn: CitedAnswer): void {
    if (turn.claims.length === 0) {
      const why = turn.droppedClaims ? "Claude's citations didn't check out against what it read. " : "";
      const next = turn.scopePath ? "Try other words for the topic, or search a wider folder." : "Try other words for the topic, or ask about a specific note.";
      el.createDiv({ cls: "cited-verdict-note", text: `${why}${next}` });
      return;
    }
    const tally = tallyCitations(turn);
    const parts: Array<{ text: string; help: string }> = [];
    if (tally.notFound) parts.push({ text: `${tally.notFound} quote${tally.notFound === 1 ? "" : "s"} not found`, help: "Claude called these quotes, but they aren't in what it read." });
    if (tally.unlocated) parts.push({ text: `${tally.unlocated} passage${tally.unlocated === 1 ? "" : "s"} not found`, help: "Paraphrases whose passage couldn't be found in the note." });
    if (turn.droppedClaims) {
      parts.push({
        text: `${plural(turn.droppedClaims, "claim")} dropped`,
        help: "Claude cited notes it never opened (or outside the folder) for these; they were removed.",
      });
    }
    if (parts.length === 0) return;
    const note = el.createDiv({ cls: "cited-verdict-note is-warning" });
    parts.forEach((part, i) => {
      if (i > 0) note.appendText(" · ");
      note.createSpan({ text: part.text, attr: { title: part.help } });
    });
  }

  private renderTurnActions(el: HTMLElement, turn: CitedAnswer): void {
    const run = (action: () => Promise<void>, what: string) => () =>
      void action().catch((err: unknown) => new Notice(`Cited: ${what} failed: ${errorMessage(err)}`));
    const action = (icon: string, text: string, label: string, handler: () => void) => {
      const button = el.createEl("button", { cls: "cited-action", attr: { type: "button", title: label } });
      setIcon(button.createSpan({ cls: "cited-action-icon", attr: { "aria-hidden": "true" } }), icon);
      button.createSpan({ text });
      button.addEventListener("click", handler);
    };
    action("copy", "Copy", "Copy the answer with its sources", run(() => copyAnswerWithCitations(this.app, turn), "copy"));
    action("text-cursor-input", "Insert", "Insert into the note you last edited, at the cursor", run(() => insertAnswerAtCursor(this.app, turn), "insert"));
    action("file-plus-2", "Export", "Export to a new note", run(() => exportAnswerToNote(this.app, turn, this.plugin.settings.citationsFolder), "export"));
  }

  /** The searches and reads behind an answer, behind a button at the end
   *  of the footer. */
  private renderTrail(el: HTMLElement, footer: HTMLElement, steps: string[]): void {
    const button = footer.createEl("button", { cls: "cited-action cited-trail-toggle", attr: { type: "button", "aria-expanded": "false" } });
    setIcon(button.createSpan({ cls: "cited-action-icon cited-chevron", attr: { "aria-hidden": "true" } }), "chevron-right");
    button.createSpan({ text: plural(steps.length, "search step") });
    const list = el.createEl("ol", { cls: "cited-trail" });
    for (const step of steps) list.createEl("li", { text: step });
    list.hide();
    button.addEventListener("click", () => {
      const open = button.getAttribute("aria-expanded") !== "true";
      button.setAttribute("aria-expanded", String(open));
      button.toggleClass("is-expanded", open);
      list.toggle(open);
    });
  }

  /** Picks out one claim -- from a marker, a strip segment, or a claim
   *  opened in the sources panel. */
  private flashClaim(claimId: string): Range | null {
    let range: Range | null = null;
    for (const turn of this.turns.values()) range = turn.ranges.get(claimId) ?? range;
    if (!range) return null;
    const segments = this.historyEl.querySelectorAll<HTMLElement>(`.cited-strip-segment[data-claim-id="${CSS.escape(claimId)}"]`);
    this.select(range, Array.from(segments));
    return range;
  }

  /** A strong flash on arrival, so the eye lands on it, then a soft tint
   *  (and its strip segments lit) that stays until something else is
   *  picked, the answer is clicked elsewhere, or Esc. */
  private select(range: Range, segments: HTMLElement[]): void {
    this.clearSelection();
    this.selected?.add(range);
    this.flash?.add(range);
    for (const segment of segments) {
      segment.addClass("is-selected");
      segment.parentElement?.addClass("has-selected");
    }
    this.flashTimer = window.setTimeout(() => {
      this.flashTimer = null;
      this.flash?.clear();
    }, FLASH_MS);
  }

  private clearSelection(): void {
    this.selected?.clear();
    this.flash?.clear();
    if (this.flashTimer !== null) window.clearTimeout(this.flashTimer);
    this.flashTimer = null;
    this.historyEl?.querySelectorAll(".is-selected, .has-selected").forEach((el) => el.removeClasses(["is-selected", "has-selected"]));
  }

  private revealClaim = (claimId: string): void => {
    const range = this.flashClaim(claimId);
    const target = range?.startContainer.parentElement;
    target?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  // ---- The question being answered ----

  private pendingTurnEl(question: string, scopePath: string | null, context: QuestionContext | undefined): HTMLElement {
    if (this.pendingEl) return this.pendingEl;
    const el = createDiv({ cls: "cited-turn is-pending" });
    el.createDiv({ cls: "cited-turn-question", text: question });
    this.renderTurnMeta(el, scopePath, context);
    this.liveAnswerEl = el.createDiv({ cls: "cited-turn-answer" });
    this.progressEl = el.createDiv({ cls: "cited-progress" });
    this.pendingEl = el;
    return el;
  }

  /** Live status while a question runs: an indeterminate bar (a turn count
   *  against the limit says little about how long is left), what Claude is
   *  doing now, and its last few steps. */
  private renderProgress = (): void => {
    const el = this.progressEl;
    const pending = this.plugin.conversationStore.getPending();
    if (!el || !pending) return;
    const history = this.historyEl;
    const nearBottom = history.scrollHeight - history.scrollTop - history.clientHeight < 48;
    el.empty();
    this.buildProgress(el, pending.steps, pending.context !== undefined);
    if (nearBottom) history.scrollTop = history.scrollHeight;
  };

  private buildProgress(el: HTMLElement, steps: string[], hasContext: boolean): void {
    const head = el.createDiv({ cls: "cited-progress-head" });
    const progress = this.plugin.conversationStore.getProgress();
    let label: string;
    if (this.livePhase === "writing") label = "Writing the answer…";
    else if (this.livePhase === "citations") label = "Checking sources…";
    else if (!progress) label = hasContext || this.plugin.settings.preloadNotes ? "Gathering likely notes…" : "Starting…";
    else label = steps.length ? `Searching your notes · ${plural(steps.length, "step")} so far` : "Searching your notes…";
    head.createSpan({ cls: "cited-progress-label", text: label });

    el.createDiv({ cls: "cited-progress-bar" }).createDiv({ cls: "cited-progress-bar-fill" });

    if (this.livePhase === "searching" && steps.length) {
      const list = el.createEl("ul", { cls: "cited-progress-steps" });
      const shown = steps.slice(-LIVE_STEPS_SHOWN);
      if (steps.length > shown.length) list.createEl("li", { cls: "is-more", text: `${steps.length - shown.length} earlier steps` });
      for (const step of shown) list.createEl("li", { text: step });
    }
  }

  private onStream = (): void => {
    const pending = this.plugin.conversationStore.getPending();
    if (!pending) return;
    const { phase } = visibleAnswerText(pending.answerText);
    if (phase !== this.livePhase) {
      this.livePhase = phase;
      this.renderProgress();
    }
    this.scheduleLiveRender();
  };

  private scheduleLiveRender(): void {
    if (this.liveRenderTimer !== null) return;
    this.liveRenderTimer = window.setTimeout(() => {
      this.liveRenderTimer = null;
      void this.renderLiveAnswer();
    }, LIVE_RENDER_MS);
  }

  private async renderLiveAnswer(): Promise<void> {
    const el = this.liveAnswerEl;
    const pending = this.plugin.conversationStore.getPending();
    if (!el || !pending) return;
    const { text } = visibleAnswerText(pending.answerText);
    if (text === this.liveRenderedText) return;
    this.liveRenderedText = text;

    // Rendered off-screen, then swapped in, so a half-rendered state never
    // shows; a newer render that finishes first wins.
    const seq = ++this.liveRenderSeq;
    const component = new Component();
    this.addChild(component);
    const staging = createDiv();
    await MarkdownRenderer.render(this.app, text, staging, "", component);
    if (seq !== this.liveRenderSeq || el !== this.liveAnswerEl) {
      this.removeChild(component);
      return;
    }

    const history = this.historyEl;
    const nearBottom = history.scrollHeight - history.scrollTop - history.clientHeight < 48;
    el.replaceChildren(...Array.from(staging.childNodes));
    if (this.liveComponent) this.removeChild(this.liveComponent);
    this.liveComponent = component;
    if (nearBottom) history.scrollTop = history.scrollHeight;
  }

  private resetLive(): void {
    if (this.liveRenderTimer !== null) window.clearTimeout(this.liveRenderTimer);
    this.liveRenderTimer = null;
    if (this.liveComponent) this.removeChild(this.liveComponent);
    this.liveComponent = null;
    this.pendingEl = null;
    this.liveAnswerEl = null;
    this.progressEl = null;
    this.liveRenderedText = "";
    this.liveRenderSeq++;
    this.livePhase = "searching";
  }

  // ---- Composer ----

  private buildComposer(composer: HTMLElement): void {
    this.contextRow = composer.createDiv({ cls: "cited-context-row" });
    this.renderContextRow();

    const bar = composer.createDiv({ cls: "cited-input-bar" });
    this.scopeBtn = bar.createEl("button", { cls: "cited-scope", attr: { type: "button", "aria-haspopup": "menu" } });
    this.scopeBtn.addEventListener("click", (e) => this.openScopeMenu(e));
    this.renderScope();

    this.inputEl = bar.createEl("textarea", {
      cls: "cited-input",
      attr: { rows: "1", placeholder: "Ask a question about your notes…", "aria-label": "Question" },
    });
    // Reaching for the question box is the signal to get claude ready: it
    // starts while the question is being typed.
    this.inputEl.addEventListener("focus", () => this.schedulePrewarm(0));
    this.inputEl.addEventListener("input", () => this.fitInput());
    this.inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        this.submit();
      } else if (e.key === "Escape" && this.plugin.conversationStore.isLoading()) {
        e.preventDefault();
        this.plugin.conversationStore.stop();
      }
    });

    // Quick model switch: the same setting as Settings > Model.
    this.modelSelect = bar.createEl("select", { cls: "dropdown cited-model", attr: { "aria-label": "Model" } });
    this.modelSelect.addEventListener("change", () => {
      this.plugin.settings.model = this.modelSelect.value;
      void this.plugin.saveSettings();
      this.schedulePrewarm(PREWARM_AFTER_RENDER_MS);
    });

    this.sendBtn = bar.createEl("button", { cls: "cited-send mod-cta", attr: { type: "button" } });
    this.sendBtn.addEventListener("click", () => {
      if (this.plugin.conversationStore.isLoading()) this.plugin.conversationStore.stop();
      else this.submit();
    });

    this.hintEl = composer.createDiv({ cls: "cited-composer-hint" });
  }

  /** Grows the question box with what's typed, up to INPUT_MAX_HEIGHT. */
  private fitInput(): void {
    const input = this.inputEl;
    input.setCssStyles({ height: "" });
    input.setCssStyles({ height: `${Math.min(input.scrollHeight, INPUT_MAX_HEIGHT)}px` });
  }

  private renderScope(): void {
    const button = this.scopeBtn;
    const scope = this.scopePath;
    button.empty();
    button.toggleClass("is-scoped", scope !== "");
    setIcon(button.createSpan({ cls: "cited-scope-icon", attr: { "aria-hidden": "true" } }), "folder");
    button.createSpan({ cls: "cited-scope-label", text: scope ? (scope.split("/").pop() ?? scope) : "Vault" });
    setIcon(button.createSpan({ cls: "cited-scope-icon", attr: { "aria-hidden": "true" } }), "chevron-down");
    const where = scope ? `Searching ${scope}` : "Searching the whole vault";
    button.setAttribute("aria-label", `${where}. Change folder`);
  }

  /** Whole vault, the current note's folder, or any folder picked by name. */
  private openScopeMenu(e: MouseEvent): void {
    const scope = this.scopePath;
    const menu = new Menu();
    menu.addItem((item) => item.setTitle("Whole vault").setIcon("vault").setChecked(scope === "").onClick(() => this.setScope("")));
    if (scope) {
      menu.addItem((item) => item.setTitle(scope).setIcon("folder").setChecked(true).onClick(() => this.focusInput()));
    }
    const current = this.currentNoteFolder();
    if (current !== null && current !== scope) {
      menu.addItem((item) =>
        item
          .setTitle(current ? `Current note's folder (${current})` : "Current note's folder (vault root)")
          .setIcon("locate")
          .onClick(() => this.setScope(current))
      );
    }
    menu.addSeparator();
    menu.addItem((item) =>
      item
        .setTitle("Choose a folder…")
        .setIcon("folder-search")
        .onClick(() => new FolderPicker(this.app, (folder) => this.setScope(folder.path)).open())
    );
    // Opened from the keyboard there's no pointer position: anchor to the button.
    const rect = this.scopeBtn.getBoundingClientRect();
    if (e.detail === 0) menu.showAtPosition({ x: rect.left, y: rect.top });
    else menu.showAtMouseEvent(e);
  }

  /** The folder of the note last worked in ("" at the vault root), or null
   *  with no note open. */
  private currentNoteFolder(): string | null {
    const view = this.app.workspace.getMostRecentLeaf()?.view;
    const file = view && "file" in view ? (view as { file: TFile | null }).file : this.app.workspace.getActiveFile();
    if (!file) return null;
    return file.parent && !file.parent.isRoot() ? file.parent.path : "";
  }

  private renderContextRow(): void {
    const row = this.contextRow;
    row.empty();
    row.toggle(this.context !== null);
    if (!this.context) return;
    const chip = row.createDiv({ cls: "cited-chip cited-context-chip" });
    setIcon(chip.createSpan({ cls: "cited-chip-icon" }), this.context.kind === "note" ? "file-text" : "text-select");
    chip.createSpan({ text: contextLabel(this.context) });
    if (this.context.kind === "selection" && this.context.text) chip.setAttribute("aria-label", this.context.text.slice(0, 300));
    iconButton(chip, "x", "Don't ask about this").addEventListener("click", () => this.setContext(null));
  }

  private updateComposer(loading: boolean): void {
    this.scopeBtn.disabled = loading;
    this.modelSelect.disabled = loading;
    this.hintEl.setText(loading ? "Esc to stop" : "Enter to ask · Shift+Enter for a new line");
    this.sendBtn.empty();
    this.sendBtn.toggleClass("is-stop", loading);
    this.sendBtn.setAttribute("aria-label", loading ? "Stop (Esc)" : "Ask (Enter)");
    setIcon(this.sendBtn, loading ? "square" : "arrow-up");

    const current = this.plugin.settings.model;
    const options = current in MODEL_OPTIONS ? MODEL_OPTIONS : { ...MODEL_OPTIONS, [current]: current };
    this.modelSelect.empty();
    for (const [value, label] of Object.entries(options)) {
      this.modelSelect.createEl("option", { value, text: value ? (label.split(":")[0] ?? label) : "Default" });
    }
    this.modelSelect.value = current;
  }

  /** A failed or stopped question goes back into the box, with its folder
   *  and context, instead of having to be retyped. */
  private restoreUnanswered(loading: boolean): void {
    const request = this.plugin.conversationStore.getUnanswered();
    if (loading || !request || request === this.restoredRequest) return;
    this.restoredRequest = request;
    if (this.inputEl.value.trim()) return;
    this.inputEl.value = request.question;
    this.fitInput();
    this.scopePath = request.scopePath ?? "";
    this.renderScope();
    this.setContext(request.context ?? null);
  }

  /** Asks the plugin to start claude ahead of the next question, for the
   *  folder currently picked. Debounced, so a burst of changes starts one
   *  process. */
  private schedulePrewarm(delayMs: number): void {
    if (this.prewarmTimer !== null) window.clearTimeout(this.prewarmTimer);
    this.prewarmTimer = window.setTimeout(() => {
      this.prewarmTimer = null;
      void this.plugin.prewarm(this.normalizedScope());
    }, delayMs);
  }

  private normalizedScope(): string | null {
    return this.scopePath || null;
  }

  private submit(): void {
    const store = this.plugin.conversationStore;
    if (store.isLoading()) return;
    const question = this.inputEl.value.trim();
    if (!question) return;
    if (this.prewarmTimer !== null) window.clearTimeout(this.prewarmTimer);
    this.prewarmTimer = null;
    this.inputEl.value = "";
    this.fitInput();
    const context = this.context ?? undefined;
    this.setContext(null);
    void store.askQuestion({ question, scopePath: this.normalizedScope(), context });
  }
}

function contextLabel(context: QuestionContext): string {
  const name = context.path.split("/").pop() ?? context.path;
  return context.kind === "note" ? `about ${name}` : `about a passage in ${name}`;
}
