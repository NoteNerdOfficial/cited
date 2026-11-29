import { ItemView, setIcon, WorkspaceLeaf } from "obsidian";
import { Citation, CitedAnswer, Claim } from "../model";
import { claimNumbers, ClaimStrength, claimStrength } from "../citations/markers";
import { openCitation } from "../citations/openCitation";
import { stripMarkdown } from "../util/stripMarkdown";
import { iconButton, renderExcerpt } from "../ui/excerpt";
import { renderCitationNotes, renderSignal, renderStrength, showsOwnKind, STRENGTH_LABEL, STRENGTHS } from "../ui/strength";
import type CitedPlugin from "../main";

export const CITED_VIEW_TYPE = "cited-results";

/** Characters of context shown on each side of a cited passage. */
const EXCERPT_CONTEXT = 160;

/** Distinct notes cited across `turns`. */
function noteCount(turns: CitedAnswer[]): number {
  return new Set(turns.flatMap((t) => t.claims.flatMap((c) => c.citations.map((ci) => ci.file)))).size;
}

function plural(n: number, one: string): string {
  return `${n} ${n === 1 ? one : `${one}s`}`;
}

/** A button that expands/collapses `body`, with the right ARIA state. */
function disclosure(button: HTMLElement, body: HTMLElement, expanded: boolean): void {
  button.setAttribute("aria-expanded", String(expanded));
  button.toggleClass("is-expanded", expanded);
  body.toggle(expanded);
}

export class CitedView extends ItemView {
  // Persisted across re-renders (the panel rebuilds its DOM on every store
  // "change") so an unrelated event doesn't re-collapse what the user
  // opened. Ids are unique across turns, so these never clash.
  private expandedClaimIds = new Set<string>();
  /** Turn sections default open; this tracks the ones collapsed. */
  private collapsedTurnIds = new Set<string>();
  /** To spot a new answer (or another conversation) arriving. */
  private seenConversationId: string | null = null;
  private seenTurnCount = 0;
  /** Show only claims of this strength (null: all), in every answer. */
  private strengthFilter: ClaimStrength | null = null;

  constructor(leaf: WorkspaceLeaf, private plugin: CitedPlugin) {
    super(leaf);
  }

  getViewType(): string {
    return CITED_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "Cited sources";
  }

  getIcon(): string {
    return "quote-glyph";
  }

  async onOpen(): Promise<void> {
    this.plugin.conversationStore.on("change", this.render);
    this.plugin.conversationStore.on("focus-claim", this.handleFocusClaim);
    this.render();
  }

  async onClose(): Promise<void> {
    this.plugin.conversationStore.off("change", this.render);
    this.plugin.conversationStore.off("focus-claim", this.handleFocusClaim);
  }

  private handleFocusClaim = (claimId: string): void => {
    this.expandedClaimIds.add(claimId);
    const turn = this.plugin.conversationStore.getConversation().turns.find((t) => t.claims.some((c) => c.id === claimId));
    if (turn) this.collapsedTurnIds.delete(turn.turnId);
    // A claim picked in the answer must be visible, whatever the filter.
    const claim = turn?.claims.find((c) => c.id === claimId);
    if (claim && this.strengthFilter && claimStrength(claim.citations) !== this.strengthFilter) this.strengthFilter = null;
    this.render();
    const row = this.contentEl.querySelector<HTMLElement>(`[data-claim-id="${CSS.escape(claimId)}"]`);
    row?.scrollIntoView({ behavior: "smooth", block: "center" });
    row?.addClass("is-flashing");
    window.setTimeout(() => row?.removeClass("is-flashing"), 1500);
  };

