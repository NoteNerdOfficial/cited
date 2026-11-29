import { Component, ItemView, MarkdownRenderer, Notice, setIcon, TFile, WorkspaceLeaf } from "obsidian";
import { CitedAnswer, QueryTimings, QuestionContext } from "../model";
import { LivePhase, visibleAnswerText } from "../claude/streamText";
import { claimNumbers, tallyCitations } from "../citations/markers";
import { decorateAnswer } from "../citations/decorate";
import { copyAnswerWithCitations, exportAnswerToNote, insertAnswerAtCursor } from "../export/exportToNote";
import { FolderSuggest } from "../ui/FolderSuggest";
import { ClaimPopover } from "../ui/ClaimPopover";
import { iconButton } from "../ui/excerpt";
import { errorMessage } from "../util/errors";
import type CitedPlugin from "../main";
import { MODEL_OPTIONS } from "../settings";

export const CHAT_VIEW_TYPE = "cited-chat";

const LIVE_RENDER_MS = 80;
const PREWARM_AFTER_RENDER_MS = 300;
const PREWARM_AFTER_TYPING_MS = 900;
const FOCUS_HIGHLIGHT_MS = 2500;
const LIVE_STEPS_SHOWN = 5;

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
}

/** The CSS Custom Highlight API: underlines sourced text without wrapping
 *  it in elements (which would fight with the rendered markdown). */
interface HighlightLike {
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
  private scopeInput!: HTMLInputElement;
  private scopeClear!: HTMLButtonElement;
  private modelSelect!: HTMLSelectElement;
  private sendBtn!: HTMLButtonElement;
  private contextRow!: HTMLElement;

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
  private focusTimer: number | null = null;
  private wasLoading = false;
  private restoredRequest: unknown = null;

  private popover: ClaimPopover;
  private sourced: HighlightLike | null = null;
  private focused: HighlightLike | null = null;

  constructor(leaf: WorkspaceLeaf, private plugin: CitedPlugin) {
    super(leaf);
    this.popover = new ClaimPopover(this.app);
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
    registry?.delete("cited-focus");
    if (this.prewarmTimer !== null) window.clearTimeout(this.prewarmTimer);
    if (this.focusTimer !== null) window.clearTimeout(this.focusTimer);
  }

  /** Puts the cursor in the question box (ribbon icon / command). */
  focusInput(): void {
    this.inputEl?.focus();
  }

