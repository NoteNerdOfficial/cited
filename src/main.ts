import { Editor, FileSystemAdapter, getAllTags, Plugin, TFile, TFolder, WorkspaceLeaf } from "obsidian";
import * as path from "path";
import { resolveClaudeBin } from "./claude/claudeBin";
import { QueryCallbacks, QueryRunResult, ToolCallRecord } from "./claude/queryVault";
import { ClaudePool, ProcessSpec, queryCwd, runVaultQuery } from "./claude/claudeProcess";
import { NoteForRanking, PrefetchedNote, pickNotes, questionTerms, rankNotes, selectPassages, DEFAULT_RANK_OPTIONS } from "./retrieval/rank";
import { buildVaultQuestionPrompt } from "./claude/parseAnswer";
import { ConversationStore, QueryRequest } from "./state/ConversationStore";
import { CITED_VIEW_TYPE, CitedView } from "./views/CitedView";
import { CHAT_VIEW_TYPE, ChatView } from "./views/ChatView";
import { CitedSettings, CitedSettingTab, DEFAULT_SETTINGS } from "./settings";
import { extractPdfText } from "./citations/pdfText";
import { exportAnswerToNote } from "./export/exportToNote";
import { ConversationHistoryModal } from "./modals/ConversationHistoryModal";
import { excludedEntries, excludedMatcher } from "./util/excluded";
import { QuestionContext } from "./model";

/** Above this many notes, only the best LARGE_VAULT_READ_LIMIT by name,
 *  headings and tags are read in full for ranking. */
const LARGE_VAULT_NOTES = 3000;
const LARGE_VAULT_READ_LIMIT = 300;

/** The former "Open on launch" toggles: Cited no longer opens by itself. */
const REMOVED_SETTINGS = ["openChatOnLaunch", "openSourcesOnLaunch"];

export default class CitedPlugin extends Plugin {
  conversationStore!: ConversationStore;
  settings: CitedSettings = DEFAULT_SETTINGS;
  private claudeBin: string | null = null;
  /** Keeps a claude process ready between questions (Settings > Keep
   *  Claude ready). */
  private claudePool = new ClaudePool();