  private render = (): void => {
    const container = this.contentEl;
    const scrollTop = container.scrollTop;
    container.empty();
    container.addClass("cited-view");

    const conversation = this.plugin.conversationStore.getConversation();
    const turnsWithClaims = conversation.turns.filter((t) => t.claims.length > 0);
    this.collapseEarlierTurns(conversation.id, turnsWithClaims);

    if (turnsWithClaims.length === 0) {
      const empty = container.createDiv({ cls: "cited-empty" });
      empty.createDiv({ cls: "cited-empty-title", text: "Sources" });
      empty.createEl("p", { text: "The passages behind each answer show up here, grouped by the claim they support." });
      return;
    }

    this.renderPanelHead(container, turnsWithClaims);
    for (const turn of turnsWithClaims) this.renderTurn(container, turn);
    container.scrollTop = scrollTop;
  };

  /** Only the latest answer's sources start open: when a new answer
   *  arrives, or another conversation is opened, earlier ones collapse. */
  private collapseEarlierTurns(conversationId: string, turns: CitedAnswer[]): void {
    const changedConversation = conversationId !== this.seenConversationId;
    if (changedConversation || turns.length > this.seenTurnCount) {
      if (changedConversation) this.collapsedTurnIds.clear();
      for (const turn of turns.slice(0, -1)) this.collapsedTurnIds.add(turn.turnId);
      const latest = turns[turns.length - 1];
      if (latest) this.collapsedTurnIds.delete(latest.turnId);
    }
    this.seenConversationId = conversationId;
    this.seenTurnCount = turns.length;
  }

  /** One collapsible section per question, so a long conversation doesn't
   *  turn into one undifferentiated list. */
  private renderTurn(container: HTMLElement, turn: CitedAnswer): void {
    const expanded = !this.collapsedTurnIds.has(turn.turnId);
    const section = container.createDiv({ cls: "cited-section" });
    const header = section.createEl("button", { cls: "cited-section-header", attr: { type: "button" } });
    setIcon(header.createSpan({ cls: "cited-chevron" }), "chevron-right");
    const text = header.createDiv({ cls: "cited-section-text" });
    text.createDiv({ cls: "cited-section-question", text: turn.question, attr: { title: turn.question } });
    const numbers = claimNumbers(turn);
    const filter = this.strengthFilter;
    // Always in answer order, so the numbers read alongside the answer.
    const shown = turn.claims
      .filter((c) => !filter || claimStrength(c.citations) === filter)
      .sort((a, b) => (numbers.get(a.id) ?? 0) - (numbers.get(b.id) ?? 0));
    const claims = filter ? `${shown.length} of ${plural(turn.claims.length, "claim")}` : plural(turn.claims.length, "claim");
    const meta = [claims, plural(noteCount([turn]), "note"), ...(turn.scopePath ? [`in ${turn.scopePath}`] : [])];
    text.createDiv({ cls: "cited-section-meta", text: meta.join(" · ") });

    const body = section.createDiv({ cls: "cited-section-body" });
    const list = body.createDiv({ cls: "cited-claims" });
    for (const claim of shown) this.renderClaim(list, claim, numbers.get(claim.id) ?? 0);
    if (shown.length === 0 && this.strengthFilter) {
      list.createDiv({ cls: "cited-claims-empty", text: `No ${this.strengthFilter} claims in this answer.` });
    }

    disclosure(header, body, expanded);
    header.addEventListener("click", () => {
      const next = this.collapsedTurnIds.has(turn.turnId);
      if (next) this.collapsedTurnIds.delete(turn.turnId);
      else this.collapsedTurnIds.add(turn.turnId);
      disclosure(header, body, next);
    });
  }

