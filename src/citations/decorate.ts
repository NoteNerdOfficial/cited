import { CitedAnswer } from "../model";
import { findClaimSpans, sentenceCoverage } from "./markers";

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
  onActivate: (claimId: string, marker: HTMLElement) => void;
  onHover: (claimId: string, marker: HTMLElement) => void;
  onHoverEnd: () => void;
}

export interface DecoratedAnswer {
  /** DOM ranges of the claims found in the answer, for highlighting. */
  ranges: Map<string, Range>;
  coverage: { covered: number; total: number };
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
  const coverage = sentenceCoverage(rendered, spans);

  const ranges = new Map<string, Range>();
  for (const span of spans) {
    const start = pointAt(nodes, span.start, false);
    const end = pointAt(nodes, span.end, true);
    if (!start || !end) continue;
    const range = container.doc.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    ranges.set(span.claim.id, range);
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
    marker.setAttribute("aria-label", `Sources for claim ${n}`);
    marker.dataset.claimId = span.claim.id;
    marker.addEventListener("click", (e) => {
      e.preventDefault();
      handlers.onActivate(span.claim.id, marker);
    });
    marker.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      handlers.onActivate(span.claim.id, marker);
    });
    marker.addEventListener("mouseenter", () => handlers.onHover(span.claim.id, marker));
    marker.addEventListener("focus", () => handlers.onHover(span.claim.id, marker));
    marker.addEventListener("mouseleave", () => handlers.onHoverEnd());
    marker.addEventListener("blur", () => handlers.onHoverEnd());

    const at = container.doc.createRange();
    at.setStart(range.endContainer, range.endOffset);
    at.insertNode(marker);
  }

  return { ranges, coverage };
}
