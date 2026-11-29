import { mkdtempSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { describeAssistantEvent, parseTranscript, splitGrepResultByFile } from "../src/claude/queryVault";
import { visibleAnswerText } from "../src/claude/streamText";

describe("splitGrepResultByFile", () => {
  it("splits a multi-file result", () => {
    const out = splitGrepResultByFile("Found 2 files\na.md:3:alpha\nb.md:7:beta\nb.md-8-context");
    expect(out.get("a.md")).toBe("alpha");
    expect(out.get("b.md")).toBe("beta\ncontext");
  });

  it("doesn't cut date-named files at their first -NN- (regression)", () => {
    const existing = new Set(["2024-01-15.md", "Daily/notes-2024-01.md"]);
    const out = splitGrepResultByFile(
      "2024-01-15.md:3:met the team\nDaily/notes-2024-01.md-9-context line\n",
      (f) => existing.has(f)
    );
    expect(out.get("2024-01-15.md")).toBe("met the team");
    expect(out.get("Daily/notes-2024-01.md")).toBe("context line");
    expect(out.has("2024")).toBe(false);
  });

  it("prefers a :N: split when it can't check files", () => {
    const out = splitGrepResultByFile("2024-01-15.md:3:met the team");
    expect(out.get("2024-01-15.md")).toBe("met the team");
  });
});

function line(event: unknown): string {
  return JSON.stringify(event);
}

describe("parseTranscript", () => {
  const vault = mkdtempSync(path.join(tmpdir(), "cited-test-"));
  mkdirSync(path.join(vault, "Daily"));
  writeFileSync(path.join(vault, "Daily", "2024-01-15.md"), "x");
  writeFileSync(path.join(vault, "a.md"), "x");

  const lines = [
    line({ type: "system", subtype: "init", session_id: "s1" }),
    line({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "r1", name: "Read", input: { file_path: path.join(vault, "a.md") } },
          { type: "tool_use", id: "g1", name: "Grep", input: { pattern: "team" } },
        ],
      },
    }),
    line({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "r1", content: "     1\tFirst line\n     2\tSecond line" },
          { type: "tool_result", tool_use_id: "g1", content: "Daily/2024-01-15.md:4:met the team" },
        ],
      },
    }),
    line({ type: "result", result: "Answer", duration_api_ms: 1200 }),
  ];

  it("records reads, per-file grep matches, steps and the session", () => {
    const out = parseTranscript(lines, vault, vault, 10);
    expect(out.sessionId).toBe("s1");
    expect(out.rawAnswer).toBe("Answer");
    expect(out.apiMs).toBe(1200);
    expect(out.toolCalls.map((c) => [c.file, c.resultText])).toEqual([
      ["a.md", "First line\nSecond line"],
      ["Daily/2024-01-15.md", "met the team"],
    ]);
    expect(out.steps).toEqual(["Read a.md", 'Searched for "team"']);
  });

  it("reports running out of turns with its subtype", () => {
    const out = parseTranscript([line({ type: "result", subtype: "error_max_turns", is_error: true })], vault, vault, 5);
    expect(out.resultSubtype).toBe("error_max_turns");
    expect(out.resultErrorInfo).toMatch(/limit: 5/);
  });
});

describe("describeAssistantEvent", () => {
  it("lists every tool call in the turn", () => {
    const progress = describeAssistantEvent(
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", name: "Glob", input: { pattern: "**/*.md" } },
            { type: "tool_use", name: "Read", input: { file_path: "/v/Notes/a.md" } },
          ],
        },
      },
      2,
      10
    );
    expect(progress.steps).toEqual(['Listed files matching "**/*.md"', "Read a.md"]);
    expect(progress.label).toBe("Read a.md");
  });
});

describe("visibleAnswerText", () => {
  it("holds back a partial delimiter", () => {
    expect(visibleAnswerText("Answer text\n===CIT").text).toBe("Answer text");
    expect(visibleAnswerText("Answer\n===CITATIONS===\n{}").phase).toBe("citations");
  });
});