  /** The panel's title, what the conversation's sources add up to, and
   *  chips that show one strength only ("All 22 · Strong 9 · Weak 13"),
   *  across every answer. */
  private renderPanelHead(container: HTMLElement, turns: CitedAnswer[]): void {
    const head = container.createDiv({ cls: "cited-panel-head" });
    head.createDiv({ cls: "cited-panel-title", text: "Sources" });

    const claims = turns.flatMap((t) => t.claims);
    const scopes = new Set(turns.map((t) => t.scopePath));
    const scope = scopes.size === 1 ? [...scopes][0] : null;
    const summary = [
      turns.length === 1 ? `${plural(claims.length, "claim")} from ${plural(noteCount(turns), "note")}` : `${plural(claims.length, "claim")} across ${turns.length} answers`,
      ...(turns.length > 1 ? [plural(noteCount(turns), "note")] : []),
      ...(scope ? [`in ${scope}`] : []),
    ];
    head.createDiv({ cls: "cited-panel-summary", text: summary.join(" · ") });

    const bar = head.createDiv({ cls: "cited-filter", attr: { role: "toolbar", "aria-label": "Show claims of one strength" } });
    const chip = (label: string, count: number, value: ClaimStrength | null) => {
      const on = this.strengthFilter === value;
      const button = bar.createEl("button", { cls: "cited-filter-chip", attr: { type: "button", "aria-pressed": String(on) } });
      if (value) renderSignal(button, value);
      button.createSpan({ text: label });
      button.createSpan({ cls: "cited-filter-count", text: String(count) });
      button.addEventListener("click", () => {
        this.strengthFilter = on ? null : value;
        this.render();
      });
    };
    chip("All", claims.length, null);
    for (const strength of STRENGTHS) {
      const count = claims.filter((c) => claimStrength(c.citations) === strength).length;
      if (count || this.strengthFilter === strength) chip(STRENGTH_LABEL[strength], count, strength);
    }
  }

  /** A claim expands to its passages; expanding it also points it out in
   *  the answer. */
  private renderClaim(list: HTMLElement, claim: Claim, n: number): void {
    const expanded = this.expandedClaimIds.has(claim.id);
    const row = list.createDiv({ cls: "cited-claim" });
    row.dataset.claimId = claim.id;

    const summary = row.createEl("button", { cls: "cited-claim-summary", attr: { type: "button" } });
    summary.createSpan({ cls: "cited-claim-number", text: String(n) });
    const info = summary.createDiv({ cls: "cited-claim-info" });
    info.createDiv({ cls: "cited-claim-text", text: stripMarkdown(claim.text) });
    renderStrength(info, claim);
    setIcon(summary.createSpan({ cls: "cited-chevron" }), "chevron-right");

    const body = row.createDiv({ cls: "cited-claim-body" });
    for (const citation of claim.citations) this.renderCitation(body, citation, showsOwnKind(claim, citation));

    row.toggleClass("is-expanded", expanded);
    disclosure(summary, body, expanded);
    summary.addEventListener("click", () => {
      const next = !this.expandedClaimIds.has(claim.id);
      if (next) this.expandedClaimIds.add(claim.id);
      else this.expandedClaimIds.delete(claim.id);
      row.toggleClass("is-expanded", next);
      disclosure(summary, body, next);
      if (next) this.plugin.conversationStore.revealClaim(claim.id);
    });
  }

  /** One source: the note (opens at the passage), its folder, how it
   *  checked out, and the passage itself. */
  private renderCitation(container: HTMLElement, citation: Citation, showKind: boolean): void {
    const row = container.createDiv({ cls: "cited-citation" });
    const head = row.createDiv({ cls: "cited-citation-head" });

    const name = citation.file.split("/").pop() ?? citation.file;
    const folder = citation.file.includes("/") ? citation.file.slice(0, citation.file.lastIndexOf("/")) : "";
    const link = head.createEl("button", { cls: "cited-file-link", attr: { type: "button", "aria-label": `Open ${citation.file} at the passage` } });
    link.createSpan({ cls: "cited-file-name", text: name.replace(/\.md$/, "") });
    if (folder) link.createSpan({ cls: "cited-file-folder", text: folder });
    link.addEventListener("click", (e) => void openCitation(this.app, citation, e.metaKey || e.ctrlKey));

    renderCitationNotes(head, citation, showKind);
    iconButton(head, "arrow-up-right", "Open in a new tab", "cited-open").addEventListener("click", () => void openCitation(this.app, citation, true));

    renderExcerpt(row, citation, EXCERPT_CONTEXT);
  }
}
