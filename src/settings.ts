import { App, ButtonComponent, Notice, PluginSettingTab, Setting } from "obsidian";
import { ConfirmModal } from "./modals/ConfirmModal";
import type CitedPlugin from "./main";
import { testClaudeConnection } from "./claude/queryVault";
import { errorMessage } from "./util/errors";

export interface CitedSettings {
  /** Passed straight through as claude's own --max-turns -- bounds how many
   *  agentic search/read round trips a single query can take, since an
   *  unbounded Glob/Grep sweep over a large vault is the main cost/latency
   *  risk called out in the design doc. */
  maxTurns: number;
  /** Vault-relative folder "Export to note" creates notes in. Created on
   *  first export if it doesn't exist yet. Empty string means the vault
   *  root. */
  citationsFolder: string;
  /** Optional long-lived token from `claude setup-token`, passed to the
   *  spawned claude as CLAUDE_CODE_OAUTH_TOKEN. Empty means use the normal
   *  Keychain-based Claude Code login. */
  claudeAuthToken: string;
  /** Shows a dim timing breakdown under each answer (start-up, searching,
   *  writing, sources). Every query's timings are also logged to the
   *  developer console regardless. */
  showTimings: boolean;
  /** Passed as claude's --model: an alias ("haiku", "sonnet", "opus") or a
   *  full model id. Empty uses the CLI's own default (often the largest,
   *  slowest model). */
  model: string;
  /** Passed as claude's --effort: how long the model thinks before acting.
   *  Empty uses the model's own default. */
  effort: string;
  /** Find the notes most likely to answer a question and hand them to
   *  Claude up front, so it can often answer without searching. */
  preloadNotes: boolean;
  /** Keep a claude process running between questions (and start one ahead
   *  of the first), so a question skips claude's start-up. Shut down after
   *  a few idle minutes. */
  keepClaudeReady: boolean;
}

/** A button styled as destructive, with the red "mod-warning" class every
 *  supported Obsidian version styles (setWarning() is deprecated and its
 *  replacement, setDestructive(), needs 1.13). */
function destructive(button: ButtonComponent): ButtonComponent {
  button.buttonEl.addClass("mod-warning");
  return button;
}

/** Models offered in Settings and the chat panel's switcher. */
export const MODEL_OPTIONS: Record<string, string> = {
  haiku: "Haiku: fastest",
  sonnet: "Sonnet: balanced",
  opus: "Opus: most thorough",
  "": "Claude CLI default",
};

export const EFFORT_OPTIONS: Record<string, string> = {
  "": "Model default",
  low: "Low: answers soonest",
  medium: "Medium",
  high: "High: thinks longest",
};

export const DEFAULT_SETTINGS: CitedSettings = {
  maxTurns: 20,
  citationsFolder: "Citations",
  claudeAuthToken: "",
  showTimings: false,
  model: "sonnet",
  effort: "",
  preloadNotes: true,
  keepClaudeReady: true,
};

export const MIN_MAX_TURNS = 1;
export const MAX_MAX_TURNS = 30;

