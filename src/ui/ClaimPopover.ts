import { App } from "obsidian";
import { Claim } from "../model";
import { openCitation } from "../citations/openCitation";
import { renderExcerpt } from "./excerpt";
import { renderCitationNotes, renderStrength, showsOwnKind } from "./strength";

const SHOW_DELAY_MS = 250;
const HIDE_DELAY_MS = 200;

/**
 * Sources card for an inline claim marker: the claim's sources with their
 * highlighted passages, so a claim can be checked without looking over at
 * the sources panel. Hover (or focus) previews it; Enter, Space or
 * ArrowDown on the marker opens it with focus inside, Esc closes it and
 * returns focus to the marker. It stays open while the pointer or focus is
 * in it, so a source can be opened at its passage.
 */
export class ClaimPopover {
  private el: HTMLElement | null = null;
  private anchor: HTMLElement | null = null;
  private showTimer: number | null = null;
  private hideTimer: number | null = null;

  constructor(private app: App, private onShowInPanel: (claimId: string) => void) {}

  scheduleShow(anchor: HTMLElement, claim: Claim, n: number): void {
    this.cancelHide();
    if (this.el && this.anchor === anchor) return;
    if (this.showTimer !== null) window.clearTimeout(this.showTimer);
    this.showTimer = window.setTimeout(() => {
      this.showTimer = null;
      this.show(anchor, claim, n);
    }, SHOW_DELAY_MS);
  }

  /** Opens straight away and moves keyboard focus into the card. */
  open(anchor: HTMLElement, claim: Claim, n: number): void {
    if (this.showTimer !== null) window.clearTimeout(this.showTimer);
    this.showTimer = null;
    if (!this.el || this.anchor !== anchor) this.show(anchor, claim, n);
    this.el?.querySelector<HTMLElement>("button")?.focus();
  }

  scheduleHide(): void {
    if (this.showTimer !== null) window.clearTimeout(this.showTimer);
    this.showTimer = null;
    this.cancelHide();
    this.hideTimer = window.setTimeout(() => this.hide(), HIDE_DELAY_MS);
  }

  hide(): void {
    this.cancelHide();
    this.el?.remove();
    this.el = null;
    this.anchor?.removeAttribute("aria-expanded");
    this.anchor = null;
  }

  private cancelHide(): void {
    if (this.hideTimer !== null) window.clearTimeout(this.hideTimer);
    this.hideTimer = null;
  }

  private show(anchor: HTMLElement, claim: Claim, n: number): void {
    this.hide();
    const doc = anchor.doc;
    const el = doc.body.createDiv({ cls: "cited-popover" });
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", `Sources for claim ${n}`);
    el.addEventListener("mouseenter", () => this.cancelHide());
    el.addEventListener("mouseleave", () => this.scheduleHide());
    el.addEventListener("focusin", () => this.cancelHide());
    el.addEventListener("focusout", (e) => {
      const next = e.relatedTarget as Node | null;
      if (!next || (!el.contains(next) && next !== anchor)) this.scheduleHide();
    });
    el.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      this.hide();
      anchor.focus();
    });

    const title = el.createDiv({ cls: "cited-popover-title" });
    title.createSpan({ cls: "cited-popover-number", text: String(n) });
    renderStrength(title, claim);
    for (const citation of claim.citations) {
      const row = el.createDiv({ cls: "cited-popover-source" });
      const head = row.createDiv({ cls: "cited-popover-source-head" });
      const name = head.createEl("button", { cls: "cited-file-link", attr: { type: "button" } });
      name.createSpan({ cls: "cited-file-name", text: (citation.file.split("/").pop() ?? citation.file).replace(/\.md$/, "") });
      name.setAttribute("aria-label", `Open ${citation.file} at this passage`);
      name.addEventListener("click", () => {
        this.hide();
        void openCitation(this.app, citation);
      });
      renderCitationNotes(head, citation, showsOwnKind(claim, citation));
      renderExcerpt(row, citation, 60);
    }
    const panel = el.createEl("button", { cls: "cited-popover-panel", text: "Show in sources panel", attr: { type: "button" } });
    panel.addEventListener("click", () => {
      this.hide();
      this.onShowInPanel(claim.id);
    });

    this.el = el;
    this.anchor = anchor;
    anchor.setAttribute("aria-expanded", "true");
    this.position(el, anchor);
  }

  /** Below the marker, or above it when the marker sits in the lower half
   *  of the window (e.g. chat in a bottom pane), so the card doesn't cover
   *  the question box. */
  private position(el: HTMLElement, anchor: HTMLElement): void {
    const a = anchor.getBoundingClientRect();
    const win = anchor.doc.win;
    const width = Math.min(380, win.innerWidth - 16);
    el.setCssStyles({ width: `${width}px`, left: `${Math.min(Math.max(8, a.left + a.width / 2 - width / 2), win.innerWidth - width - 8)}px` });
    const height = el.offsetHeight;
    const above = a.top - height - 6;
    const below = a.bottom + 6;
    const preferAbove = a.top > win.innerHeight / 2;
    const fitsAbove = above >= 8;
    const fitsBelow = below + height <= win.innerHeight - 8;
    el.setCssStyles({ top: `${(preferAbove && fitsAbove) || !fitsBelow ? Math.max(8, above) : below}px` });
  }
}
