import { ItemView, setIcon, WorkspaceLeaf } from "obsidian";
import { Citation, CitedAnswer, Claim } from "../model";
import { claimNumbers } from "../citations/markers";
import { openCitation } from "../citations/openCitation";
import { stripMarkdown } from "../util/stripMarkdown";
import { iconButton, renderBadges, renderExcerpt } from "../ui/excerpt";
import type CitedPlugin from "../main";

export const CITED_VIEW_TYPE = "cited-results";

/** Characters of context shown on each side of a cited passage. */
const EXCERPT_CONTEXT = 160;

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
  private expandedCitationIds = new Set<string>();
  /** Turn sections default open; this tracks the ones collapsed. */
  private collapsedTurnIds = new Set<string>();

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

    if (turnsWithClaims.length === 0) {
      const empty = container.createDiv({ cls: "cited-empty" });
      empty.createDiv({ cls: "cited-empty-title", text: "Sources" });
      empty.createEl("p", { text: "The passages behind each answer show up here, grouped by the claim they support." });
      return;
    }

    for (const turn of turnsWithClaims) this.renderTurn(container, turn);
    container.scrollTop = scrollTop;
  };

  /** One collapsible section per question, so a long conversation doesn't
   *  turn into one undifferentiated list. */
  private renderTurn(container: HTMLElement, turn: CitedAnswer): void {
    const expanded = !this.collapsedTurnIds.has(turn.turnId);
    const section = container.createDiv({ cls: "cited-section" });
    const header = section.createEl("button", { cls: "cited-section-header", attr: { type: "button" } });
    setIcon(header.createSpan({ cls: "cited-chevron" }), "chevron-right");
    const text = header.createDiv({ cls: "cited-section-text" });
    text.createDiv({ cls: "cited-section-question", text: turn.question });

    const citations = turn.claims.flatMap((c) => c.citations);
    const fileCount = new Set(citations.map((c) => c.file)).size;
    const meta = [
      `${turn.claims.length} ${turn.claims.length === 1 ? "claim" : "claims"}`,
      `${fileCount} ${fileCount === 1 ? "file" : "files"}`,
      ...(turn.scopePath ? [`in ${turn.scopePath}`] : []),
    ];
    text.createDiv({ cls: "cited-section-meta", text: meta.join(" · ") });

    const list = section.createDiv({ cls: "cited-claims" });
    const numbers = claimNumbers(turn);
    const ordered = [...turn.claims].sort((a, b) => (numbers.get(a.id) ?? 0) - (numbers.get(b.id) ?? 0));
    for (const claim of ordered) this.renderClaim(list, claim, numbers.get(claim.id) ?? 0);

    disclosure(header, list, expanded);
    header.addEventListener("click", () => {
      const next = this.collapsedTurnIds.has(turn.turnId);
      if (next) this.collapsedTurnIds.delete(turn.turnId);
      else this.collapsedTurnIds.add(turn.turnId);
      disclosure(header, list, next);
    });
  }

  /** A claim expands to its sources; expanding it also points it out in
   *  the answer. */
  private renderClaim(list: HTMLElement, claim: Claim, n: number): void {
    const expanded = this.expandedClaimIds.has(claim.id);
    const row = list.createDiv({ cls: "cited-claim" });
    row.dataset.claimId = claim.id;

    const summary = row.createEl("button", { cls: "cited-claim-summary", attr: { type: "button" } });
    summary.createSpan({ cls: "cited-claim-number", text: String(n) });
    const info = summary.createDiv({ cls: "cited-claim-info" });
    info.createDiv({ cls: "cited-claim-text", text: stripMarkdown(claim.text) });
    const fileCount = new Set(claim.citations.map((c) => c.file)).size;
    const notFound = claim.citations.filter((c) => c.demoted).length;
    const deleted = claim.citations.filter((c) => c.missing).length;
    const changed = claim.citations.filter((c) => c.stale && !c.missing).length;
    const meta = info.createDiv({ cls: "cited-claim-meta" });
    meta.appendText(`${fileCount} ${fileCount === 1 ? "file" : "files"}`);
    if (notFound) meta.createSpan({ cls: "is-warning", text: ` · ${notFound} quote${notFound === 1 ? "" : "s"} not found` });
    if (changed) meta.createSpan({ cls: "is-warning", text: ` · ${changed} source${changed === 1 ? "" : "s"} changed` });
    if (deleted) meta.createSpan({ cls: "is-warning", text: ` · ${deleted} source${deleted === 1 ? "" : "s"} deleted` });
    setIcon(summary.createSpan({ cls: "cited-chevron" }), "chevron-right");

    const body = row.createDiv({ cls: "cited-claim-body" });
    for (const citation of claim.citations) this.renderCitation(body, citation);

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

  private renderCitation(container: HTMLElement, citation: Citation): void {
    const expanded = this.expandedCitationIds.has(citation.id);
    const row = container.createDiv({ cls: "cited-citation" });
    const head = row.createDiv({ cls: "cited-citation-head" });

    const toggle = head.createEl("button", { cls: "cited-citation-toggle", attr: { type: "button", "aria-label": "Show passage" } });
    setIcon(toggle, "chevron-right");

    const name = citation.file.split("/").pop() ?? citation.file;
    const folder = citation.file.includes("/") ? citation.file.slice(0, citation.file.lastIndexOf("/")) : "";
    const link = head.createEl("button", { cls: "cited-file-link", attr: { type: "button", "aria-label": `Open ${citation.file} at the passage` } });
    link.createSpan({ cls: "cited-file-name", text: name });
    if (folder) link.createSpan({ cls: "cited-file-folder", text: folder });
    link.addEventListener("click", (e) => void openCitation(this.app, citation, e.metaKey || e.ctrlKey));

    const badges = head.createDiv({ cls: "cited-badges" });
    renderBadges(badges, citation);
    iconButton(head, "arrow-up-right", "Open in a new tab", "cited-open").addEventListener(
      "click",
      () => void openCitation(this.app, citation, true)
    );

    const body = row.createDiv({ cls: "cited-citation-body" });
    renderExcerpt(body, citation, EXCERPT_CONTEXT);

    disclosure(toggle, body, expanded);
    row.toggleClass("is-expanded", expanded);
    toggle.addEventListener("click", () => {
      const next = !this.expandedCitationIds.has(citation.id);
      if (next) this.expandedCitationIds.add(citation.id);
      else this.expandedCitationIds.delete(citation.id);
      row.toggleClass("is-expanded", next);
      disclosure(toggle, body, next);
    });
  }
}