export class CitedSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: CitedPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl).setName("Answering").setHeading();

    new Setting(containerEl)
      .setName("Model")
      .setDesc(
        "Which Claude model answers. Haiku is quickest but sloppier about quoting your notes word for word; Opus is the most careful but slowest; Sonnet is usually the best balance. Citations are checked against your notes whichever you pick. Also switchable from the chat panel."
      )
      .addDropdown((dropdown) =>
        dropdown
          .addOptions(MODEL_OPTIONS)
          .setValue(this.plugin.settings.model)
          .onChange(async (value) => {
            this.plugin.settings.model = value;
            await this.plugin.saveSettings();
            this.plugin.conversationStore.refresh();
          })
      );

    new Setting(containerEl)
      .setName("Thinking effort")
      .setDesc("How long the model thinks before searching and answering. Lower answers sooner; higher can help with questions that need several notes pieced together.")
      .addDropdown((dropdown) =>
        dropdown
          .addOptions(EFFORT_OPTIONS)
          .setValue(this.plugin.settings.effort)
          .onChange(async (value) => {
            this.plugin.settings.effort = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Max search turns")
      .setDesc(
        `How many search-and-read rounds one question may take (${MIN_MAX_TURNS}-${MAX_MAX_TURNS}). If Claude runs out, it answers from what it found so far and the answer is marked as partial. Higher searches a large vault more thoroughly, but is slower and costs more.`
      )
      .addSlider((slider) =>
        slider
          .setLimits(MIN_MAX_TURNS, MAX_MAX_TURNS, 1)
          .setValue(this.plugin.settings.maxTurns)
          .onChange(async (value) => {
            this.plugin.settings.maxTurns = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl).setName("Speed").setHeading();

    new Setting(containerEl)
      .setName("Pre-load likely notes")
      .setDesc(
        "Before Claude starts, Cited finds the notes that best match your question and hands them over, so Claude can often answer without searching at all. Claude still searches when they don't cover the question. Files excluded in Settings > Files and links are never pre-loaded or cited."
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.preloadNotes).onChange(async (value) => {
          this.plugin.settings.preloadNotes = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Keep Claude ready")
      .setDesc(
        "Keep Claude running in the background between questions, and start it as soon as you click into the question box, so answers skip its start-up (a few seconds). It shuts down after 5 minutes without a question. Turn off if you'd rather nothing runs between questions."
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.keepClaudeReady).onChange(async (value) => {
          this.plugin.settings.keepClaudeReady = value;
          await this.plugin.saveSettings();
          if (!value) this.plugin.stopReadyClaude();
        })
      );

    new Setting(containerEl)
      .setName("Show response timing")
      .setDesc("Show under each answer how long it took and where the time went: starting Claude, searching, writing the answer, and attaching sources.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.showTimings).onChange(async (value) => {
          this.plugin.settings.showTimings = value;
          await this.plugin.saveSettings();
          this.plugin.conversationStore.refresh();
        })
      );

    new Setting(containerEl).setName("Export").setHeading();

    new Setting(containerEl)
      .setName("Export folder")
      .setDesc('Where "Export to a new note" saves (created if it doesn\'t exist yet). Leave blank for the vault root.')
      .addText((text) =>
        text
          .setPlaceholder("e.g. Citations")
          .setValue(this.plugin.settings.citationsFolder)
          .onChange(async (value) => {
            this.plugin.settings.citationsFolder = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl).setName("Connection").setHeading();
    this.displayClaudeAuthTokenSetting(containerEl);

    new Setting(containerEl).setName("History").setHeading();

    new Setting(containerEl)
      .setName("Clear conversation history")
      .setDesc(
        "Permanently deletes every archived conversation (up to 50 are kept). Your current conversation is not affected. This can't be undone; single conversations can also be deleted from the history list in the chat panel."
      )
      .addButton((button) =>
        destructive(button)
          .setButtonText("Clear history")
          .onClick(async () => {
            const confirmed = await ConfirmModal.confirm(
              this.app,
              "Clear conversation history?",
              "This permanently deletes every archived conversation. This can't be undone.",
              "Clear history"
            );
            if (!confirmed) return;
            await this.plugin.conversationStore.clearHistory();
            new Notice("Cited: conversation history cleared.");
          })
      );

    new Setting(containerEl).setName("Support").setHeading();
    new Setting(containerEl)
      .setName("Buy me a coffee")
      .setDesc("Cited is free and built by one person. If it saves you time, a coffee helps keep it going.")
      .addButton((btn) =>
        btn.setButtonText("Buy me a coffee").onClick(() => {
          window.open("https://buymeacoffee.com/notenerd", "_blank");
        })
      );
  }

  /** Status line lives in its own element so Test doesn't need a full
   *  display() re-render (which would drop input focus). */
  private displayClaudeAuthTokenSetting(containerEl: HTMLElement): void {
    let statusEl: HTMLElement;

    const setting = new Setting(containerEl)
      .setName("Claude Code auth token")
      .setDesc(
        'Only needed if questions hang or fail with a login error -- common on managed work computers, where a background process started by Obsidian can\'t read Claude Code\'s normal Keychain login. Run "claude setup-token" in a regular terminal and paste the result here. Leave blank to use your regular Claude Code login. Stored as plain text in this vault\'s plugin data.'
      )
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("sk-ant-oat01-…")
          .setValue(this.plugin.settings.claudeAuthToken)
          .onChange(async (value) => {
            this.plugin.settings.claudeAuthToken = value.trim();
            await this.plugin.saveSettings();
            statusEl.empty();
            statusEl.removeClass("is-success", "is-error");
          });
      })
      .addButton((button) =>
        button.setButtonText("Test").onClick(async () => {
          button.setDisabled(true);
          statusEl.removeClass("is-success", "is-error");
          statusEl.setText("Testing…");
          try {
            const claudeBin = await this.plugin.getClaudeBin();
            await testClaudeConnection(claudeBin, this.plugin.settings.claudeAuthToken || undefined);
            statusEl.setText("Connected: Cited can reach Claude.");
            statusEl.addClass("is-success");
          } catch (err) {
            statusEl.setText(`Failed: ${errorMessage(err)}`);
            statusEl.addClass("is-error");
          } finally {
            button.setDisabled(false);
          }
        })
      );

    statusEl = setting.descEl.createDiv({ cls: "cited-setting-status" });
  }
}