  /** Narrows the next question to `folder` ("" for the whole vault). */
  setScope(folder: string): void {
    this.scopeInput.value = folder;
    this.updateScopeClear();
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
    this.focused = new win.Highlight();
    win.CSS.highlights.set("cited-sourced", this.sourced);
    win.CSS.highlights.set("cited-focus", this.focused);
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
    }
    this.turns.clear();
    this.focused?.clear();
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
        this.inputEl.focus();
        const gap = example.indexOf("…");
        if (gap !== -1) this.inputEl.setSelectionRange(gap, gap + 1);
      });
    }
    el.createEl("p", { cls: "cited-empty-hint", text: "Use the folder field below to ask about one folder only." });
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
    const rendered: RenderedTurn = { el: createDiv({ cls: "cited-turn" }), component, ranges: new Map() };
    this.turns.set(turn.turnId, rendered);
    const el = rendered.el;

    this.renderTurnMeta(el, turn.scopePath, turn.context);
    el.createDiv({ cls: "cited-turn-question", text: turn.question });
    const answerEl = el.createDiv({ cls: "cited-turn-answer" });
    if (turn.partial) {
      el.createDiv({
        cls: "cited-turn-note",
        text: "Claude ran out of search turns, so this answer is based on what it had found by then. Raise “Max search turns” in settings for a fuller search.",
      });
    }
    const footer = el.createDiv({ cls: "cited-turn-footer" });
    const summary = footer.createDiv({ cls: "cited-turn-summary" });
    this.renderTurnActions(footer.createDiv({ cls: "cited-turn-actions" }), turn);
    if (turn.steps?.length) this.renderTrail(el, turn.steps);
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
        },
        onHoverEnd: () => this.popover.scheduleHide(),
      });
      rendered.ranges = decorated.ranges;
      for (const range of decorated.ranges.values()) this.sourced?.add(range);
      this.renderSummary(summary, turn, decorated.coverage);
    });
    return rendered;
  }

  private renderTurnMeta(el: HTMLElement, scopePath: string | null, context: QuestionContext | undefined): void {
    if (!scopePath && !context) return;
    const meta = el.createDiv({ cls: "cited-turn-meta" });
    if (scopePath) meta.createSpan({ cls: "cited-chip", text: `in ${scopePath}` });
    if (context) meta.createSpan({ cls: "cited-chip", text: contextLabel(context) });
  }

  /** "6 of 9 sentences sourced · 12 quoted · 3 inferred · 1 quote not
   *  found · 6 files": how much of the answer is backed, at a glance. */
  private renderSummary(el: HTMLElement, turn: CitedAnswer, coverage: { covered: number; total: number }): void {
    el.empty();
    if (turn.claims.length === 0) {
      el.addClass("is-warning");
      el.setText(turn.droppedClaims ? "No sources: Claude's citations didn't check out against what it read." : "No sources: nothing in this answer is backed by a note.");
      return;
    }
    const tally = tallyCitations(turn);
    const parts: Array<{ text: string; cls?: string; help?: string }> = [];
    if (coverage.total > 0) {
      parts.push({
        text: `${coverage.covered} of ${plural(coverage.total, "sentence")} sourced`,
        cls: coverage.covered < coverage.total ? "is-partial" : undefined,
        help: "Underlined text is backed by a source; the rest isn't.",
      });
    }
    if (tally.quoted) parts.push({ text: `${tally.quoted} quoted` });
    if (tally.inferred) parts.push({ text: `${tally.inferred} inferred` });
    if (tally.notFound) parts.push({ text: `${tally.notFound} quote${tally.notFound === 1 ? "" : "s"} not found`, cls: "is-warning" });
    parts.push({ text: plural(tally.files, "file") });
    if (turn.droppedClaims) {
      parts.push({
        text: `${plural(turn.droppedClaims, "claim")} dropped`,
        cls: "is-warning",
        help: "Claude cited notes it never opened (or outside the folder) for these; they were removed.",
      });
    }
    parts.forEach((part, i) => {
      if (i > 0) el.appendText(" · ");
      const span = el.createSpan({ text: part.text, cls: part.cls });
      if (part.help) span.setAttribute("aria-label", part.help);
    });
  }

  private renderTurnActions(el: HTMLElement, turn: CitedAnswer): void {
    const run = (action: () => Promise<void>, what: string) => () =>
      void action().catch((err: unknown) => new Notice(`Cited: ${what} failed: ${errorMessage(err)}`));
    iconButton(el, "copy", "Copy with sources").addEventListener("click", run(() => copyAnswerWithCitations(this.app, turn), "copy"));
    iconButton(el, "text-cursor-input", "Insert into the last note at the cursor").addEventListener(
      "click",
      run(() => insertAnswerAtCursor(this.app, turn), "insert")
    );
    iconButton(el, "file-plus-2", "Export to a new note").addEventListener(
      "click",
      run(() => exportAnswerToNote(this.app, turn, this.plugin.settings.citationsFolder), "export")
    );
  }

  /** The searches and reads behind an answer, collapsed by default. */
  private renderTrail(el: HTMLElement, steps: string[]): void {
    const details = el.createEl("details", { cls: "cited-trail" });
    details.createEl("summary", { text: `How Claude searched (${plural(steps.length, "step")})` });
    const list = details.createEl("ol");
    for (const step of steps) list.createEl("li", { text: step });
  }

  /** Underlines one claim more strongly for a moment and scrolls to it --
   *  from a marker click, or a claim picked in the sources panel. */
  private flashClaim(claimId: string): Range | null {
    let range: Range | null = null;
    for (const turn of this.turns.values()) range = turn.ranges.get(claimId) ?? range;
    if (!range || !this.focused) return range;
    this.focused.clear();
    this.focused.add(range);
    if (this.focusTimer !== null) window.clearTimeout(this.focusTimer);
    this.focusTimer = window.setTimeout(() => this.focused?.clear(), FOCUS_HIGHLIGHT_MS);
    return range;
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
    this.renderTurnMeta(el, scopePath, context);
    el.createDiv({ cls: "cited-turn-question", text: question });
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
    else label = `Searching your notes · turn ${progress.turn}`;
    head.createSpan({ cls: "cited-progress-label", text: label });
    const stop = head.createEl("button", { cls: "cited-btn", text: "Stop", attr: { type: "button" } });
    stop.addEventListener("click", () => this.plugin.conversationStore.stop());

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

    const row = composer.createDiv({ cls: "cited-input-row" });
    this.inputEl = row.createEl("textarea", {
      cls: "cited-input",
      attr: { rows: "2", placeholder: "Ask a question about your notes…", "aria-label": "Question" },
    });
    // Reaching for the question box is the signal to get claude ready: it
    // starts while the question is being typed.
    this.inputEl.addEventListener("focus", () => this.schedulePrewarm(0));
    this.inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        this.submit();
      } else if (e.key === "Escape" && this.plugin.conversationStore.isLoading()) {
        e.preventDefault();
        this.plugin.conversationStore.stop();
      }
    });
    this.sendBtn = row.createEl("button", { cls: "cited-send mod-cta", attr: { type: "button" } });
    this.sendBtn.addEventListener("click", () => {
      if (this.plugin.conversationStore.isLoading()) this.plugin.conversationStore.stop();
      else this.submit();
    });

    const options = composer.createDiv({ cls: "cited-options" });
    const scope = options.createDiv({ cls: "cited-scope" });
    setIcon(scope.createSpan({ cls: "cited-scope-icon", attr: { "aria-hidden": "true" } }), "folder");
    this.scopeInput = scope.createEl("input", {
      cls: "cited-scope-input",
      attr: { type: "text", placeholder: "Whole vault", "aria-label": "Search in folder" },
    });
    this.scopeInput.addEventListener("input", () => {
      this.updateScopeClear();
      this.schedulePrewarm(PREWARM_AFTER_TYPING_MS);
    });
    new FolderSuggest(this.app, this.scopeInput);
    this.scopeClear = iconButton(scope, "x", "Search the whole vault", "cited-scope-clear");
    this.scopeClear.addEventListener("click", () => this.setScope(""));
    iconButton(options, "locate", "Search the current note's folder").addEventListener("click", () => {
      const file = this.app.workspace.getMostRecentLeaf()?.view;
      const current = file && "file" in file ? (file as { file: TFile | null }).file : this.app.workspace.getActiveFile();
      if (!current) {
        new Notice("Cited: open a note first.");
        return;
      }
      this.setScope(current.parent && !current.parent.isRoot() ? current.parent.path : "");
    });
    this.updateScopeClear();

    // Quick model switch: the same setting as Settings > Model.
    this.modelSelect = options.createEl("select", { cls: "dropdown cited-model", attr: { "aria-label": "Model" } });
    this.modelSelect.addEventListener("change", () => {
      this.plugin.settings.model = this.modelSelect.value;
      void this.plugin.saveSettings();
      this.schedulePrewarm(PREWARM_AFTER_RENDER_MS);
    });
  }

  private updateScopeClear(): void {
    this.scopeClear.toggle(this.scopeInput.value.trim() !== "");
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
    this.scopeInput.disabled = loading;
    this.modelSelect.disabled = loading;
    this.sendBtn.empty();
    this.sendBtn.toggleClass("is-stop", loading);
    this.sendBtn.setAttribute("aria-label", loading ? "Stop (Esc)" : "Ask (Enter)");
    setIcon(this.sendBtn, loading ? "square" : "arrow-up");

    const current = this.plugin.settings.model;
    const options = current in MODEL_OPTIONS ? MODEL_OPTIONS : { ...MODEL_OPTIONS, [current]: current };
    this.modelSelect.empty();
    for (const [value, label] of Object.entries(options)) {
      this.modelSelect.createEl("option", { value, text: label.split(":")[0] ?? label });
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
    this.scopeInput.value = request.scopePath ?? "";
    this.updateScopeClear();
    this.setContext(request.context ?? null);
  }

  /** Asks the plugin to start claude ahead of the next question, for the
   *  scope currently typed. Debounced: typing a folder name shouldn't start
   *  a process per keystroke. */
  private schedulePrewarm(delayMs: number): void {
    if (this.prewarmTimer !== null) window.clearTimeout(this.prewarmTimer);
    this.prewarmTimer = window.setTimeout(() => {
      this.prewarmTimer = null;
      void this.plugin.prewarm(this.normalizedScope());
    }, delayMs);
  }

  private normalizedScope(): string | null {
    return this.scopeInput.value.trim().replace(/^\/+|\/+$/g, "") || null;
  }

  private submit(): void {
    const store = this.plugin.conversationStore;
    if (store.isLoading()) return;
    const question = this.inputEl.value.trim();
    if (!question) return;
    if (this.prewarmTimer !== null) window.clearTimeout(this.prewarmTimer);
    this.prewarmTimer = null;
    this.inputEl.value = "";
    const context = this.context ?? undefined;
    this.setContext(null);
    void store.askQuestion({ question, scopePath: this.normalizedScope(), context });
  }
}

function contextLabel(context: QuestionContext): string {
  const name = context.path.split("/").pop() ?? context.path;
  return context.kind === "note" ? `about ${name}` : `about a passage in ${name}`;
}
