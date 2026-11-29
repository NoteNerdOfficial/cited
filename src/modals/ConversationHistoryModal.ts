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
    });
    searchInput.addEventListener("input", () => {
      this.searchQuery = searchInput.value;
      this.render();
    });

    this.list = contentEl.createDiv({ cls: "cited-history-list" });
    searchInput.focus();
    this.render();
  }

  onClose(): void {
    this.contentEl.empty();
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
    const row = list.createDiv({ cls: "cited-history-row", attr: { tabindex: "0", role: "button" } });

    const info = row.createDiv({ cls: "cited-history-row-info" });
    info.createDiv({ cls: "cited-history-row-question", text: firstQuestion });

    const meta = info.createDiv({ cls: "cited-history-row-meta" });
    const turns = conversation.turns.length;
    meta.createSpan({ text: `${turns} ${turns === 1 ? "question" : "questions"}` });
    meta.createSpan({ text: moment(lastActive(conversation)).fromNow() });

    // Show which later question matched, when it wasn't the first.
    if (query) {
      const match = conversation.turns.find((t) => t.question.toLowerCase().includes(query) || t.answer.toLowerCase().includes(query));
      if (match && match !== conversation.turns[0]) info.createDiv({ cls: "cited-history-row-match", text: `“${match.question}”` });
    }

    const deleteBtn = iconButton(row, "trash-2", "Delete conversation", "cited-history-delete");
    deleteBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.confirmAndDelete(conversation);
    });

    const open = () => {
      this.onSelect(conversation.id);
      this.close();
    };
    row.addEventListener("click", open);
    row.addEventListener("keydown", (e) => {
      if (e.target !== row || (e.key !== "Enter" && e.key !== " ")) return;
      e.preventDefault();
      open();
    });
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
