import { describe, expect, it } from "vitest";
import { claimQuotes, parseVaultAnswer, STORED_CONTEXT_CHARS } from "../src/claude/parseAnswer";
import { buildFootnotedMarkdown, citationKind, citationLine, claimNumbers, findClaimSpans, sentenceCoverage, tallyCitations, weakestKind, claimStrength } from "../src/citations/markers";
import { migrateConversation } from "../src/state/ConversationStore";
import type { Claim, Conversation } from "../src/model";

const note = `${"Filler sentence. ".repeat(60)}The budget was approved in March after two rounds of review. ${"More filler. ".repeat(60)}`;

function raw(answer: string, claims: unknown): string {
  return `${answer}\n===CITATIONS===\n${JSON.stringify({ claims })}`;
}

describe("parseVaultAnswer", () => {
  const toolCalls = [{ toolUseId: "r", toolName: "Read", file: "Projects/budget.md", resultText: note }];

  it("verifies quotes loosely, flags quotes not found, drops unopened files", () => {
    const answer = parseVaultAnswer(
      "When?",
      "tabc",
      raw("The budget was approved in March.", [
        {
          text: "The budget was approved in March.",
          citations: [
            { file: "Projects/budget.md", excerpt: "The budget was approved\nin March", type: "quote" },
            { file: "Projects/budget.md", excerpt: "approved in April", type: "quote" },
            { file: "Other/never-opened.md", excerpt: "anything", type: "quote" },
          ],
        },
        { text: "Unbacked claim.", citations: [{ file: "Other/never-opened.md", excerpt: "x", type: "quote" }] },
      ]),
      toolCalls,
      null
    );
    expect(answer.claims).toHaveLength(1);
    expect(answer.droppedClaims).toBe(1);
    const [found, notFound] = answer.claims[0]!.citations;
    expect(answer.claims[0]!.citations).toHaveLength(2);
    expect(found!.verified).toBe(true);
    expect(found!.type).toBe("quote");
    expect(found!.demoted).toBe(false);
    expect(found!.sourceText.length).toBeLessThanOrEqual(2 * STORED_CONTEXT_CHARS + 60);
    expect(found!.sourceText.slice(found!.location!.from, found!.location!.to)).toBe("The budget was approved in March");
    expect(notFound!.verified).toBe(false);
    expect(notFound!.demoted).toBe(true);
    expect(notFound!.sourceText).toBe("");
  });

  it("confirms quotes itself and keeps paraphrase apart from inference", () => {
    const claim = (text: string, relation: string, excerpt = "The budget was approved in March after two rounds of review.") => ({
      text,
      citations: [{ file: "Projects/budget.md", excerpt, relation }],
    });
    const answer = parseVaultAnswer(
      "When?",
      "trel",
      raw("x", [
        claim("The budget was approved in March after two rounds of review.", "quoted"),
        claim("Approval came in the spring.", "quoted"),
        claim("Two reviews preceded approval.", "paraphrased"),
        claim("The budget was approved in March", "paraphrased"),
        claim("The budget was approved in March after two rounds of review, so the project is funded.", "inferred"),
        claim("Something.", "quoted", "approved in April"),
        claim("Something else.", "inferred", "approved in April"),
        claim("Old shape.", "", "approved in March"),
      ]),
      toolCalls,
      null
    );
    const kinds = answer.claims.map((c) => citationKind(c.citations[0]!));
    expect(kinds).toEqual(["quoted", "paraphrased", "paraphrased", "quoted", "inferred", "quote not found", "unlocated", "inferred"]);
    expect(answer.claims.map((c) => claimStrength(c.citations))).toEqual(["strong", "strong", "strong", "strong", "moderate", "weak", "weak", "moderate"]);
  });

  it("reads the older type field when a reply has no relation", () => {
    const answer = parseVaultAnswer(
      "When?",
      "told",
      raw("x", [{ text: "Approved.", citations: [{ file: "Projects/budget.md", excerpt: "approved in March", type: "quote" }] }]),
      toolCalls,
      null
    );
    expect(citationKind(answer.claims[0]!.citations[0]!)).toBe("paraphrased");
  });

  it("matches a quote loosely, in either direction, ignoring end punctuation", () => {
    expect(claimQuotes("She wrote “the budget was approved.”", "the budget was approved")).toBe(true);
    expect(claimQuotes("approved in March.", "The budget was approved in March after review")).toBe(true);
    expect(claimQuotes("Approval came in spring.", "approved in March")).toBe(false);
  });

  it("gives ids that are unique across turns (regression)", () => {
    const make = (turnId: string) =>
      parseVaultAnswer(
        "q",
        turnId,
        raw("The budget was approved in March.", [
          { text: "The budget was approved in March.", citations: [{ file: "Projects/budget.md", excerpt: "approved in March", type: "quote" }] },
        ]),
        toolCalls,
        null
      );
    const a = make("tone");
    const b = make("ttwo");
    expect(a.claims[0]!.id).not.toBe(b.claims[0]!.id);
    expect(a.claims[0]!.citations[0]!.id).not.toBe(b.claims[0]!.citations[0]!.id);
  });

  it("stores scope-relative citations under their vault path", () => {
    const answer = parseVaultAnswer(
      "q",
      "t1",
      raw("Approved.", [{ text: "Approved.", citations: [{ file: "budget.md", excerpt: "approved in March", type: "quote" }] }]),
      toolCalls,
      "Projects"
    );
    expect(answer.claims[0]!.citations[0]!.file).toBe("Projects/budget.md");
  });

  it("computes the page of a PDF excerpt", () => {
    const text = "Page one text.\n\nPage two has the finding.\n\n";
    const answer = parseVaultAnswer(
      "q",
      "t1",
      raw("Finding.", [{ text: "Finding.", citations: [{ file: "paper.pdf", excerpt: "has the finding", type: "quote" }] }]),
      [{ toolUseId: "r", toolName: "Read", file: "paper.pdf", resultText: text, pageStarts: [0, 16] }],
      null
    );
    expect(answer.claims[0]!.citations[0]!.page).toBe(2);
  });
});

