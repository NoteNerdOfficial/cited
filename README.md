# Cited

Ask a question about your vault and get an answer you can actually trust, because you can see exactly where every claim came from. No external account, no vault contents sent to a third-party API — it runs your own [`claude` CLI](https://claude.com/product/claude-code) locally, read-only, against your own vault.

The problem this solves: an LLM answer that just asserts things is a black box. Cited instead derives its citations from Claude's *actual tool-call transcript* (every `Read`/`Grep` it ran and what came back), not from Claude self-reporting its sources in prose — so a hallucinated citation is structurally impossible. If a claim can't be backed by a real tool call, it doesn't get a citation.

This makes Cited a natural fit for **researchers** and anyone working out of a **research vault** or **research repo** — literature notes, interview transcripts, primary sources, lab notebooks — where "where did this claim come from" isn't a nice-to-have, it's the whole point. Folder scoping (below) means a researcher can point a question at just one project's notes instead of an entire vault spanning several, and "Export to note" turns an answer straight into a real, footnoted research note with a sources section, ready to cite from.

## Screenshots

| Exported note (footnoted, with Sources) alongside the claim-grouped citations panel |
| --- |
| ![Exported note and citations panel](screenshots/citations-and-export.png) |

## Features

- **Two panels, one workflow** — a chat panel (ask questions, see answers) and a sources panel (browse citations), stacked together in the right sidebar. Ask a question in one, see it broken down in the other.
- **Claim-grouped citations, not a flat file list** — the sources panel is organized by *claim* (a specific assertion in the answer), since one claim can be backed by several files at once; a flat per-file list would hide that. Each claim expands to its contributing files, each file expands to the exact highlighted excerpt.
- **Quote vs. inferred, labeled separately** — a citation is either an exact substring pulled from the file (`quoted`) or a paraphrase Claude is inferring from what it read (`inferred`); the panel badges each one so you know which kind of trust to place in it.
- **Per-question folder scoping** — a "Search in" field above the chat input (with Obsidian's own folder autocomplete) narrows a single question to one folder and its subfolders instead of the whole vault; leave it blank to search everywhere. This is an execution-level restriction, not just a prompt request: `claude` is spawned with its working directory set to that folder, so Glob/Grep's own default search root is already confined to it — no tokens spent reading files outside scope just to discard their citations afterward. It isn't a hard filesystem sandbox (an explicit absolute path could still escape it), so any citation from outside the folder is also dropped as a backstop, the same way an unverified citation is. Each turn remembers its own scope (shown as a badge in both panels), so you can widen or narrow between questions in the same conversation.
- **Inline citation markers** — click a highlighted claim in the chat answer to jump to and expand the same claim in the sources panel.
- **Staleness detection** — if you edit a file after Cited cited it, every citation pointing at that file gets flagged `⚠ source changed` (no attempt to re-locate the text — just an honest "this may be out of date" flag).
- **Export to note** — turn any answer into a real Obsidian note: the answer body with each claim followed by a proper `[^1]`-style footnote and a trailing "Sources" section with `[[wikilinks]]` to the cited files.
- **Conversation history** — start a new conversation any time; past ones are archived (up to 50, oldest dropped first past that) and reopenable from a history picker, resuming with the same underlying Claude session so follow-ups still have context. Individual conversations can be deleted one at a time from that picker, or all at once from Settings — both require confirmation, since neither has an undo path.
- **Configurable search depth** — a settings slider bounds how many agentic search/read round trips (`claude`'s own `--max-turns`) one question is allowed, trading thoroughness on a large vault against latency/cost.
- **Optional Claude Code auth token** — if questions hang or fail with a login error (some machines can't read Claude Code's normal Keychain login from a process Obsidian starts), run `claude setup-token` in a terminal and paste the token into Settings → Connection. A **Test** button checks the connection in place.
- **Likely notes pre-loaded** — before Claude starts, Cited ranks your notes against the question (names, headings, tags and text, from Obsidian's own index) and hands the best few to Claude, whole or as their most relevant passages. Claude can often answer straight away without a single search, and still searches when they don't cover the question. Citations from them are checked against exactly the text Claude was given. On by default (Settings → Pre-load likely notes).
- **Model and thinking effort** — choose Haiku, Sonnet (default) or Opus in Settings or straight from the chat panel, and how long the model thinks before answering (Settings → Thinking effort).
- **Claude kept ready** — Claude is started in the background as soon as you click into the question box (so it starts while you type) and kept running between questions, so a question skips its few seconds of start-up and a follow-up continues the same session in memory. Shut down after 5 idle minutes; can be turned off (Settings → Keep Claude ready).
- **Answers stream in** — your question shows up straight away, and the answer fills in below it as Claude writes it; the claim markers and sources attach once the citations block at the end arrives.
- **Response timing** — turn on Settings → Show response timing to see under each answer where the time went (start-up, searching and number of turns, writing, sources, model). Every query's timings are also logged to the developer console.
- **Live search progress** — while a question is running, a progress bar and status line ("Turn 3 of 8 — Reading note.md") update in real time as the `stream-json` transcript streams in, instead of a static "searching…" message with no sense of how long it'll take or whether it's stuck.

## Commands

| Command | Default hotkey |
| --- | --- |
| Ask about your vault | — |

The ribbon icon ("Open Cited") does the same thing: it opens whichever panels are closed, brings both forward and puts the cursor in the question box. Cited never opens by itself when Obsidian starts; panels you leave open are restored by Obsidian as usual.

## How it works

Questions go to a long-running `claude -p --input-format stream-json --output-format stream-json --include-partial-messages --allowedTools "Read,Grep,Glob" --disallowedTools "Bash"` process, with its working directory set to the vault root (or the requested scope folder — see "Per-question folder scoping" above). Claude searches the vault itself (agentic, not a fixed retrieval step) and the plugin captures the full `stream-json` event log, not just the final answer. Each line is also inspected as it streams in (not just once the process exits) to drive the live progress bar — one assistant event per turn, with a short label describing whatever tool call is in it.

That transcript is parsed into a list of exactly which files were opened via `Read`/`Grep` and what text came back (`src/claude/queryVault.ts`). Claude replies answer-first: the prose answer (streamed into the chat panel as it's written), then a `===CITATIONS===` line and a JSON block of claims with per-claim citations. Those citations are then cross-validated against that transcript (`src/claude/parseAnswer.ts`), one citation at a time:

- **File never actually opened** → the citation is dropped entirely. Claiming a source that was never `Read` or `Grep`-matched is structurally impossible to get past this check, since the check has nothing to do with what Claude *says* it looked at.
- **File was opened, but the claimed excerpt isn't a verbatim substring of what came back** → the citation is kept but demoted to `inferred` with no highlight location, rather than shown as a trustworthy `quoted` match.

This guards *citations*, not the answer's prose as a whole — a sentence with no claim/citation attached at all can still appear in the answer text; it just won't be backed by anything in the sources panel, which is itself the signal that it's ungrounded.

Cited keeps one such process ready (`src/claude/claudeProcess.ts`): it's started when the question box is focused and after each answer, so its start-up is already done when you ask, and a follow-up goes to the same process, which still holds the conversation. A question for a different folder, model or conversation gets a fresh process, started with `--resume <session_id>` (captured from the `system` init event) when it continues an earlier conversation. An idle process shuts down after 5 minutes; with Settings → Keep Claude ready off, each question starts its own process instead.

Nothing under `.obsidian` (settings and plugin data, including Cited's own history) is ever a source: Claude is told to stay out of it, and any citation from there is dropped.

Read-only by design: `--allowedTools` is scoped to `Read,Grep,Glob` and `Bash` is explicitly denied on top of that (belt-and-suspenders — an allowlist alone was observed letting a `Bash` call through in one edge case during manual testing). Cited never writes to your vault except when you explicitly click "Export to note".

## Requirements

- Desktop only (needs direct filesystem access via Obsidian's `FileSystemAdapter`).
- The [`claude` CLI](https://claude.com/product/claude-code) installed and logged in. Auto-detected via a login-shell `PATH` lookup (same approach as Terminus), since Obsidian launched from Finder/Dock often inherits a minimal `PATH`.
- v1 scope is text/markdown files only — no PDFs, images, or canvases.

## Development

```sh
npm install
npm run dev    # unminified build with inline sourcemaps
npm run build  # typecheck + minified production build
```

The build bundles `src/main.ts` into `main.js` with esbuild; `styles.css` is a plain hand-written stylesheet (not generated). Copy (or symlink) the plugin folder into `<vault>/.obsidian/plugins/cited/` and enable it in **Settings → Community plugins**.

## Layout

| Path | Role |
| --- | --- |
| `src/main.ts` | Plugin entry: lifecycle, commands, panel layout, settings persistence |
| `src/settings.ts` | Settings tab (max search turns, export folder, open-on-launch, auth token + Test, clear history) + settings type/defaults |
| `src/views/ChatView.ts` | Chat panel: ask questions, render answers, inline citation markers |
| `src/views/CitedView.ts` | Sources panel: claim-grouped, expandable citation list |
| `src/state/ConversationStore.ts` | Live/archived conversation state, persistence, staleness flagging |
| `src/claude/claudeBin.ts` | Resolves the `claude` binary (login-shell `PATH` lookup + fallbacks) |
| `src/claude/queryVault.ts` | Spawns `claude -p`, parses the `stream-json` tool-call transcript |
| `src/claude/parseAnswer.ts` | Parses Claude's structured answer, cross-validates citations against the transcript |
| `src/citations/markers.ts` | Locates claim spans in answer text; builds inline DOM markers and footnoted-markdown export |
| `src/ui/FolderSuggest.ts` | Folder autocomplete for the chat panel's per-question scope field |
| `src/export/exportToNote.ts` | Turns one turn into a new note with footnotes + a Sources section |
| `src/modals/ConversationHistoryModal.ts` | Archived-conversation picker, with per-row delete |
| `src/modals/ConfirmModal.ts` | Generic yes/no confirmation, used ahead of history deletion |
| `src/util/stripMarkdown.ts` | Plain-text rendering of claim text in the sources panel |
| `src/model.ts` | Core types: `Citation`, `Claim`, `CitedAnswer`, `Conversation` |

## License

MIT — see [LICENSE](LICENSE).
