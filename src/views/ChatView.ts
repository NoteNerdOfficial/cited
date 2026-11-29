import { Component, ItemView, MarkdownRenderer, Notice, WorkspaceLeaf } from "obsidian";
import { CitedAnswer, QueryTimings } from "../model";
import { LivePhase, visibleAnswerText } from "../claude/streamText";
import type { PendingTurn } from "../state/ConversationStore";
import { insertDomMarkers } from "../citations/markers";
import { exportAnswerToNote } from "../export/exportToNote";
import { ConversationHistoryModal } from "../modals/ConversationHistoryModal";
import { FolderSuggest } from "../ui/FolderSuggest";
import { errorMessage } from "../util/errors";
import type CitedPlugin from "../main";
import { MODEL_OPTIONS } from "../settings";

export const CHAT_VIEW_TYPE = "cited-chat";

const LIVE_RENDER_MS = 80;
const PREWARM_AFTER_RENDER_MS = 300;
const PREWARM_AFTER_TYPING_MS = 900;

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

export class ChatView extends ItemView {
  private inputEl: HTMLTextAreaElement | null = null;
  // Preserved across re-renders (full rebuild on every store "change", same
  // as PendingChangesView) so an external event -- e.g. markFileStale
  // firing because the user edited an unrelated note in another pane --
  // doesn't wipe out a question they're mid-typing here.
  private draftText = "";
  // Per-question, not per-conversation: the user can narrow or widen scope
  // freely between questions in the same conversation. Empty string means
  // the whole vault. Preserved across re-renders for the same reason as
  // draftText above.
  private draftScopePath = "";

  // The answer being streamed in. The element outlives full re-renders (it's
  // re-attached, not rebuilt) so a progress update mid-answer doesn't make
  // the text flicker. Markdown is re-rendered at most every LIVE_RENDER_MS.
  private historyEl: HTMLElement | null = null;
  private liveAnswerEl: HTMLElement | null = null;
  private liveComponent: Component | null = null;
  private liveRenderedText = "";
  private liveRenderSeq = 0;
  private liveRenderTimer: number | null = null;
  private livePhase: LivePhase = "searching";
  private prewarmTimer: number | null = null;
  // To spot a question finishing (loading -> not loading) across renders.
  private wasLoading = false;

  constructor(leaf: WorkspaceLeaf, private plugin: CitedPlugin) {
    super(leaf);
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
    this.plugin.conversationStore.on("change", this.render);
    this.plugin.conversationStore.on("stream", this.onStream);
    this.render();
  }

  async onClose(): Promise<void> {
    this.plugin.conversationStore.off("change", this.render);
    this.plugin.conversationStore.off("stream", this.onStream);
    this.resetLiveAnswer();
    if (this.prewarmTimer !== null) window.clearTimeout(this.prewarmTimer);
  }

  /** Puts the cursor in the question box (ribbon icon / command). */
  focusInput(): void {
    this.inputEl?.focus();
  }