function claim(id: string, text: string): Claim {
  return { id, text, citations: [] };
}

describe("findClaimSpans", () => {
  it("finds claims written with markdown inside rendered text (regression)", () => {
    const rendered = "Alpha is fine. Beta is important here.";
    const spans = findClaimSpans(rendered, [claim("c1", "**Beta** is important")]);
    expect(spans).toHaveLength(1);
    expect(rendered.slice(spans[0]!.start, spans[0]!.end)).toBe("Beta is important");
  });

  it("places claims listed out of order", () => {
    const text = "First point. Second point.";
    const spans = findClaimSpans(text, [claim("b", "Second point."), claim("a", "First point.")]);
    expect(spans.map((s) => s.claim.id)).toEqual(["a", "b"]);
  });
});

describe("claimNumbers and footnotes", () => {
  const turn = {
    turnId: "t1",
    question: "q",
    answer: "Second comes **later**. First comes first.",
    claims: [
      { id: "x", text: "First comes first.", citations: [] },
      { id: "y", text: "Second comes **later**.", citations: [] },
    ],
    createdAt: 0,
    scopePath: null,
  };

  it("numbers claims in answer order", () => {
    const numbers = claimNumbers(turn);
    expect(numbers.get("y")).toBe(1);
    expect(numbers.get("x")).toBe(2);
  });

  it("puts matching footnotes after each claim", () => {
    const withCitations = {
      ...turn,
      claims: turn.claims.map((c) => ({
        ...c,
        citations: [
          { id: `${c.id}c`, file: "n.md", type: "quote" as const, excerpt: "ex", sourceText: "", location: null, verified: true, capturedMtime: null, stale: false },
        ],
      })),
    };
    const md = buildFootnotedMarkdown(
      withCitations.answer,
      findClaimSpans(withCitations.answer, withCitations.claims),
      claimNumbers(withCitations),
      (c) => citationLine(c, `[[${c.file}]]`)
    );
    expect(md).toContain("Second comes **later**.[^1] First comes first.[^2]");
    expect(md).toContain('[^1]: [[n.md]] — "ex" (quoted)');
  });
});

describe("sentenceCoverage", () => {
  it("counts sentences overlapping a sourced span, ignoring short labels", () => {
    const text = "Overview\nThe first sentence is sourced here. The second one is not sourced at all.";
    const start = text.indexOf("The first");
    expect(sentenceCoverage(text, [{ start, end: start + 10 }])).toEqual({ covered: 1, total: 2 });
  });
});

describe("tallyCitations", () => {
  it("separates quotes not found and unlocated paraphrases from located ones", () => {
    const base = { file: "a.md", excerpt: "", sourceText: "", location: null, capturedMtime: null, stale: false };
    const tally = tallyCitations({
      turnId: "t",
      question: "",
      answer: "",
      createdAt: 0,
      scopePath: null,
      claims: [
        {
          id: "c",
          text: "",
          citations: [
            { ...base, id: "1", type: "quote", verified: true },
            { ...base, id: "2", type: "inferred", verified: true },
            { ...base, id: "3", type: "inferred", verified: false, demoted: true },
            { ...base, id: "4", type: "inferred", verified: false },
          ],
        },
      ],
    });
    expect(tally).toEqual({ quoted: 1, paraphrased: 0, inferred: 1, unlocated: 1, notFound: 1, files: 1 });
  });
});

