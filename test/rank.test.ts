import { describe, expect, it } from "vitest";
import { pickNotes, questionTerms, selectPassages } from "../src/retrieval/rank";

describe("rank", () => {
  it("extracts stemmed terms without stopwords", () => {
    expect(questionTerms("What did the interviews say about tomatoes?")).toEqual(["interview", "tomato"]);
  });

  it("picks the matching note first", () => {
    const notes = [
      { path: "garden.md", content: "Tomatoes grow well in July.", headings: [], tags: [] },
      { path: "work.md", content: "Quarterly planning.", headings: [], tags: [] },
    ];
    expect(pickNotes(notes, "When do tomatoes grow?").map((n) => n.path)).toEqual(["garden.md"]);
  });

  it("cuts long notes down to matching passages", () => {
    const content = [...Array(200).keys()].map((i) => (i === 120 ? "the tomato line" : `filler ${i}`)).join("\n");
    const { text, partial } = selectPassages(content, ["tomato"], 200);
    expect(partial).toBe(true);
    expect(text).toContain("the tomato line");
  });
});
