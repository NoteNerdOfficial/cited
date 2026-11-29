import { App, MarkdownView, moment, normalizePath, Notice, TFile } from "obsidian";
import { Citation, CitedAnswer } from "../model";
import { buildFootnotedMarkdown, citationLine, claimNumbers, findClaimSpans } from "../citations/markers";
import { locateInFile } from "../citations/openCitation";

function sanitizeForFilename(text: string): string {
  return text.replace(/[\\/:*?"<>|#^[\]]/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
}

/** The heading the cited passage sits under, for a `#Heading` link. */
async function headingFor(app: App, file: TFile, citation: Citation): Promise<string | null> {
  const headings = app.metadataCache.getFileCache(file)?.headings;
  if (!headings?.length) return null;
  const found = await locateInFile(app, file, citation);
  if (!found) return null;
  let heading: (typeof headings)[number] | null = null;
  for (const h of headings) {
    if (h.position.start.offset > found.from) break;
    heading = h;
  }
  // The note's own title heading adds nothing to a link to the note.
  if (!heading || (heading === headings[0] && heading.level === 1)) return null;
  return heading.heading;
}

/** A link to the cited file -- to the heading holding the passage when
 *  there is one -- in the user's own link style (wikilink or markdown). */
async function linkFor(app: App, citation: Citation, sourcePath: string): Promise<string> {
  const file = app.vault.getAbstractFileByPath(citation.file);
  if (!(file instanceof TFile)) return `\`${citation.file}\` (deleted)`;
  const page = file.extension === "pdf" && citation.page ? `#page=${citation.page}` : "";
  const heading = file.extension === "md" ? await headingFor(app, file, citation) : null;
  const subpath = page || (heading ? `#${heading.replace(/[#^[\]|]/g, " ").trim()}` : "");
  return app.fileManager.generateMarkdownLink(file, sourcePath, subpath);
}

/** One turn as markdown: the answer with a footnote after each claim and a
 *  Sources section. `labelPrefix` keeps footnote labels from clashing with
 *  a note's own when inserted into it. */
async function citedMarkdown(app: App, turn: CitedAnswer, sourcePath: string, labelPrefix = ""): Promise<string> {
  const links = new Map<string, string>();
  for (const citation of turn.claims.flatMap((c) => c.citations)) {
    links.set(citation.id, await linkFor(app, citation, sourcePath));
  }
  const spans = findClaimSpans(turn.answer, turn.claims);
  return buildFootnotedMarkdown(
    turn.answer,
    spans,
    claimNumbers(turn),
    (c) => citationLine(c, links.get(c.id) ?? c.file),
    (n) => `${labelPrefix}${n}`
  );
}

/** The user's own calendar date, not UTC's. */
function localDate(ms: number): string {
  return moment(ms).format("YYYY-MM-DD");
}

function frontmatter(turn: CitedAnswer, sources: string[]): string {
  const lines = [
    "---",
    `question: ${JSON.stringify(turn.question)}`,
    `date: ${localDate(turn.createdAt)}`,
  ];
  if (turn.scopePath) lines.push(`scope: ${JSON.stringify(turn.scopePath)}`);
  if (turn.timings?.model) lines.push(`model: ${JSON.stringify(turn.timings.model)}`);
  if (sources.length) {
    lines.push("sources:");
    for (const s of sources) lines.push(`  - ${JSON.stringify(s)}`);
  }
  lines.push("tags:", "  - cited", "---", "");
  return lines.join("\n");
}

/** Builds a new note from one turn -- frontmatter, the question as title,
 *  the footnoted answer and its Sources -- then opens it. `folder` is the
 *  configured export folder (created if missing); empty means the root. */
export async function exportAnswerToNote(app: App, turn: CitedAnswer, folder: string): Promise<void> {
  const folderPath = normalizePath(folder.trim());
  const inFolder = folderPath && folderPath !== "." && folderPath !== "/";
  if (inFolder && !app.vault.getAbstractFileByPath(folderPath)) await app.vault.createFolder(folderPath);

  const date = localDate(turn.createdAt);
  const titleFragment = sanitizeForFilename(turn.question) || "Untitled question";
  const basePath = `${inFolder ? `${folderPath}/` : ""}Cited - ${titleFragment} - ${date}`;
  let path = normalizePath(`${basePath}.md`);
  for (let suffix = 1; app.vault.getAbstractFileByPath(path); suffix++) path = normalizePath(`${basePath} (${suffix}).md`);

  const body = await citedMarkdown(app, turn, path);
  const sources: string[] = [];
  for (const file of new Set(turn.claims.flatMap((c) => c.citations.map((cit) => cit.file)))) {
    const f = app.vault.getAbstractFileByPath(file);
    if (f instanceof TFile) sources.push(app.fileManager.generateMarkdownLink(f, path));
  }
  const file = await app.vault.create(path, `${frontmatter(turn, sources)}# ${turn.question}\n\n${body}`);
  await app.workspace.getLeaf(true).openFile(file);
}

/** Copies the footnoted answer (with Sources) to the clipboard. */
export async function copyAnswerWithCitations(app: App, turn: CitedAnswer): Promise<void> {
  const markdown = await citedMarkdown(app, turn, "");
  await navigator.clipboard.writeText(markdown);
  new Notice("Cited: answer copied with its sources.");
}

/** Inserts the footnoted answer at the cursor of the note last edited. */
export async function insertAnswerAtCursor(app: App, turn: CitedAnswer): Promise<void> {
  const leaf = app.workspace.getMostRecentLeaf();
  const view = leaf?.view;
  if (!(view instanceof MarkdownView) || !view.file) {
    new Notice("Cited: open a note to insert the answer into first.");
    return;
  }
  const prefix = `cited-${turn.turnId.slice(-4)}-`;
  const markdown = await citedMarkdown(app, turn, view.file.path, prefix);
  view.editor.replaceSelection(`${markdown}\n`);
  new Notice(`Cited: answer inserted into ${view.file.basename}.`);
}