describe("weakestKind", () => {
  it("ranks quote not found below unlocated below inferred below quoted", () => {
    const base = { file: "a.md", excerpt: "", sourceText: "", location: null, capturedMtime: null, stale: false };
    const quoted = { ...base, id: "1", type: "quote" as const, verified: true };
    const unlocated = { ...base, id: "2", type: "inferred" as const, verified: false };
    expect(weakestKind([quoted])).toBe("quoted");
    expect(weakestKind([quoted, unlocated])).toBe("unlocated");
    expect(weakestKind([unlocated, { ...unlocated, id: "3", demoted: true }])).toBe("quote not found");
  });

  it("maps a claim's weakest citation to its strength", () => {
    const base = { file: "a.md", excerpt: "", sourceText: "", location: null, capturedMtime: null, stale: false };
    const quoted = { ...base, id: "1", type: "quote" as const, verified: true };
    const inferred = { ...base, id: "2", type: "inferred" as const, verified: true };
    const unlocated = { ...base, id: "3", type: "inferred" as const, verified: false };
    expect(claimStrength([quoted, { ...quoted, id: "4" }])).toBe("strong");
    expect(claimStrength([quoted, inferred])).toBe("moderate");
    expect(claimStrength([quoted, { ...inferred, id: "5", relation: "paraphrased" as const }])).toBe("strong");
    expect(claimStrength([{ ...inferred, relation: "inferred" as const }])).toBe("moderate");
    expect(claimStrength([quoted, unlocated])).toBe("weak");
    expect(claimStrength([{ ...quoted, demoted: true, verified: false }])).toBe("weak");
  });
});

describe("migrateConversation", () => {
  it("makes old per-turn ids unique and trims stored source text", () => {
    const longSource = `${"x".repeat(5000)}QUOTE${"y".repeat(5000)}`;
    const conv: Conversation = {
      id: "conv1",
      sessionId: null,
      createdAt: 0,
      turns: [1, 2].map((n) => ({
        turnId: "turn1",
        question: `q${n}`,
        answer: "",
        createdAt: n,
        scopePath: null,
        claims: [
          {
            id: "claim1",
            text: "",
            citations: [
              { id: "c1", file: "a.md", type: "quote", excerpt: "QUOTE", sourceText: longSource, location: { from: 5000, to: 5005 }, verified: true, capturedMtime: null, stale: false },
            ],
          },
        ],
      })),
    };
    expect(migrateConversation(conv)).toBe(true);
    const [a, b] = conv.turns;
    expect(a!.turnId).not.toBe(b!.turnId);
    expect(a!.claims[0]!.id).not.toBe(b!.claims[0]!.id);
    const citation = a!.claims[0]!.citations[0]!;
    expect(citation.sourceText.length).toBe(605);
    expect(citation.sourceText.slice(citation.location!.from, citation.location!.to)).toBe("QUOTE");
    expect(conv.updatedAt).toBe(2);
    expect(migrateConversation(conv)).toBe(false);
  });
});

describe("migrateConversation scope paths", () => {
  it("repairs citations stored relative to the scope folder (regression)", () => {
    const conv: Conversation = {
      id: "c",
      sessionId: null,
      createdAt: 0,
      turns: [
        {
          turnId: "tmx1cfi75t94bj",
          question: "q",
          answer: "",
          createdAt: 1,
          scopePath: "transcripts",
          claims: [
            {
              id: "tmx1cfi75t94bj-claim1",
              text: "",
              citations: [
                { id: "tmx1cfi75t94bj-c1", file: "09-a.md", type: "quote", excerpt: "", sourceText: "", location: null, verified: false, capturedMtime: null, stale: false, missing: true },
                { id: "tmx1cfi75t94bj-c2", file: "transcripts/10-b.md", type: "quote", excerpt: "", sourceText: "", location: null, verified: false, capturedMtime: null, stale: false },
              ],
            },
          ],
        },
      ],
      updatedAt: 1,
    };
    expect(migrateConversation(conv)).toBe(true);
    const files = conv.turns[0]!.claims[0]!.citations.map((c) => c.file);
    expect(files).toEqual(["transcripts/09-a.md", "transcripts/10-b.md"]);
    expect(migrateConversation(conv)).toBe(false);
  });
});

describe("footnote placement", () => {
  it("puts the footnote after closing emphasis", () => {
    const c: Claim = { id: "a", text: "Point one.", citations: [] };
    const md = buildFootnotedMarkdown("- **Point one.** More.", findClaimSpans("- **Point one.** More.", [c]), new Map([["a", 1]]), () => "x");
    expect(md.startsWith("- **Point one.**[^1] More.")).toBe(true);
  });
});
