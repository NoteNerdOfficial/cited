import { Citation, Claim } from "../model";
import { CitationKind, citationKind, ClaimStrength, claimStrength, weakestKind } from "../citations/markers";

export const STRENGTH_LABEL: Record<ClaimStrength, string> = { strong: "Strong", moderate: "Moderate", weak: "Weak" };
export const STRENGTHS: ClaimStrength[] = ["strong", "moderate", "weak"];

/** How each citation checked out, in words. */
const KIND_LABEL: Record<CitationKind, { text: string; help: string }> = {
  quoted: { text: "quoted", help: "The claim uses the words of the highlighted passage, found word for word in the note Claude read." },
  paraphrased: { text: "paraphrased", help: "The claim says what the highlighted passage says, in other words." },
  inferred: {
    text: "inferred",
    help: "The note doesn't say this outright: it's Claude's conclusion from the highlighted passage. Check that the step holds.",
  },
  unlocated: { text: "passage not found", help: "The passage this draws on couldn't be found in the note. Check it before relying on it." },
  "quote not found": { text: "quote not found", help: "Claude called this a quote, but it isn't in what Claude read. Check it before relying on it." },
};

function plural(n: number, one: string): string {
  return `${n} ${n === 1 ? one : `${one}s`}`;
}

/** Three rising bars, filled to the claim's strength. */
export function renderSignal(container: HTMLElement, strength: ClaimStrength): void {
  const el = container.createSpan({ cls: `cited-signal is-${strength}`, attr: { "aria-hidden": "true" } });
  for (let i = 0; i < 3; i++) el.createSpan();
}

/** "quoted in 2 notes", "inferred from 1 note", "passage not found in
 *  the note": why a claim got its strength. */
export function strengthReason(claim: Claim): string {
  const kind = weakestKind(claim.citations);
  const notes = plural(new Set(claim.citations.map((c) => c.file)).size, "note");
  const partly = claim.citations.some((c) => citationKind(c) !== kind);
  if (kind === "quoted") return `quoted in ${notes}`;
  if (kind === "paraphrased") return partly ? `partly paraphrased · ${notes}` : `paraphrased from ${notes}`;
  if (kind === "inferred") return partly ? `partly inferred · ${notes}` : `inferred from ${notes}`;
  return kind === "unlocated" ? "passage not found in the note" : "quote not found in the note";
}

/** "▂▄▆ Strong · quoted in 2 notes", plus any changed/deleted sources. */
export function renderStrength(container: HTMLElement, claim: Claim): HTMLElement {
  const strength = claimStrength(claim.citations);
  const el = container.createDiv({ cls: `cited-strength is-${strength}` });
  renderSignal(el, strength);
  el.createSpan({ cls: "cited-strength-label", text: STRENGTH_LABEL[strength] });
  el.createSpan({ text: `· ${strengthReason(claim)}` });
  const deleted = claim.citations.filter((c) => c.missing).length;
  const changed = claim.citations.filter((c) => c.stale && !c.missing).length;
  if (changed) el.createSpan({ cls: "cited-warning", text: `· ${changed} changed` });
  if (deleted) el.createSpan({ cls: "cited-warning", text: `· ${deleted} deleted` });
  return el;
}

/** Each source's own kind is worth saying only when it adds something:
 *  several sources, or one that differs from the claim's overall kind. */
export function showsOwnKind(claim: Claim, citation: Citation): boolean {
  return claim.citations.length > 1 || citationKind(citation) !== weakestKind(claim.citations);
}

/** "inferred", "passage not found", "changed", "deleted" after a source's name. */
export function renderCitationNotes(container: HTMLElement, citation: Citation, showKind: boolean): void {
  const kind = citationKind(citation);
  const notes: Array<{ text: string; help: string; warn: boolean }> = [];
  if (showKind) notes.push({ ...KIND_LABEL[kind], warn: kind === "unlocated" || kind === "quote not found" });
  if (citation.missing) notes.push({ text: "deleted", help: "This note has been deleted or moved out of the vault since.", warn: true });
  else if (citation.stale) notes.push({ text: "changed", help: "This note has been edited since it was cited; the passage may differ now.", warn: true });
  for (const note of notes) {
    container.createSpan({ cls: `cited-citation-kind${note.warn ? " cited-warning" : ""}`, text: note.text, attr: { title: note.help } });
  }
}
