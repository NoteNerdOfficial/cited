import { App, Modal, moment } from "obsidian";
import { Conversation } from "../model";
import { ConfirmModal } from "./ConfirmModal";
import { iconButton } from "../ui/excerpt";

/** When a conversation was last added to. */
function lastActive(conversation: Conversation): number {
  return conversation.updatedAt ?? conversation.turns[conversation.turns.length - 1]?.createdAt ?? conversation.createdAt;
}

/** Lists archived conversations, most recently active first, and lets one
 *  be reopened via `onSelect` or permanently removed via `onDelete`. The
 *  search covers questions and answers. */
export class ConversationHistoryModal extends Modal {
  private conversations: Conversation[];
  private list!: HTMLElement;
  private searchQuery = "";

  constructor(
    app: App,
    conversations: Conversation[],
    private onSelect: (id: string) => void,
    private onDelete: (id: string) => Promise<void>
  ) {
    super(app);
    this.conversations = [...conversations].sort((a, b) => lastActive(b) - lastActive(a));
  }

  onOpen(): void {
    const { contentEl } = this;
    this.modalEl.addClass("cited-history-modal");
    this.setTitle("Conversation history");

    const searchInput = contentEl.createEl("input", {
      type: "text",
      placeholder: "Search questions and answers…",
      cls: "cited-history-search",
      attr: { "aria-label": "Search past conversations" },
    });
    searchInput.addEventListener("input", () => {
      this.searchQuery = searchInput.value;
      this.render();
    });
    searchInput.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        this.rowButtons()[0]?.focus();
      } else if (e.key === "Enter") {
        e.preventDefault();
        this.rowButtons()[0]?.click();
      }
    });

    this.list = contentEl.createDiv({ cls: "cited-history-list", attr: { role: "list" } });
    // Up/Down move between conversations; Up from the first goes back to
    // the search field.
    this.list.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      const buttons = this.rowButtons();
      const index = buttons.indexOf(activeDocument.activeElement as HTMLButtonElement);
      if (index === -1) return;
      e.preventDefault();
      const next = buttons[index + (e.key === "ArrowDown" ? 1 : -1)];
      if (next) next.focus();
      else if (e.key === "ArrowUp") searchInput.focus();
    });
    searchInput.focus();
    this.render();
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private rowButtons(): HTMLButtonElement[] {
    return Array.from(this.list.querySelectorAll<HTMLButtonElement>(".cited-history-open"));
  }

  private render(): void {
    this.list.empty();
    const query = this.searchQuery.trim().toLowerCase();
    const filtered = query
      ? this.conversations.filter((c) =>
          c.turns.some((t) => t.question.toLowerCase().includes(query) || t.answer.toLowerCase().includes(query))
        )
      : this.conversations;

    if (filtered.length === 0) {
      this.list.createDiv({
        cls: "cited-history-empty",
        text: this.conversations.length === 0 ? "No past conversations yet." : "No conversations match.",
      });
      return;
    }
    for (const conversation of filtered) this.renderRow(this.list, conversation, query);
  }

  private renderRow(list: HTMLElement, conversation: Conversation, query: string): void {
    const firstQuestion = conversation.turns[0]?.question ?? "(empty conversation)";
    const row = list.createDiv({ cls: "cited-history-row", attr: { role: "listitem" } });

    const open = row.createEl("button", { cls: "cited-history-open", attr: { type: "button" } });
    open.createDiv({ cls: "cited-history-row-question", text: firstQuestion });

    const meta = open.createDiv({ cls: "cited-history-row-meta" });
    const turns = conversation.turns.length;
    meta.createSpan({ text: `${turns} ${turns === 1 ? "question" : "questions"}` });
    const when = lastActive(conversation);
    meta.createSpan({ text: moment(when).fromNow(), attr: { title: moment(when).format("LLL") } });

    // Show which later question matched, when it wasn't the first.
    if (query) {
      const match = conversation.turns.find((t) => t.question.toLowerCase().includes(query) || t.answer.toLowerCase().includes(query));
      if (match && match !== conversation.turns[0]) open.createDiv({ cls: "cited-history-row-match", text: `“${match.question}”` });
    }

    open.addEventListener("click", () => {
      this.onSelect(conversation.id);
      this.close();
    });

    const deleteBtn = iconButton(row, "trash-2", `Delete “${firstQuestion.slice(0, 60)}”`, "cited-history-delete");
    deleteBtn.addEventListener("click", () => void this.confirmAndDelete(conversation));
  }

  private async confirmAndDelete(conversation: Conversation): Promise<void> {
    const label = conversation.turns[0]?.question ?? "this conversation";
    const turns = conversation.turns.length;
    const confirmed = await ConfirmModal.confirm(
      this.app,
      "Delete conversation?",
      `This permanently deletes "${label}" (${turns} ${turns === 1 ? "question" : "questions"}). This can't be undone.`,
      "Delete"
    );
    if (!confirmed) return;

    await this.onDelete(conversation.id);
    this.conversations = this.conversations.filter((c) => c.id !== conversation.id);
    this.render();
  }
}
