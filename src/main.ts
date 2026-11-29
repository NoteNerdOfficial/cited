import { FileSystemAdapter, getAllTags, Plugin, TFile, WorkspaceLeaf } from "obsidian";
import * as path from "path";
import { resolveClaudeBin } from "./claude/claudeBin";
import { QueryCallbacks, QueryRunResult } from "./claude/queryVault";
import { ClaudePool, ProcessSpec, queryCwd, runVaultQuery } from "./claude/claudeProcess";
import { NoteForRanking, PrefetchedNote, pickNotes, questionTerms, rankNotes } from "./retrieval/rank";
import { buildVaultQuestionPrompt } from "./claude/parseAnswer";
import { ConversationStore } from "./state/ConversationStore";
import { CITED_VIEW_TYPE, CitedView } from "./views/CitedView";
import { CHAT_VIEW_TYPE, ChatView } from "./views/ChatView";
import { CitedSettings, CitedSettingTab, DEFAULT_SETTINGS } from "./settings";

/** Above this many notes, only the best LARGE_VAULT_READ_LIMIT by name,
 *  headings and tags are read in full for ranking. */
const LARGE_VAULT_NOTES = 3000;
const LARGE_VAULT_READ_LIMIT = 300;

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
      (question, resumeSessionId, scopePath, callbacks) => this.runQuery(question, resumeSessionId, scopePath, callbacks),
      (vaultRelativePath) => this.statMtime(vaultRelativePath)
    );
    await this.conversationStore.load();

    this.registerView(CHAT_VIEW_TYPE, (leaf) => new ChatView(leaf, this));
    this.registerView(CITED_VIEW_TYPE, (leaf) => new CitedView(leaf, this));

    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (file instanceof TFile) this.conversationStore.markFileStale(file.path);
      })
    );

    this.addRibbonIcon("quote-glyph", "Open Cited", () => void this.revealViews());

    this.addCommand({
      id: "ask",
      name: "Ask about your vault",
      callback: () => void this.revealViews(),
    });

    // "Open on launch" means when Obsidian launches. If the layout is already
    // ready, Cited is being enabled, updated or reloaded mid-session: its
    // existing panels come back by themselves, but not yet at this point, so
    // revealViews would find none and open a second set beside them.
    if (!this.app.workspace.layoutReady) {
      this.app.workspace.onLayoutReady(() => void this.revealViews({ onlyIfEnabled: true }));
    }
  }

  onunload(): void {
    this.claudePool.dispose();
  }

  /** Starts claude ahead of the next question in the current conversation,
   *  scoped to `scopePath`, so it's ready when the question is asked. A
   *  no-op when one that matches is already running, or when the setting
   *  is off. Called by the chat panel when it opens, after each answer, and
   *  when the scope or model changes. */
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
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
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

  private async runQuery(
    question: string,
    resumeSessionId: string | null,
    scopePath: string | null,
    callbacks: QueryCallbacks
  ): Promise<QueryRunResult> {
    const spec = await this.processSpec(scopePath, resumeSessionId);

    const retrievalStartedAt = Date.now();
    const notes = this.settings.preloadNotes ? await this.findLikelyNotes(question, scopePath) : [];
    const retrievalMs = Date.now() - retrievalStartedAt;

    const result = await runVaultQuery({
      spec,
      prompt: buildVaultQuestionPrompt(question, scopePath, notes),
      callbacks,
      pool: this.settings.keepClaudeReady ? this.claudePool : undefined,
    });

    // Pre-loaded notes count as evidence exactly like a Read: citations
    // from them are checked against the text Claude was given. Anything
    // under the config folder (plugin data, including Cited's own history)
    // is never a source, whatever Claude searched.
    const configPrefix = `${this.app.vault.configDir}/`;
    const toolCalls = [
      ...notes.map((note) => ({ toolUseId: "prefetch", toolName: "Prefetch", file: note.path, resultText: note.text })),
      ...result.toolCalls.filter((call) => !call.file || !call.file.startsWith(configPrefix)),
    ];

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
    return { ...result, toolCalls, timings };
  }

  /** The notes most likely to answer `question`, inside `scopePath` if
   *  set, from Obsidian's own file list and metadata cache. A failure here
   *  only costs the head start, so it falls back to no notes. */
  private async findLikelyNotes(question: string, scopePath: string | null): Promise<PrefetchedNote[]> {
    try {
      const prefix = scopePath ? `${scopePath.replace(/\/+$/, "")}/` : null;
      let files = this.app.vault.getMarkdownFiles().filter((file) => !prefix || file.path.startsWith(prefix));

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
   *  top, ChatView stacked directly below it via createLeafBySplit(...,
   *  "horizontal", false) off the sources leaf. Order matters -- the
   *  sources leaf has to exist first so the chat leaf has something to
   *  split off of. If sources is skipped (settings-disabled or already
   *  closed with no leaf to split from), chat falls back to its own fresh
   *  right-sidebar tab so it's never lost.
   *
   *  `onlyIfEnabled` gates each panel on its own "open on launch" setting
   *  -- used for the automatic onLayoutReady call so a user who only wants
   *  one panel auto-opened doesn't get both. The ribbon icon and command
   *  call this with no options, so manually asking Cited a question always
   *  reveals both regardless of the launch settings. */
  private async revealViews(options?: { onlyIfEnabled?: boolean }): Promise<void> {
    const { workspace } = this.app;
    const onlyIfEnabled = options?.onlyIfEnabled ?? false;

    let citedLeaf: WorkspaceLeaf | null = workspace.getLeavesOfType(CITED_VIEW_TYPE)[0] ?? null;
    if (!citedLeaf && (!onlyIfEnabled || this.settings.openSourcesOnLaunch)) {
      citedLeaf = workspace.getRightLeaf(false) ?? workspace.getLeaf("tab");
      await citedLeaf.setViewState({ type: CITED_VIEW_TYPE, active: false });
    }

    let chatLeaf: WorkspaceLeaf | null = workspace.getLeavesOfType(CHAT_VIEW_TYPE)[0] ?? null;
    if (!chatLeaf && (!onlyIfEnabled || this.settings.openChatOnLaunch)) {
      chatLeaf = citedLeaf
        ? workspace.createLeafBySplit(citedLeaf, "horizontal", false)
        : workspace.getRightLeaf(false) ?? workspace.getLeaf("tab");
      await chatLeaf.setViewState({ type: CHAT_VIEW_TYPE, active: true });
    }

    if (citedLeaf) workspace.revealLeaf(citedLeaf);
    if (chatLeaf) workspace.revealLeaf(chatLeaf);
  }
}
