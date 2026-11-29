import { CitedAnswer } from "../model";
import { findClaimSpans, sentenceCoverageRanges } from "./markers";

interface TextNodeRange {
  node: Text;
  start: number;
  end: number;
}

/** Every text node in `container` with its offsets in the concatenated
 *  plain text -- computed once, before any mutation. */
function collectTextNodes(container: HTMLElement): TextNodeRange[] {
  const ranges: TextNodeRange[] = [];
  const walker = container.doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let offset = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text;
    ranges.push({ node: text, start: offset, end: offset + text.data.length });
    offset += text.data.length;
  }
  return ranges;
}

function pointAt(nodes: TextNodeRange[], offset: number, isEnd: boolean): { node: Text; offset: number } | null {
  const hit = nodes.find((r) => (isEnd ? offset > r.start && offset <= r.end : offset >= r.start && offset < r.end));
  return hit ? { node: hit.node, offset: offset - hit.start } : null;
}

export interface ClaimMarkerHandlers {
  /** Mouse click: show the claim in the sources panel. */
  onActivate: (claimId: string, marker: HTMLElement) => void;
  /** Hover or keyboard focus: preview the claim's sources. */
  onHover: (claimId: string, marker: HTMLElement) => void;
  onHoverEnd: () => void;
  /** Enter, Space or ArrowDown: open the sources card and move into it. */
  onOpen: (claimId: string, marker: HTMLElement) => void;
}

/** One counted sentence of the answer, in reading order. */
export interface AnswerSentence {
  range: Range;
  /** Characters, for sizing the sentence's segment in the coverage strip. */
  length: number;
  /** The claim the sentence rests on (the first one overlapping it), or
   *  null when nothing backs it. */
  claimId: string | null;
}

export interface DecoratedAnswer {
  /** DOM ranges of the claims found in the answer, for highlighting. */
  ranges: Map<string, Range>;
  /** DOM ranges of the sentences no claim covers. */
  unsourced: Range[];
  coverage: { covered: number; total: number };
  sentences: AnswerSentence[];
}

/**
 * Works on the already-rendered answer: finds each claim in its rendered
 * plain text (not the markdown source, whose syntax characters would throw
 * the offsets off), adds a numbered marker after it, and returns the
 * claims' DOM ranges so the chat panel can underline what's sourced.
 */
export function decorateAnswer(
  container: HTMLElement,
  turn: CitedAnswer,
  numbers: Map<string, number>,
  handlers: ClaimMarkerHandlers
): DecoratedAnswer {
  const nodes = collectTextNodes(container);
  const rendered = nodes.map((r) => r.node.data).join("");
  const spans = findClaimSpans(rendered, turn.claims);
  const sentences = sentenceCoverageRanges(rendered, spans);
  const coverage = { covered: sentences.covered.length, total: sentences.covered.length + sentences.uncovered.length };

  const domRange = (from: number, to: number): Range | null => {
    const start = pointAt(nodes, from, false);
    const end = pointAt(nodes, to, true);
    if (!start || !end) return null;
    const range = container.doc.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    return range;
  };

  const ranges = new Map<string, Range>();
  for (const span of spans) {
    const range = domRange(span.start, span.end);
    if (range) ranges.set(span.claim.id, range);
  }
  // Trims the leading space a sentence match starts with.
  const sentenceRange = (s: { from: number; to: number }) =>
    domRange(s.from + Math.max(0, rendered.slice(s.from, s.to).search(/\S/)), s.to);
  const unsourced: Range[] = [];
  for (const sentence of sentences.uncovered) {
    const range = sentenceRange(sentence);
    if (range) unsourced.push(range);
  }
  const ordered: AnswerSentence[] = [];
  for (const sentence of [...sentences.covered, ...sentences.uncovered].sort((a, b) => a.from - b.from)) {
    const range = sentenceRange(sentence);
    if (!range) continue;
    const span = spans.find((sp) => sp.start < sentence.to && sp.end > sentence.from);
    ordered.push({ range, length: sentence.to - sentence.from, claimId: span?.claim.id ?? null });
  }

  // Latest first; DOM ranges are live, so inserting a marker (which splits
  // a text node) keeps the remaining ranges pointing at the right text.
  for (const span of [...spans].sort((a, b) => b.end - a.end)) {
    const range = ranges.get(span.claim.id);
    const n = numbers.get(span.claim.id);
    if (!range || n === undefined) continue;
    const marker = container.doc.createElement("sup");
    marker.className = "cited-marker";
    marker.textContent = String(n);
    marker.tabIndex = 0;
    marker.setAttribute("role", "button");
    marker.setAttribute("aria-label", `Claim ${n}: show its sources`);
    marker.setAttribute("aria-haspopup", "dialog");
    marker.dataset.claimId = span.claim.id;
    marker.addEventListener("click", (e) => {
      e.preventDefault();
      handlers.onActivate(span.claim.id, marker);
    });
    marker.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " " && e.key !== "ArrowDown") return;
      e.preventDefault();
      handlers.onOpen(span.claim.id, marker);
    });
    marker.addEventListener("mouseenter", () => handlers.onHover(span.claim.id, marker));
    marker.addEventListener("focus", () => handlers.onHover(span.claim.id, marker));
    marker.addEventListener("mouseleave", () => handlers.onHoverEnd());
    marker.addEventListener("blur", () => handlers.onHoverEnd());

    const at = container.doc.createRange();
    at.setStart(range.endContainer, range.endOffset);
    at.insertNode(marker);
  }

  return { ranges, unsourced, coverage, sentences: ordered };
}