  async onload(): Promise<void> {
    await this.loadSettings();
    this.addSettingTab(new CitedSettingTab(this.app, this));

    this.conversationStore = new ConversationStore(
      path.join(this.getPluginDir(), "conversations.json"),
      (request, resumeSessionId, callbacks, signal) => this.runQuery(request, resumeSessionId, callbacks, signal),
      (vaultRelativePath) => this.statMtime(vaultRelativePath)
    );
    await this.conversationStore.load();

    this.registerView(CHAT_VIEW_TYPE, (leaf) => new ChatView(leaf, this));
    this.registerView(CITED_VIEW_TYPE, (leaf) => new CitedView(leaf, this));

    // Edits, deletions and moves made while Obsidian was closed fire no
    // events: re-check once the vault's file list is ready.
    this.app.workspace.onLayoutReady(() => {
      this.conversationStore.recheckCurrentSources();
      this.registerEvent(
        this.app.vault.on("modify", (file) => {
          if (file instanceof TFile) this.conversationStore.markFileStale(file.path);
        })
      );
      this.registerEvent(
        this.app.vault.on("delete", (file) => {
          if (file instanceof TFile) this.conversationStore.markFileMissing(file.path);
        })
      );
      this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.conversationStore.renameFile(oldPath, file.path)));
    });

    this.addRibbonIcon("quote-glyph", "Open Cited", () => void this.revealViews());
    this.registerCommands();
    this.registerMenus();

    // Deliberately nothing opened at start-up: Cited opens from the ribbon
    // icon or a command. Panels the user left open are restored by
    // Obsidian itself, and no claude process starts until Cited is used.
  }

  onunload(): void {
    this.claudePool.dispose();
  }

  private registerCommands(): void {
    this.addCommand({ id: "ask", name: "Ask about your vault", callback: () => void this.revealViews() });

    this.addCommand({
      id: "ask-about-note",
      name: "Ask about the current note",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || (file.extension !== "md" && file.extension !== "pdf")) return false;
        if (!checking) void this.askWithContext({ kind: "note", path: file.path });
        return true;
      },
    });

    this.addCommand({
      id: "ask-about-selection",
      name: "Ask about the selection",
      editorCheckCallback: (checking, editor, ctx) => {
        const selection = editor.getSelection().trim();
        if (!selection || !ctx.file) return false;
        if (!checking) void this.askWithContext({ kind: "selection", path: ctx.file.path, text: selection });
        return true;
      },
    });

    this.addCommand({
      id: "new-conversation",
      name: "Start a new conversation",
      callback: () => void this.conversationStore.startNewConversation(),
    });

    this.addCommand({ id: "open-history", name: "Open conversation history", callback: () => this.openHistory() });

    this.addCommand({
      id: "stop",
      name: "Stop the current question",
      checkCallback: (checking) => {
        if (!this.conversationStore.isLoading()) return false;
        if (!checking) this.conversationStore.stop();
        return true;
      },
    });

    this.addCommand({
      id: "export-last-answer",
      name: "Export the last answer to a note",
      checkCallback: (checking) => {
        const turns = this.conversationStore.getConversation().turns;
        const last = turns[turns.length - 1];
        if (!last) return false;
        if (!checking) void exportAnswerToNote(this.app, last, this.settings.citationsFolder);
        return true;
      },
    });
  }

  private registerMenus(): void {
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (file instanceof TFolder) {
          menu.addItem((item) =>
            item
              .setTitle("Ask Cited about this folder")
              .setIcon("quote-glyph")
              .onClick(async () => (await this.revealViews())?.setScope(file.isRoot() ? "" : file.path))
          );
        } else if (file instanceof TFile && (file.extension === "md" || file.extension === "pdf")) {
          menu.addItem((item) =>
            item
              .setTitle("Ask Cited about this note")
              .setIcon("quote-glyph")
              .onClick(() => void this.askWithContext({ kind: "note", path: file.path }))
          );
        }
      })
    );

    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor: Editor, info) => {
        const selection = editor.getSelection().trim();
        const file = info.file;
        if (!selection || !file) return;
        menu.addItem((item) =>
          item
            .setTitle("Ask Cited about the selection")
            .setIcon("quote-glyph")
            .onClick(() => void this.askWithContext({ kind: "selection", path: file.path, text: selection }))
        );
      })
    );
  }

  private async askWithContext(context: QuestionContext): Promise<void> {
    (await this.revealViews())?.setContext(context);
  }

  openHistory(): void {
    const store = this.conversationStore;
    new ConversationHistoryModal(
      this.app,
      store.listArchived(),
      (id) => store.openConversation(id),
      (id) => store.deleteConversation(id)
    ).open();
  }

  /** Starts claude ahead of the next question in the current conversation,
   *  scoped to `scopePath`, so it's ready when the question is asked. A
   *  no-op when one that matches is already running, or when the setting
   *  is off. Called by the chat panel when its question box is focused,
   *  after each answer, and when the scope or model changes. */
  async prewarm(scopePath: string | null): Promise<void> {
    if (!this.settings.keepClaudeReady || this.conversationStore.isLoading()) return;
    try {
      this.claudePool.prewarm(await this.processSpec(scopePath, this.conversationStore.getConversation().sessionId));
    } catch {
      // A scope folder that doesn't exist (yet -- the user may be mid-typing)
      // or a binary lookup failure: the question itself will report it.
    }
  }

  /** Stops any ready process, e.g. after a setting that affects how claude
   *  is started has changed or the feature was turned off. */
  stopReadyClaude(): void {
    this.claudePool.dispose();
  }

  private async processSpec(scopePath: string | null, resumeSessionId: string | null): Promise<ProcessSpec> {
    const vaultBasePath = this.getVaultBasePath();
    return {
      claudeBin: await this.getClaudeBin(),
      vaultBasePath,
      cwd: queryCwd(vaultBasePath, scopePath),
      maxTurns: this.settings.maxTurns,
      authToken: this.settings.claudeAuthToken || undefined,
      model: this.settings.model || undefined,
      effort: this.settings.effort || undefined,
      resumeSessionId,
    };
  }

  async loadSettings(): Promise<void> {
    const saved = (await this.loadData()) as Record<string, unknown> | null;
    // Settings that no longer exist, so they aren't written back forever.
    for (const key of REMOVED_SETTINGS) delete saved?.[key];
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  getVaultBasePath(): string {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) {
      throw new Error("Cited requires a desktop vault (FileSystemAdapter)");
    }
    return adapter.getBasePath();
  }

  getPluginDir(): string {
    return path.join(this.getVaultBasePath(), this.app.vault.configDir, "plugins", this.manifest.id);
  }

  async getClaudeBin(): Promise<string> {
    if (!this.claudeBin) this.claudeBin = await resolveClaudeBin();
    return this.claudeBin;
  }

  /** Obsidian's "Excluded files" list. Not in the public API typings, but
   *  long-standing and widely relied on. */
  private excludedFilters(): unknown {
    const vault = this.app.vault as unknown as { getConfig?: (key: string) => unknown };
    return vault.getConfig?.("userIgnoreFilters");
  }

  private async runQuery(
    request: QueryRequest,
    resumeSessionId: string | null,
    callbacks: QueryCallbacks,
    signal: AbortSignal
  ): Promise<QueryRunResult> {
    const { question, scopePath, context } = request;
    const spec = await this.processSpec(scopePath, resumeSessionId);
    const isExcluded = excludedMatcher(this.excludedFilters());

    const retrievalStartedAt = Date.now();
    const contextNote = context ? await this.contextNote(context, question) : null;
    const likely = this.settings.preloadNotes ? await this.findLikelyNotes(question, scopePath, isExcluded) : [];
    const notes = contextNote ? [contextNote, ...likely.filter((n) => n.path !== contextNote.path)] : likely;
    const retrievalMs = Date.now() - retrievalStartedAt;

    const result = await runVaultQuery({
      spec,
      prompt: buildVaultQuestionPrompt(question, scopePath, notes, { context, excluded: excludedEntries(this.excludedFilters()) }),
      callbacks,
      pool: this.settings.keepClaudeReady ? this.claudePool : undefined,
      signal,
    });

    // Pre-loaded notes count as evidence exactly like a Read: citations
    // from them are checked against the text Claude was given. Nothing in
    // the config folder (plugin data, including Cited's own history) or in
    // the user's excluded files is ever a source, whatever Claude searched.
    const configPrefix = `${this.app.vault.configDir}/`;
    const allowed = (file: string | null) => !file || (!file.startsWith(configPrefix) && !isExcluded(file));
    const toolCalls: ToolCallRecord[] = [
      ...notes.map((note) => ({ toolUseId: "prefetch", toolName: "Prefetch", file: note.path, resultText: note.text })),
      ...(await this.withPdfText(result.toolCalls.filter((call) => allowed(call.file)))),
    ];

    const steps = [...(notes.length ? [`Pre-loaded ${notes.map((n) => n.path).join(", ")}`] : []), ...result.steps];

    // runVaultQuery measures from its own start; shift its marks so they
    // count from when the question was asked.
    const shift = (ms: number | null) => (ms === null ? null : ms + retrievalMs);
    const t = result.timings;
    const timings = {
      ...t,
      totalMs: t.totalMs + retrievalMs,
      readyMs: shift(t.readyMs),
      answerStartMs: shift(t.answerStartMs),
      citationsStartMs: shift(t.citationsStartMs),
      retrievalMs,
      prefetchedNotes: notes.length,
    };
    console.log("[Cited] pre-loaded notes", notes.map((n) => `${n.path}${n.partial ? " (passages)" : ""}`), `${retrievalMs}ms`);
    return { ...result, toolCalls, steps, timings };
  }

  /** Claude's Read hands it a PDF itself, not text, so there's nothing in
   *  the transcript to check a PDF citation against: swap in the PDF's
   *  extracted text (one record per PDF, with its page offsets). */
  private async withPdfText(toolCalls: ToolCallRecord[]): Promise<ToolCallRecord[]> {
    const out: ToolCallRecord[] = [];
    const donePdfs = new Set<string>();
    for (const call of toolCalls) {
      if (!call.file?.toLowerCase().endsWith(".pdf")) {
        out.push(call);
        continue;
      }
      if (donePdfs.has(call.file)) continue;
      donePdfs.add(call.file);
      const file = this.app.vault.getAbstractFileByPath(call.file);
      if (!(file instanceof TFile)) continue;
      try {
        const pdf = await extractPdfText(this.app, file);
        out.push({ ...call, resultText: pdf.text, pageStarts: pdf.pageStarts });
      } catch (err) {
        console.warn("[Cited] couldn't read PDF text", call.file, err);
      }
    }
    return out;
  }

  /** The note or selection a question is about, handed to Claude up front
   *  (and checked against like any pre-loaded note). */
  private async contextNote(context: QuestionContext, question: string): Promise<PrefetchedNote | null> {
    if (context.kind === "selection" && context.text) return { path: context.path, text: context.text, partial: true };
    const file = this.app.vault.getAbstractFileByPath(context.path);
    if (!(file instanceof TFile)) return null;
    if (file.extension === "pdf") {
      const pdf = await extractPdfText(this.app, file).catch(() => null);
      if (!pdf) return null;
      const { text, partial } = selectPassages(pdf.text, questionTerms(question), DEFAULT_RANK_OPTIONS.maxTotalChars);
      return { path: file.path, text, partial };
    }
    const content = await this.app.vault.cachedRead(file);
    const { text, partial } = selectPassages(content, questionTerms(question), DEFAULT_RANK_OPTIONS.maxTotalChars);
    return { path: file.path, text, partial };
  }

  /** The notes most likely to answer `question`, inside `scopePath` if
   *  set, from Obsidian's own file list and metadata cache. A failure here
   *  only costs the head start, so it falls back to no notes. */
  private async findLikelyNotes(question: string, scopePath: string | null, isExcluded: (path: string) => boolean): Promise<PrefetchedNote[]> {
    try {
      const prefix = scopePath ? `${scopePath.replace(/\/+$/, "")}/` : null;
      let files = this.app.vault
        .getMarkdownFiles()
        .filter((file) => (!prefix || file.path.startsWith(prefix)) && !isExcluded(file.path));

      const metadataOnly = (file: TFile): NoteForRanking => {
        const cache = this.app.metadataCache.getFileCache(file);
        return {
          path: file.path,
          content: "",
          headings: cache?.headings?.map((h) => h.heading) ?? [],
          tags: (cache && getAllTags(cache)) ?? [],
        };
      };

      // Reading every note of a very large vault on each question would eat
      // the time this saves: rank by name, headings and tags first, and
      // only read the most promising notes in full.
      if (files.length > LARGE_VAULT_NOTES) {
        const byPath = new Map(files.map((f) => [f.path, f]));
        files = rankNotes(files.map(metadataOnly), questionTerms(question))
          .slice(0, LARGE_VAULT_READ_LIMIT)
          .map((s) => byPath.get(s.note.path)!)
          .filter(Boolean);
      }

      const notes = await Promise.all(
        files.map(async (file) => ({ ...metadataOnly(file), content: await this.app.vault.cachedRead(file) }))
      );
      return pickNotes(notes, question);
    } catch (err) {
      console.warn("[Cited] couldn't pre-load notes", err);
      return [];
    }
  }

  private statMtime(vaultRelativePath: string): number | null {
    const file = this.app.vault.getAbstractFileByPath(vaultRelativePath);
    return file instanceof TFile ? file.stat.mtime : null;
  }

  /** Both panels live stacked in the right sidebar, as two sibling panes
   *  sharing one split rather than as tabs: CitedView ("Cited sources") on
   *  top, ChatView stacked directly below it. Either panel that's already
   *  open is reused, not duplicated.
   *
   *  Opens whatever is closed, brings both forward, and puts the cursor in
   *  the question box. Returns the chat panel. */
  async revealViews(): Promise<ChatView | null> {
    const { workspace } = this.app;

    let citedLeaf: WorkspaceLeaf | null = workspace.getLeavesOfType(CITED_VIEW_TYPE)[0] ?? null;
    if (!citedLeaf) {
      citedLeaf = workspace.getRightLeaf(false) ?? workspace.getLeaf("tab");
      await citedLeaf.setViewState({ type: CITED_VIEW_TYPE, active: false });
    }

    let chatLeaf: WorkspaceLeaf | null = workspace.getLeavesOfType(CHAT_VIEW_TYPE)[0] ?? null;
    if (!chatLeaf) {
      chatLeaf = workspace.createLeafBySplit(citedLeaf, "horizontal", false);
      await chatLeaf.setViewState({ type: CHAT_VIEW_TYPE, active: true });
    }

    await workspace.revealLeaf(citedLeaf);
    await workspace.revealLeaf(chatLeaf);
    workspace.setActiveLeaf(chatLeaf, { focus: true });
    if (!(chatLeaf.view instanceof ChatView)) return null;
    chatLeaf.view.focusInput();
    return chatLeaf.view;
  }
}
