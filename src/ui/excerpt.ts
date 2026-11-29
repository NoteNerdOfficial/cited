import { setIcon } from "obsidian";
import { Citation } from "../model";
import { citationKindLabel } from "../citations/markers";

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
    el.setText(dropMarks(citation.excerpt));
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

const BADGE_HELP: Record<string, string> = {
  quoted: "Found word for word in the note Claude read.",
  inferred: "A paraphrase or synthesis of the passage, not a word-for-word quote.",
  "quote not found": "Claude called this a quote, but it isn't in what Claude read. Check it before relying on it.",
};

/** The trust badges for one citation: how it was checked, and whether its
 *  source has changed or gone since. */
export function renderBadges(container: HTMLElement, citation: Citation): void {
  const kind = citationKindLabel(citation);
  const cls = kind === "quoted" ? "is-quote" : kind === "inferred" ? "is-inferred" : "is-not-found";
  badge(container, cls, kind, BADGE_HELP[kind] ?? "");
  if (citation.missing) badge(container, "is-warning", "deleted", "This note has been deleted or moved out of the vault since.");
  else if (citation.stale) badge(container, "is-warning", "changed", "This note has been edited since it was cited; the passage may differ now.");
}

function badge(container: HTMLElement, cls: string, text: string, help: string): void {
  const el = container.createSpan({ cls: `cited-badge ${cls}`, text });
  el.setAttribute("aria-label", help);
}

/** A small icon-only button. */
export function iconButton(container: HTMLElement, icon: string, label: string, cls = ""): HTMLButtonElement {
  const button = container.createEl("button", { cls: `cited-icon-btn clickable-icon ${cls}`.trim(), attr: { "aria-label": label, type: "button" } });
  setIcon(button, icon);
  return button;
}
