# Cited

[![Buy me a coffee](https://img.shields.io/badge/Buy%20me%20a%20coffee-FFDD00?logo=buymeacoffee&logoColor=black)](https://buymeacoffee.com/notenerd)

<p align="center">
  <img src="screenshots/cover-hero.png" alt="Every claim, cited: a coverage strip, claim strength and the exact passage, called out on the Cited panels" width="900">
</p>

Ask a question about your vault and get an answer you can actually trust, because you can see exactly where every claim came from. No external account, no vault contents sent to a third-party API — it runs your own [`claude` CLI](https://claude.com/product/claude-code) locally, read-only, against your own vault.

The problem this solves: an LLM answer that just asserts things is a black box. Cited instead derives its citations from Claude's *actual tool-call transcript* (every `Read`/`Grep` it ran and what came back), not from Claude self-reporting its sources in prose — so a hallucinated citation is structurally impossible. If a claim can't be backed by a real tool call, it doesn't get a citation.

This makes Cited a natural fit for **researchers** and anyone working out of a **research vault** or **research repo** — literature notes, interview transcripts, primary sources, lab notebooks — where "where did this claim come from" isn't a nice-to-have, it's the whole point. Folder scoping (below) means a researcher can point a question at just one project's notes instead of an entire vault spanning several, and "Export to note" turns an answer straight into a real, footnoted research note with a sources section, ready to cite from.

## Screenshots

<p align="center">
  <img src="screenshots/cover-verify.png" alt="Trust, but verify: the verdict, the unsourced sentences tinted, and one strip segment per sentence" width="900">
</p>

<p align="center">
  <img src="screenshots/cover-export.png" alt="Save it with its sources: an exported note with a footnote after each claim and a linked Sources section" width="900">
</p>

An answer with its coverage strip, and the sources panel with one claim open at its passage (dark theme):

![An answer in the chat panel and its claims in the sources panel](screenshots/answer-and-sources.png)

The same answer exported to a note, with a footnote after each claim and a Sources section linking to each passage's heading (light theme):

![The answer exported to a footnoted note, beside the sources panel](screenshots/exported-note.png)

The vault in these screenshots is a made-up example: research notes for a fictional habit-tracking app.

## Features

- **Two panels, one workflow**: a chat panel (ask questions, read answers) and a sources panel (browse citations), stacked in the right sidebar. Both follow your Obsidian theme, light or dark, with your accent colour and fonts.
- **Claim-grouped citations, not a flat file list**: the sources panel is organized by *claim* (a specific assertion in the answer), since one claim can be backed by several files at once. Each claim expands to its contributing files, each with the cited passage highlighted in context (the leading context stops at the note's properties block, so YAML never shows).
- **Numbered claims everywhere**: each sourced claim gets a number, shown as a marker after it in the answer, next to it in the sources panel, and as its footnote number on export.
- **Hover to check a claim**: hovering (or focusing) a marker shows its sources and their passages in a card, without leaving the answer. From the keyboard, Enter or ↓ on a marker opens the card with focus inside and Esc closes it. Clicking a marker opens the claim in the sources panel; expanding a claim in the sources panel highlights it in the answer.
- **See what's backed at a glance**: sourced text is underlined in the answer, and each answer opens with a verdict ("6 of 9 sentences sourced · 4 notes") that turns to the warning colour below 60%, over a strip with one segment per sentence, as wide as the sentence and coloured by how well it's backed (orange for unsourced). Hovering a segment points out its sentence; clicking it goes there, flashes it, and keeps it tinted (with its claim open in the sources panel) until something else is picked, the answer is clicked elsewhere, or Esc. The "3 unsourced" button tints the sentences nothing backs, and citations that didn't check out are called out underneath ("1 quote not found").
- **Five kinds of citation, labelled honestly**. Every excerpt is checked against what Claude read (differences in whitespace or quote style are tolerated). When it's found, the citation says how the claim relates to the highlighted passage:
  - **quoted**: the claim uses the passage's words. Cited checks this itself: the claim and the excerpt must share their words.
  - **paraphrased**: the claim says what the passage says, in other words.
  - **inferred**: the passage supports the claim without stating it; the claim is Claude's conclusion from it. Check the step.

  When it isn't found:
  - **passage not found** (`unlocated`): its excerpt is shown as Claude's wording, on a separate dashed surface.
  - **quote not found**: Claude called it a quote, but it isn't in what Claude read. Check these before relying on them.

  Whether a claim paraphrases or infers is Claude's own account; whether the passage exists, and whether a claim quotes it, is checked by Cited.
- **Claim strength at a glance**: each claim shows its strength, from its weakest citation, as signal bars with the reason: **Strong** when the note says it ("quoted in 2 notes", "paraphrased from 1 note"), **Moderate** when the note supports it ("inferred from 1 note") or **Weak** when a passage couldn't be found ("passage not found in the note"). The hover card on a claim's marker uses the same wording. The sources panel opens with a title, a summary ("22 claims across 2 answers · 15 notes") and chips (All, Strong, Moderate, Weak, with counts) that show one strength only, in every answer; claims stay in answer order.
- **Open at the passage**: clicking a source opens the note with the cited passage selected (or scrolled to, in reading view), and a PDF at the cited page. Cmd/Ctrl-click or the arrow button opens it in a new tab.
- **Per-question folder scoping**: the folder button at the start of the question box narrows one question to a folder and its subfolders: the whole vault, the current note's folder, or any folder picked by name. `claude` is spawned with its working directory set to that folder, so Glob/Grep only search there, and any citation from outside the folder is dropped as a backstop. Each turn remembers its scope.
- **Ask about a note or a selection**: "Ask about the current note", "Ask about the selection", or the file and editor context menus ("Ask Cited about this note / this folder / the selection") point the next question at that note or passage. It's handed to Claude up front and shown as a chip above the question box.
- **Source changes tracked**: if a cited file is edited after it was cited, its citations are flagged `changed`; if it's deleted, `deleted`; if it's moved or renamed, the citations follow it. Edits made while Obsidian was closed, or while a conversation was archived, are caught when the conversation is shown again.
- **Export, copy or insert**: each answer can be exported to a new note (frontmatter with question, date, scope, model and sources; footnotes after each claim; a Sources section linking to the heading that holds each passage), copied to the clipboard in the same form, or inserted at the cursor of the note you were last editing.
- **How Claude searched**: each answer keeps a list, behind the "search steps" button, of what Claude did to find it ("Pre-loaded …", "Searched for …", "Read …"), and the same steps show live while it works.
- **Stop and retry**: Stop (the button, Esc in the question box, or the command) ends a question. A stopped or failed question goes back into the box with its folder and context, and a failed one gets a "Try again" button.
- **Out of search turns? Still an answer**: when Claude hits the search-turn limit, it's asked to answer from what it found so far, and the answer is marked as partial instead of failing.
- **PDFs**: Claude can read PDFs in the vault; their citations are checked against the PDF's text (extracted with the pdf.js Obsidian ships) and open at the cited page.
- **Excluded files respected**: files matched by Settings > Files and links > Excluded files are never pre-loaded or cited, and Claude is asked not to search them.
- **Conversation history**: start a new conversation any time; past ones are archived (up to 50) and can be reopened from the history list, resuming the same Claude session so follow-ups keep their context. The list searches questions and answers. Conversations can be deleted one at a time, or all at once from Settings, both with confirmation.
- **Likely notes pre-loaded**: before Claude starts, Cited ranks your notes against the question (names, headings, tags and text, from Obsidian's own index) and hands the best few to Claude, whole or as their most relevant passages. Citations from them are checked against exactly the text Claude was given. On by default (Settings > Pre-load likely notes).
- **Model and thinking effort**: choose Haiku, Sonnet (default) or Opus in Settings or from the chat panel, and how long the model thinks (Settings > Thinking effort).
- **Claude kept ready**: Claude is started in the background when you click into the question box and kept running between questions, so a question skips its few seconds of start-up. Shut down after 5 idle minutes; can be turned off (Settings > Keep Claude ready).
- **Answers stream in**: your question shows straight away, and the answer fills in below it as Claude writes it; markers and sources attach once the citations block at the end arrives.
- **Response timing**: Settings > Show response timing shows under each answer where the time went.
- **Optional Claude Code auth token**: if questions hang or fail with a login error (some machines can't read Claude Code's normal Keychain login from a process Obsidian starts), run `claude setup-token` in a terminal and paste the token into Settings > Connection. A **Test** button checks the connection in place.

## Commands

| Command | Default hotkey |
| --- | --- |
| Ask about your vault | — |
| Ask about the current note | — |
| Ask about the selection | — |
| Start a new conversation | — |
| Open conversation history | — |
| Stop the current question | — |
| Export the last answer to a note | — |

The ribbon icon ("Open Cited") does the same as "Ask about your vault": it opens whichever panels are closed, brings both forward and puts the cursor in the question box. Cited never opens by itself when Obsidian starts; panels you leave open are restored by Obsidian as usual.

## How it works

Questions go to a long-running `claude -p --input-format stream-json --output-format stream-json --include-partial-messages --allowedTools "Read,Grep,Glob" --disallowedTools "Bash"` process, with its working directory set to the vault root (or the requested scope folder — see "Per-question folder scoping" above). Claude searches the vault itself (agentic, not a fixed retrieval step) and the plugin captures the full `stream-json` event log, not just the final answer. Each line is also inspected as it streams in (not just once the process exits) to drive the live progress bar — one assistant event per turn, with a short label describing whatever tool call is in it.

That transcript is parsed into a list of exactly which files were opened via `Read`/`Grep` and what text came back (`src/claude/queryVault.ts`). Claude replies answer-first: the prose answer (streamed into the chat panel as it's written), then a `===CITATIONS===` line and a JSON block of claims with per-claim citations. Those citations are then cross-validated against that transcript (`src/claude/parseAnswer.ts`), one citation at a time:

- **File never actually opened** → the citation is dropped entirely. Claiming a source that was never `Read` or `Grep`-matched can't get past this check, since the check has nothing to do with what Claude *says* it looked at. A claim whose every citation is dropped is counted under the answer ("2 claims dropped").
- **File was opened, and the excerpt is in what came back** (exactly, or differing only in whitespace, quote or dash style) → kept with its highlight location.
- **File was opened, but the excerpt isn't in what came back** → kept without a location; if Claude called it a quote, it's labelled `quote not found` rather than passed off as a paraphrase.

Only a window of a few hundred characters around each passage is stored with the conversation, not the whole note.

This guards *citations*, not the answer's prose as a whole — a sentence with no claim/citation attached at all can still appear in the answer text; it just won't be backed by anything in the sources panel, which is itself the signal that it's ungrounded.

Cited keeps one such process ready (`src/claude/claudeProcess.ts`): it's started when the question box is focused and after each answer, so its start-up is already done when you ask, and a follow-up goes to the same process, which still holds the conversation. A question for a different folder, model or conversation gets a fresh process, started with `--resume <session_id>` (captured from the `system` init event) when it continues an earlier conversation. An idle process shuts down after 5 minutes; with Settings → Keep Claude ready off, each question starts its own process instead.

Nothing under `.obsidian` (settings and plugin data, including Cited's own history) is ever a source: Claude is told to stay out of it, and any citation from there is dropped.

Read-only by design: `--allowedTools` is scoped to `Read,Grep,Glob` and `Bash` is explicitly denied on top of that (belt-and-suspenders — an allowlist alone was observed letting a `Bash` call through in one edge case during manual testing). Cited never writes to your vault except when you explicitly click "Export to note".

A question that runs out of search turns (`error_max_turns`) is followed up in the same process with a request to answer from what it already found; the tool calls from both rounds are the evidence for its citations.

## Requirements

- Desktop only (needs direct filesystem access via Obsidian's `FileSystemAdapter`).
- The [`claude` CLI](https://claude.com/product/claude-code) installed and logged in. Auto-detected via a login-shell `PATH` lookup (same approach as Terminus), since Obsidian launched from Finder/Dock often inherits a minimal `PATH`.
- Markdown notes and PDFs; images and canvases aren't read.

## Development

```sh
npm install
npm run dev    # unminified build with inline sourcemaps
npm run build  # typecheck + minified production build
npm test       # unit tests (vitest) for the parsing, matching and ranking code
npm run lint   # the ESLint checks Obsidian's plugin review runs (eslint-plugin-obsidianmd)
```

The build bundles `src/main.ts` into `main.js` with esbuild; `styles.css` is a plain hand-written stylesheet (not generated). Copy (or symlink) the plugin folder into `<vault>/.obsidian/plugins/cited/` and enable it in **Settings → Community plugins**.

## Layout

| Path | Role |
| --- | --- |
| `src/main.ts` | Plugin entry: lifecycle, commands, context menus, panel layout, running a question (pre-loading, excluded files, PDFs) |
| `src/settings.ts` | Settings tab and settings type/defaults |
| `src/model.ts` | Core types: `Citation`, `Claim`, `CitedAnswer`, `Conversation`, `QuestionContext` |
| `src/views/ChatView.ts` | Chat panel: questions, streamed answers, markers, verdict and coverage strip, picked-sentence highlight, search steps, composer and folder menu |
| `src/views/CitedView.ts` | Sources panel: title, summary, strength filter, claim-grouped citation list |
| `src/state/ConversationStore.ts` | Live/archived conversations, persistence and migration, stop/retry, source change tracking |
| `src/claude/claudeBin.ts` | Resolves the `claude` binary (login-shell `PATH` lookup + fallbacks) |
| `src/claude/claudeProcess.ts` | Long-running `claude` process, the ready-process pool, stop, out-of-turns recovery |
| `src/claude/queryVault.ts` | Parses the `stream-json` tool-call transcript; connection test |
| `src/claude/parseAnswer.ts` | The question prompt; parses Claude's answer and checks citations against the transcript |
| `src/claude/streamText.ts` | Follows the streamed answer text |
| `src/retrieval/rank.ts` | Ranks notes against a question for pre-loading |
| `src/citations/markers.ts` | Locating claims in the answer, claim numbers, coverage, footnoted markdown (pure) |
| `src/citations/decorate.ts` | Adds numbered markers to the rendered answer and returns the claims' DOM ranges |
| `src/citations/openCitation.ts` | Opens a citation at its passage (or PDF page) |
| `src/citations/pdfText.ts` | PDF text extraction with Obsidian's bundled pdf.js |
| `src/export/exportToNote.ts` | Export to a new note, copy with sources, insert at cursor |
| `src/ui/ClaimPopover.ts` | Hover card for a claim marker |
| `src/ui/excerpt.ts` | Excerpt and icon-button rendering shared by the panels |
| `src/ui/strength.ts` | Claim strength (signal bars and reason) and per-source labels, shared by the sources panel and the hover card |
| `src/ui/FolderPicker.ts` | Fuzzy folder picker behind the folder menu's "Choose a folder…" |
| `src/modals/ConversationHistoryModal.ts` | Past conversations: search, reopen, delete |
| `src/modals/ConfirmModal.ts` | Yes/no confirmation ahead of deletions |
| `src/util/textMatch.ts` | Whitespace- and quote-tolerant text matching |
| `src/util/excluded.ts` | Obsidian's "Excluded files" matching |
| `src/util/stripMarkdown.ts` | Plain text from markdown, for display and matching |
| `src/util/excerptWindow.ts` | How much context to show around a passage |
| `test/` | Unit tests |

## License

MIT — see [LICENSE](LICENSE).

## Support

Cited is free and built by one person. If it saves you time, you can [buy me a coffee](https://buymeacoffee.com/notenerd). It helps keep the plugin maintained.
