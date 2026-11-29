import { setIcon } from "obsidian";
import { Citation } from "../model";
import { CitationKind, citationKind } from "../citations/markers";

/** Inline markdown marks dropped from excerpt display. The excerpt is shown
 *  in pieces (before/highlight/after) so this must work on fragments: it
 *  only removes marks, never whole constructs. */
function dropMarks(text: string): string {
  return text
    .replace(/\[\[([^\]|]*)\|/g, "")
    .replace(/\[\[|\]\]/g, "")
    .replace(/\*\*|__|==|~~/g, "")
    .replace(/^#{1,6}\s+/gm, "");
}

/** The cited passage with `context` characters on each side, the cited
 *  part highlighted. Falls back to the excerpt as Claude gave it when it
 *  couldn't be located in what was read. */
export function renderExcerpt(container: HTMLElement, citation: Citation, context: number): HTMLElement {
  const el = container.createDiv({ cls: "cited-excerpt" });
  if (!citation.location) {
    // Not found in what Claude read: say so, and show Claude's own wording
    // on a different surface so it can't pass for the note's text.
    el.addClass("is-unlocated");
    el.createDiv({
      cls: "cited-excerpt-note",
      text: citation.demoted
        ? "Not in the note as quoted. This is Claude's wording:"
        : "Passage not found in the note. This is Claude's wording:",
    });
    el.createDiv({ cls: "cited-excerpt-claimed", text: dropMarks(citation.excerpt) });
    return el;
  }
  const { from, to } = citation.location;
  const text = citation.sourceText;
  const start = Math.max(0, from - context);
  const end = Math.min(text.length, to + context);
  const before = `${start > 0 ? "…" : ""}${dropMarks(text.slice(start, from))}`;
  const after = `${dropMarks(text.slice(to, end))}${end < text.length ? "…" : ""}`;
  if (before) el.appendText(before);
  el.createSpan({ cls: "cited-excerpt-highlight", text: dropMarks(text.slice(from, to)) });
  if (after) el.appendText(after);
  return el;
}

const BADGE: Record<CitationKind, { cls: string; help: string }> = {
  quoted: { cls: "is-quote", help: "Found word for word in the note Claude read." },
  inferred: { cls: "is-inferred", help: "A paraphrase of a passage found in the note." },
  unlocated: { cls: "is-unlocated", help: "A paraphrase, but the passage it draws on couldn't be found in the note. Check it before relying on it." },
  "quote not found": { cls: "is-not-found", help: "Claude called this a quote, but it isn't in what Claude read. Check it before relying on it." },
};

/** The trust badges for one citation: how it was checked, and whether its
 *  source has changed or gone since. */
export function renderBadges(container: HTMLElement, citation: Citation): void {
  renderKindBadge(container, citationKind(citation));
  if (citation.missing) badge(container, "is-warning", "deleted", "This note has been deleted or moved out of the vault since.");
  else if (citation.stale) badge(container, "is-warning", "changed", "This note has been edited since it was cited; the passage may differ now.");
}

export function renderKindBadge(container: HTMLElement, kind: CitationKind): void {
  badge(container, BADGE[kind].cls, kind, BADGE[kind].help);
}

function badge(container: HTMLElement, cls: string, text: string, help: string): void {
  const el = container.createSpan({ cls: `cited-badge ${cls}`, text });
  el.setAttribute("title", help);
}

/** A small icon-only button. */
export function iconButton(container: HTMLElement, icon: string, label: string, cls = ""): HTMLButtonElement {
  const button = container.createEl("button", { cls: `cited-icon-btn clickable-icon ${cls}`.trim(), attr: { "aria-label": label, type: "button" } });
  setIcon(button, icon);
  return button;
}
