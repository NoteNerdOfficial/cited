import { excerptWindow } from "../src/util/excerptWindow";
import { describe, expect, it } from "vitest";
import { looseIndexOf } from "../src/util/textMatch";
import { stripMarkdown } from "../src/util/stripMarkdown";
import { excludedMatcher } from "../src/util/excluded";

describe("looseIndexOf", () => {
  it("finds exact matches", () => {
    expect(looseIndexOf("one two three", "two")).toEqual({ from: 4, to: 7 });
  });

  it("tolerates re-flowed whitespace and maps back to original offsets", () => {
    const haystack = "Intro.\nThe quick\n  brown fox jumps.";
    const found = looseIndexOf(haystack, "The quick brown fox");
    expect(found).not.toBeNull();
    expect(haystack.slice(found!.from, found!.to)).toBe("The quick\n  brown fox");
  });

  it("tolerates curly quotes and dashes", () => {
    const haystack = "She said “it’s fine” — mostly.";
    const found = looseIndexOf(haystack, `"it's fine" - mostly`);
    expect(found).not.toBeNull();
    expect(haystack.slice(found!.from, found!.to)).toBe("“it’s fine” — mostly");
  });

  it("respects fromIndex", () => {
    expect(looseIndexOf("a b a b", "a  b", 1)).toEqual({ from: 4, to: 7 });
  });

  it("returns null when absent", () => {
    expect(looseIndexOf("abc", "xyz")).toBeNull();
    expect(looseIndexOf("abc", "")).toBeNull();
  });
});

describe("stripMarkdown", () => {
  it("removes inline and block markup", () => {
    expect(stripMarkdown("- **Bold** and [[Note|alias]] with `code`")).toBe("Bold and alias with code");
    expect(stripMarkdown("## Heading")).toBe("Heading");
    expect(stripMarkdown("> quoted ==mark==")).toBe("quoted mark");
  });
});

describe("excludedMatcher", () => {
  it("handles path prefixes and /regex/ entries", () => {
    const isExcluded = excludedMatcher(["Archive/", "/\\.draft\\.md$/", 42]);
    expect(isExcluded("Archive/old.md")).toBe(true);
    expect(isExcluded("Notes/x.draft.md")).toBe(true);
    expect(isExcluded("Notes/x.md")).toBe(false);
  });

  it("treats a missing setting as nothing excluded", () => {
    expect(excludedMatcher(undefined)("a.md")).toBe(false);
  });
});

describe("excerptWindow", () => {
  const note = "---\ntype: interview\nparticipant: Theo\n---\n# Interview\n\nTheo found onboarding fine but long.";
  const from = note.indexOf("Theo found");
  const to = note.length;

  it("stops the leading context at the end of the properties block", () => {
    const { start } = excerptWindow(note, from, to, 160);
    expect(note.slice(start, from)).toBe("# Interview\n\n");
  });

  it("keeps the full context when there is no rule in reach", () => {
    const text = `${"a".repeat(300)}PASSAGE${"b".repeat(300)}`;
    const from2 = text.indexOf("PASSAGE");
    expect(excerptWindow(text, from2, from2 + 7, 100)).toEqual({ start: from2 - 100, end: from2 + 107 });
  });
});
