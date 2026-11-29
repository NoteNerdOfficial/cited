/** Line Claude writes between its prose answer and the citations JSON (see
 *  buildVaultQuestionPrompt). Answer first, citations last, so the answer
 *  can be shown while it's still being written instead of only once one big
 *  JSON object is complete. */
export const CITATIONS_DELIMITER = "===CITATIONS===";

export type LivePhase = "searching" | "writing" | "citations";

/** What of the in-progress answer text is safe to show: everything before
 *  the citations delimiter. A trailing partial delimiter (it can arrive
 *  split across stream deltas) is held back so "===CIT" never flashes up.
 *  Text that starts like a raw JSON object is a model that ignored the
 *  answer-first format -- shown as nothing rather than as raw JSON. */
export function visibleAnswerText(raw: string): { text: string; phase: LivePhase } {
  const delimiterIndex = raw.indexOf(CITATIONS_DELIMITER);
  if (delimiterIndex !== -1) return { text: raw.slice(0, delimiterIndex).trimEnd(), phase: "citations" };
  if (raw.trimStart().startsWith("{")) return { text: "", phase: raw.trim() ? "writing" : "searching" };

  let text = raw;
  for (let len = Math.min(CITATIONS_DELIMITER.length - 1, raw.length); len > 0; len--) {
    if (raw.endsWith(CITATIONS_DELIMITER.slice(0, len))) {
      text = raw.slice(0, raw.length - len);
      break;
    }
  }
  text = text.trimEnd();
  return { text, phase: text ? "writing" : "searching" };
}

interface MessageRecord {
  firstTextAt: number | null;
  hasToolUse: boolean;
}

/**
 * Follows `--include-partial-messages` stream events (the `event` field of
 * a `stream_event` line) and keeps the text of the current assistant
 * message. Text in a message that goes on to call a tool is search
 * narration, not the answer, so it's cleared as soon as the tool call
 * starts; the last message's text is the answer. Also records when the
 * answer and the citations block began, for the timing breakdown.
 */
export class StreamTextTracker {
  private text = "";
  private messages: MessageRecord[] = [];
  private citationsAt: number | null = null;

  /** Returns the current message's full text when it changed, else null. */
  handle(streamEvent: unknown, now: number): string | null {
    if (!streamEvent || typeof streamEvent !== "object") return null;
    const se = streamEvent as { type?: unknown; content_block?: { type?: unknown }; delta?: { type?: unknown; text?: unknown } };

    if (se.type === "message_start") {
      this.messages.push({ firstTextAt: null, hasToolUse: false });
      return this.clear();
    }

    const current = this.messages[this.messages.length - 1];
    if (!current) return null;

    if (se.type === "content_block_start" && se.content_block?.type === "tool_use") {
      current.hasToolUse = true;
      return this.clear();
    }

    if (se.type === "content_block_delta" && se.delta?.type === "text_delta" && typeof se.delta.text === "string") {
      if (!se.delta.text) return null;
      if (current.firstTextAt === null) current.firstTextAt = now;
      this.text += se.delta.text;
      if (this.citationsAt === null && this.text.includes(CITATIONS_DELIMITER)) this.citationsAt = now;
      return this.text;
    }

    return null;
  }

  /** When the final answer's first text arrived: the last message that had
   *  text and called no tool. */
  answerStartedAt(): number | null {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i]!;
      if (m.firstTextAt !== null && !m.hasToolUse) return m.firstTextAt;
    }
    return null;
  }

  citationsStartedAt(): number | null {
    return this.citationsAt;
  }

  /** Assistant messages that called at least one tool. */
  searchTurns(): number {
    return this.messages.filter((m) => m.hasToolUse).length;
  }

  private clear(): string | null {
    if (!this.text) return null;
    this.text = "";
    return "";
  }
}
