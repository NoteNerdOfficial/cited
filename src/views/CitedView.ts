import { ItemView, setIcon, WorkspaceLeaf } from "obsidian";
import { Citation, CitedAnswer, Claim } from "../model";
import { CitationKind, citationKind, claimNumbers, ClaimStrength, claimStrength, weakestKind } from "../citations/markers";
import { openCitation } from "../citations/openCitation";
import { stripMarkdown } from "../util/stripMarkdown";
import { iconButton, renderExcerpt } from "../ui/excerpt";
import type CitedPlugin from "../main";

export const CITED_VIEW_TYPE = "cited-results";

/** Characters of context shown on each side of a cited passage. */
const EXCERPT_CONTEXT = 160;

const STRENGTH_LABEL: Record<ClaimStrength, string> = { strong: "Strong", moderate: "Moderate", weak: "Weak" };

/** How each citation checked out, in words. */
const KIND_LABEL: Record<CitationKind, { text: string; help: string }> = {
  quoted: { text: "quoted", help: "Found word for word in the note Claude read." },
  inferred: { text: "paraphrased", help: "A paraphrase of a passage found in the note." },
  unlocated: { text: "passage not found", help: "A paraphrase, but the passage it draws on couldn't be found in the note. Check it before relying on it." },
  "quote not found": { text: "quote not found", help: "Claude called this a quote, but it isn't in what Claude read. Check it before relying on it." },
};

function plural(n: number, one: string): string {
  return `${n} ${n === 1 ? one : `${one}s`}`;
}

/** Three rising bars, filled to the claim's strength. */
function signal(container: HTMLElement, strength: ClaimStrength): void {
  const el = container.createSpan({ cls: `cited-signal is-${strength}`, attr: { "aria-hidden": "true" } });
  for (let i = 0; i < 3; i++) el.createSpan();
}

/** "quoted in 2 notes", "paraphrased from 1 note", "passage not found in
 *  the note": why a claim got its strength. */
function strengthReason(claim: Claim): string {
  const kind = weakestKind(claim.citations);
  const notes = plural(new Set(claim.citations.map((c) => c.file)).size, "note");
  if (kind === "quoted") return `quoted in ${notes}`;
  if (kind === "inferred") return claim.citations.some((c) => citationKind(c) === "quoted") ? `partly paraphrased · ${notes}` : `paraphrased from ${notes}`;
  return kind === "unlocated" ? "passage not found in the note" : "quote not found in the note";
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
    this.collapseEarlierTurns(conversation.id, turnsWithClaims);

    if (turnsWithClaims.length === 0) {
      const empty = container.createDiv({ cls: "cited-empty" });
      empty.createDiv({ cls: "cited-empty-title", text: "Sources" });
      empty.createEl("p", { text: "The passages behind each answer show up here, grouped by the claim they support." });
      return;
    }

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

    // "3 strong · 1 moderate · 1 weak · 6 notes"
    const citations = turn.claims.flatMap((c) => c.citations);
    const fileCount = new Set(citations.map((c) => c.file)).size;
    const meta = text.createDiv({ cls: "cited-section-meta" });
    for (const strength of ["strong", "moderate", "weak"] as const) {
      const count = turn.claims.filter((c) => claimStrength(c.citations) === strength).length;
      if (!count) continue;
      const part = meta.createSpan({ cls: "cited-section-strength" });
      signal(part, strength);
      part.createSpan({ text: `${count} ${strength}` });
    }
    meta.createSpan({ text: plural(fileCount, "note") });
    if (turn.scopePath) meta.createSpan({ text: `in ${turn.scopePath}` });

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
    // How well the claim is backed, at a glance: its weakest citation.
    const strength = claimStrength(claim.citations);
    const meta = info.createDiv({ cls: `cited-claim-meta is-${strength}` });
    signal(meta, strength);
    meta.createSpan({ cls: "cited-claim-strength", text: STRENGTH_LABEL[strength] });
    meta.createSpan({ text: `· ${strengthReason(claim)}` });
    const deleted = claim.citations.filter((c) => c.missing).length;
    const changed = claim.citations.filter((c) => c.stale && !c.missing).length;
    if (changed) meta.createSpan({ cls: "cited-warning", text: `· ${changed} changed` });
    if (deleted) meta.createSpan({ cls: "cited-warning", text: `· ${deleted} deleted` });
    setIcon(summary.createSpan({ cls: "cited-chevron" }), "chevron-right");

    const body = row.createDiv({ cls: "cited-claim-body" });
    // Each passage's own kind is worth saying only when it adds something:
    // several sources, or one that differs from the claim's overall kind.
    const claimKind = weakestKind(claim.citations);
    for (const citation of claim.citations) this.renderCitation(body, citation, claim.citations.length > 1 || citationKind(citation) !== claimKind);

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

    const kind = citationKind(citation);
    const notes: Array<{ text: string; help: string; warn: boolean }> = [];
    if (showKind) notes.push({ ...KIND_LABEL[kind], warn: kind === "unlocated" || kind === "quote not found" });
    if (citation.missing) notes.push({ text: "deleted", help: "This note has been deleted or moved out of the vault since.", warn: true });
    else if (citation.stale) notes.push({ text: "changed", help: "This note has been edited since it was cited; the passage may differ now.", warn: true });
    for (const note of notes) {
      head.createSpan({ cls: `cited-citation-kind${note.warn ? " cited-warning" : ""}`, text: note.text, attr: { title: note.help } });
    }
    iconButton(head, "arrow-up-right", "Open in a new tab", "cited-open").addEventListener("click", () => void openCitation(this.app, citation, true));

    renderExcerpt(row, citation, EXCERPT_CONTEXT);
  }
}