  private render = (): void => {
    const container = this.contentEl;
    container.empty();
    container.addClass("cited-chat-view");

    const header = container.createDiv({ cls: "cited-chat-header" });
    header.createEl("span", { text: "Cited", cls: "cited-chat-title" });

    const headerActions = header.createDiv({ cls: "cited-chat-header-actions" });
    headerActions
      .createEl("button", { text: "History", cls: "cited-btn-outline" })
      .addEventListener("click", () => this.openHistory());
    headerActions
      .createEl("button", { text: "New conversation", cls: "cited-btn-solid" })
      .addEventListener("click", () => void this.plugin.conversationStore.startNewConversation());

    const history = container.createDiv({ cls: "cited-chat-history" });
    this.historyEl = history;
    const conversation = this.plugin.conversationStore.getConversation();
    const loading = this.plugin.conversationStore.isLoading();
    const pending = loading ? this.plugin.conversationStore.getPending() : null;
    if (!pending) this.resetLiveAnswer();

    if (conversation.turns.length === 0 && !loading) {
      history.createDiv({ cls: "cited-status", text: "Ask a question about your vault to get started." });
    }

    for (const turn of conversation.turns) {
      this.renderTurn(history, turn);
    }

    const error = this.plugin.conversationStore.getError();
    if (error) history.createDiv({ cls: "cited-status cited-status-error", text: `Error: ${error}` });
    if (pending) this.renderPendingTurn(history, pending);
    if (loading) this.renderProgress(history);

    // Keep the latest turn in view after every re-render, not just after
    // submitting a question -- a stale-badge update should still surface a
    // freshly-appended turn if the user scrolled up in the meantime.
    history.scrollTop = history.scrollHeight;

    this.renderInputRow(container, loading);
    // An answer just finished: a follow-up is likely, so keep claude ready.
    // Merely opening the panel (or Obsidian restoring it at launch) doesn't
    // start anything -- that waits until the question box is focused.
    if (this.wasLoading && !loading) this.schedulePrewarm(PREWARM_AFTER_RENDER_MS);
    this.wasLoading = loading;
  };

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
    return this.draftScopePath.trim().replace(/^\/+|\/+$/g, "") || null;
  }

  /** Live "how far along is it" status while a query is running, built from
   *  ConversationStore's progress state (populated turn-by-turn as the
   *  stream-json log arrives -- see queryVault.ts's runVaultQuery). Falls
   *  back to a generic message before the first assistant turn has streamed
   *  in yet (there's always a brief gap while claude starts up). */
  private renderProgress(container: HTMLElement): void {
    const progress = this.plugin.conversationStore.getProgress();
    const wrapper = container.createDiv({ cls: "cited-status cited-progress" });

    if (this.livePhase !== "searching") {
      wrapper.createDiv({
        cls: "cited-progress-label",
        text: this.livePhase === "writing" ? "Writing the answer…" : "Attaching sources…",
      });
      return;
    }

    if (!progress) {
      wrapper.createDiv({ cls: "cited-progress-label", text: "Starting search…" });
      return;
    }

    // Claude's own turn accounting doesn't map 1:1 to one stream-json
    // "assistant" event per turn (a single turn can involve several), so the
    // raw turn count can run past maxTurns while the query is still
    // genuinely in progress. A percentage that's clamped at 100% for that
    // whole remaining stretch reads as frozen/stuck even though it isn't --
    // instead, once we're past the point our own count stops being a
    // reliable fraction, drop the percentage entirely and lean on the tool
    // description (which keeps changing turn-by-turn regardless) as the
    // "still actively working" signal instead of a stalled number.
    const overBudget = progress.turn > progress.maxTurns;
    const percent = Math.min(99, Math.round((progress.turn / progress.maxTurns) * 100));
    const bar = wrapper.createDiv({ cls: "cited-progress-bar" });
    const fill = bar.createDiv({ cls: "cited-progress-bar-fill" });
    fill.style.width = `${percent}%`;
    fill.toggleClass("is-wrapping-up", overBudget);
    wrapper.createDiv({
      cls: "cited-progress-label",
      text: overBudget ? `Wrapping up — ${progress.label}` : `${percent}% — ${progress.label}`,
    });
  }

  /** The question being answered, shown as soon as it's asked, with the
   *  answer filling in below it as Claude writes it. */
  private renderPendingTurn(container: HTMLElement, pending: PendingTurn): void {
    const turnEl = container.createDiv({ cls: "cited-turn is-pending" });
    if (pending.scopePath) {
      turnEl.createDiv({ cls: "cited-badge cited-badge-scope", text: `in ${pending.scopePath}` });
    }
    turnEl.createDiv({ cls: "cited-turn-question", text: pending.question });
    if (!this.liveAnswerEl) this.liveAnswerEl = createDiv({ cls: "cited-turn-answer cited-turn-answer-live" });
    turnEl.appendChild(this.liveAnswerEl);
    this.scheduleLiveRender();
  }

  private onStream = (): void => {
    const pending = this.plugin.conversationStore.getPending();
    if (!pending) return;
    const { phase } = visibleAnswerText(pending.answerText);
    if (phase !== this.livePhase) {
      // Rare (searching -> writing -> sources): worth a full re-render for
      // the progress label; the live answer element is re-attached as is.
      this.livePhase = phase;
      this.render();
      return;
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
    const nearBottom = history ? history.scrollHeight - history.scrollTop - history.clientHeight < 48 : false;
    el.replaceChildren(...Array.from(staging.childNodes));
    if (this.liveComponent) this.removeChild(this.liveComponent);
    this.liveComponent = component;
    if (history && nearBottom) history.scrollTop = history.scrollHeight;
  }

  private resetLiveAnswer(): void {
    if (this.liveRenderTimer !== null) window.clearTimeout(this.liveRenderTimer);
    this.liveRenderTimer = null;
    if (this.liveComponent) this.removeChild(this.liveComponent);
    this.liveComponent = null;
    this.liveAnswerEl = null;
    this.liveRenderedText = "";
    this.liveRenderSeq++;
    this.livePhase = "searching";
  }

  private renderTurn(container: HTMLElement, turn: CitedAnswer): void {
    const turnEl = container.createDiv({ cls: "cited-turn" });
    if (turn.scopePath) {
      turnEl.createDiv({ cls: "cited-badge cited-badge-scope", text: `in ${turn.scopePath}` });
    }
    turnEl.createDiv({ cls: "cited-turn-question", text: turn.question });

    const answerEl = turnEl.createDiv({ cls: "cited-turn-answer" });
    void MarkdownRenderer.render(this.app, turn.answer, answerEl, "", this).then(() => {
      insertDomMarkers(answerEl, turn.claims, (claimId) => this.plugin.conversationStore.focusClaim(claimId));
    });

    if (this.plugin.settings.showTimings && turn.timings) {
      turnEl.createDiv({ cls: "cited-turn-timings", text: formatTimings(turn.timings) });
    }

    if (turn.claims.length > 0) {
      const actions = turnEl.createDiv({ cls: "cited-turn-actions" });
      actions
        .createEl("button", { text: "Export to note", cls: "cited-btn-accent" })
        .addEventListener("click", () => {
          void exportAnswerToNote(this.app, turn, this.plugin.settings.citationsFolder).catch((err: unknown) => {
            new Notice(`Cited: export failed: ${errorMessage(err)}`);
          });
        });
    }
  }

  private renderInputRow(container: HTMLElement, loading: boolean): void {
    const scopeRow = container.createDiv({ cls: "cited-chat-scope-row" });
    scopeRow.createSpan({ cls: "cited-chat-scope-label", text: "Search in" });
    const scopeInput = scopeRow.createEl("input", {
      cls: "cited-chat-scope-input",
      attr: { type: "text", placeholder: "Entire vault" },
    });
    scopeInput.value = this.draftScopePath;
    scopeInput.disabled = loading;
    scopeInput.addEventListener("input", () => {
      this.draftScopePath = scopeInput.value;
      this.schedulePrewarm(PREWARM_AFTER_TYPING_MS);
    });
    new FolderSuggest(this.app, scopeInput);

    // Quick model switch: changes the same setting as Settings > Model, so
    // it sticks for later questions too.
    const modelSelect = scopeRow.createEl("select", { cls: "cited-chat-model-select dropdown", attr: { "aria-label": "Model" } });
    const current = this.plugin.settings.model;
    const options = current in MODEL_OPTIONS ? MODEL_OPTIONS : { ...MODEL_OPTIONS, [current]: current };
    for (const [value, label] of Object.entries(options)) {
      modelSelect.createEl("option", { value, text: label.split(":")[0] ?? label });
    }
    modelSelect.value = current;
    modelSelect.disabled = loading;
    modelSelect.addEventListener("change", () => {
      this.plugin.settings.model = modelSelect.value;
      void this.plugin.saveSettings();
      this.schedulePrewarm(PREWARM_AFTER_RENDER_MS);
    });

    const row = container.createDiv({ cls: "cited-chat-input-row" });
    const input = row.createEl("textarea", {
      cls: "cited-chat-input",
      attr: { rows: "2", placeholder: "Ask a question about your vault…" },
    });
    input.value = this.draftText;
    input.disabled = loading;
    input.addEventListener("input", () => {
      this.draftText = input.value;
    });
    // Reaching for the question box is the signal to get claude ready: it
    // starts while the question is being typed.
    input.addEventListener("focus", () => this.schedulePrewarm(0));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        this.submit();
      }
    });
    this.inputEl = input;

    const askBtn = row.createEl("button", { text: "Ask", cls: "cited-btn-solid" });
    askBtn.disabled = loading;
    askBtn.addEventListener("click", () => this.submit());
  }

  private submit(): void {
    if (this.plugin.conversationStore.isLoading()) return;
    const question = (this.inputEl?.value ?? "").trim();
    if (!question) return;
    if (this.prewarmTimer !== null) window.clearTimeout(this.prewarmTimer);
    this.prewarmTimer = null;
    this.draftText = "";
    void this.plugin.conversationStore.askQuestion(question, this.normalizedScope());
  }

  private openHistory(): void {
    const archived = this.plugin.conversationStore.listArchived();
    new ConversationHistoryModal(
      this.app,
      archived,
      (id) => this.plugin.conversationStore.openConversation(id),
      (id) => this.plugin.conversationStore.deleteConversation(id)
    ).open();
  }
}
