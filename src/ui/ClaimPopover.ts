import { App } from "obsidian";
import { Claim } from "../model";
import { openCitation } from "../citations/openCitation";
import { renderBadges, renderExcerpt } from "./excerpt";

const SHOW_DELAY_MS = 250;
const HIDE_DELAY_MS = 200;

/**
 * Hover card for an inline claim marker: the claim's sources with their
 * highlighted excerpts, so a claim can be checked without looking over at
 * the sources panel. Stays open while the pointer is over it, so a source
 * can be clicked to open it at the passage.
 */
export class ClaimPopover {
  private el: HTMLElement | null = null;
  private showTimer: number | null = null;
  private hideTimer: number | null = null;

  constructor(private app: App) {}

  scheduleShow(anchor: HTMLElement, claim: Claim, n: number): void {
    this.cancelHide();
    if (this.showTimer !== null) window.clearTimeout(this.showTimer);
    this.showTimer = window.setTimeout(() => {
      this.showTimer = null;
      this.show(anchor, claim, n);
    }, SHOW_DELAY_MS);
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
  }

  private cancelHide(): void {
    if (this.hideTimer !== null) window.clearTimeout(this.hideTimer);
    this.hideTimer = null;
  }

  private show(anchor: HTMLElement, claim: Claim, n: number): void {
    this.hide();
    const doc = anchor.doc;
    const el = doc.body.createDiv({ cls: "cited-popover" });
    el.setAttribute("role", "tooltip");
    el.addEventListener("mouseenter", () => this.cancelHide());
    el.addEventListener("mouseleave", () => this.scheduleHide());

    el.createDiv({ cls: "cited-popover-title", text: `Claim ${n} · ${claim.citations.length === 1 ? "1 source" : `${claim.citations.length} sources`}` });
    for (const citation of claim.citations) {
      const row = el.createDiv({ cls: "cited-popover-source" });
      const head = row.createDiv({ cls: "cited-popover-source-head" });
      const name = head.createEl("button", { cls: "cited-file-link", attr: { type: "button" } });
      name.createSpan({ cls: "cited-file-name", text: citation.file.split("/").pop() ?? citation.file });
      name.setAttribute("aria-label", `Open ${citation.file} at this passage`);
      name.addEventListener("click", () => {
        this.hide();
        void openCitation(this.app, citation);
      });
      renderBadges(head, citation);
      renderExcerpt(row, citation, 60);
    }
    this.el = el;

    const a = anchor.getBoundingClientRect();
    const win = doc.win;
    const width = Math.min(380, win.innerWidth - 16);
    el.style.width = `${width}px`;
    const left = Math.min(Math.max(8, a.left + a.width / 2 - width / 2), win.innerWidth - width - 8);
    el.style.left = `${left}px`;
    const height = el.offsetHeight;
    const below = a.bottom + 6;
    el.style.top = `${below + height > win.innerHeight - 8 ? Math.max(8, a.top - height - 6) : below}px`;
  }
}
