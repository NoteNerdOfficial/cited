import { App, FuzzySuggestModal, TFolder } from "obsidian";

/** Picks a folder to ask about, the same fuzzy search as Obsidian's own
 *  "Move file to…" dialog. Opened from the chat's folder menu. */
export class FolderPicker extends FuzzySuggestModal<TFolder> {
  constructor(app: App, private onPick: (folder: TFolder) => void) {
    super(app);
    this.setPlaceholder("Ask about a folder…");
  }

  getItems(): TFolder[] {
    const folders: TFolder[] = [];
    const visit = (folder: TFolder) => {
      if (!folder.isRoot()) folders.push(folder);
      for (const child of folder.children) if (child instanceof TFolder) visit(child);
    };
    visit(this.app.vault.getRoot());
    return folders;
  }

  getItemText(folder: TFolder): string {
    return folder.path;
  }

  onChooseItem(folder: TFolder): void {
    this.onPick(folder);
  }
}
