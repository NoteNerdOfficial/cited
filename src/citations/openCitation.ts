import { App, MarkdownView, Notice, TFile } from "obsidian";
import { Citation } from "../model";
import { looseIndexOf, TextRange } from "../util/textMatch";

/** The cited passage as it reads in the live file, if it's still there. */
export async function locateInFile(app: App, file: TFile, citation: Citation): Promise<TextRange | null> {
  const content = await app.vault.cachedRead(file);
  const passage = citation.location ? citation.sourceText.slice(citation.location.from, citation.location.to) : citation.excerpt;
  return looseIndexOf(content, passage) ?? (passage !== citation.excerpt ? looseIndexOf(content, citation.excerpt) : null);
}

/**
 * Opens a citation's file at the cited passage: selected in an editor,
 * scrolled to in reading view, or at the cited page for a PDF. Falls back
 * to the top of the file when the passage can't be found any more (the
 * note changed). Never creates a note: a deleted source gets a notice.
 */
export async function openCitation(app: App, citation: Citation, newLeaf = false): Promise<void> {
  const file = app.vault.getAbstractFileByPath(citation.file);
  if (!(file instanceof TFile)) {
    new Notice(`Cited: "${citation.file}" no longer exists in this vault.`);
    return;
  }

  if (file.extension === "pdf") {
    await app.workspace.openLinkText(`${file.path}${citation.page ? `#page=${citation.page}` : ""}`, "", newLeaf);
    return;
  }

  const found = await locateInFile(app, file, citation);
  const content = found ? await app.vault.cachedRead(file) : "";
  const line = found ? content.slice(0, found.from).split("\n").length - 1 : 0;

  const leaf = app.workspace.getLeaf(newLeaf);
  await leaf.openFile(file, { active: true, eState: found ? { line } : undefined });
  if (!found) {
    new Notice("Cited: the cited passage has changed since; opened the note at the top.");
    return;
  }

  const view = leaf.view;
  if (!(view instanceof MarkdownView)) return;
  if (view.getMode() === "source") {
    const from = view.editor.offsetToPos(found.from);
    const to = view.editor.offsetToPos(found.to);
    view.editor.setSelection(from, to);
    view.editor.scrollIntoView({ from, to }, true);
  } else {
    view.setEphemeralState({ line });
  }
}
