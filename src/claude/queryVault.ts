import { spawn } from "child_process";
import { existsSync, statSync } from "fs";
import * as readline from "readline";
import * as path from "path";
import { tmpdir } from "os";
import { isEnoent } from "../util/errors";
import { resolveLoginShellEnv } from "./claudeBin";
import { StreamTextTracker } from "./streamText";
import type { QueryTimings } from "../model";

export interface ToolCallRecord {
  toolUseId: string;
  toolName: string;
  /** Vault-relative path. Always set for Read. Always set for Grep too --
   *  see splitGrepResultByFile: a single vault-wide Grep call returns
   *  matches from many files in one tool_result, so it's split into one
   *  ToolCallRecord per file rather than kept as one blob. Null only for
   *  tool calls that carry no attributable file content (e.g. Glob, which
   *  returns paths but no file text). */
  file: string | null;
  resultText: string;
}

export interface QueryProgress {
  /** One-indexed count of assistant turns seen so far this query. Each
   *  assistant message is one turn against claude's own --max-turns cap, so
   *  this pairs with maxTurns to give a real "how close is it" signal. */
  turn: number;
  maxTurns: number;
  /** Short human-readable description of the tool call driving the current
   *  turn (e.g. "Reading note.md", "Searching for \"insurance\""), or a
   *  generic fallback if the turn's assistant message had no tool call
   *  (rare -- usually only the final answering turn). */
  label: string;
}

export interface QueryCallbacks {
  onProgress?: (progress: QueryProgress) => void;
  /** The current assistant message's full text so far, each time it grows
   *  (or "" when it's cleared because the message turned out to be search
   *  narration before a tool call). Filter it with visibleAnswerText. */
  onAnswerText?: (text: string) => void;
}

export interface QueryRunResult {
  /** Claude's final message, expected to be the structured JSON envelope
   *  described in the prompt -- parseAnswer.ts is responsible for actually
   *  parsing/validating it. Empty string if the run produced no result. */
  rawAnswer: string;
  toolCalls: ToolCallRecord[];
  /** From the `system` init event's `session_id` field (confirmed via
   *  manual testing). Pass this back in as `resumeSessionId` on the next
   *  call in the same conversation to carry context forward. Null if no
   *  system event was seen (e.g. a malformed/empty transcript). */
  sessionId: string | null;
  /** Set when a `result`-type event came back but wasn't a successful
   *  string answer (e.g. `is_error: true`, or a subtype like
   *  "error_max_turns") -- claude reports failures through this JSON
   *  stream, not always stderr, so without this a real failure reason gets
   *  silently dropped and surfaces to the user as a bare "exited with code
   *  1" with nothing else to go on. */
  resultErrorInfo: string | null;
  timings: QueryTimings;
}

// Scales with maxTurns -- a larger vault needing more search turns also
// needs proportionally more wall-clock time, especially over a slower
// (e.g. proxied) network. 39s was observed for 9 turns in one
// real max-turns case, so 300s gives real headroom up to the 30-turn
// settings ceiling without being effectively unbounded.
const TIMEOUT_MS = 300_000;
const TEST_TIMEOUT_MS = 30_000;

/** Every non-interactive `claude` call needs these, not just
 *  --allowedTools: with no --mcp-config, `claude -p` first tries to connect
 *  every MCP server in the user's *global* Claude Code config (Slack, Jira,
 *  Figma...), and if even one needs interactive OAuth -- common on managed
 *  machines -- a spawned background process waits on it until
 *  the timeout. --strict-mcp-config with no --mcp-config means "zero MCP
 *  servers"; --permission-mode dontAsk denies anything not pre-approved
 *  instead of blocking on an approval prompt nobody can answer. Not
 *  --bare, which also disables OAuth-token login. Ported from Terminus's
 *  headlessAssist.ts and speech-to-text's claude-code-cli-provider.ts. */
const NON_INTERACTIVE_ARGS = ["--strict-mcp-config", "--permission-mode", "dontAsk"];

const AUTH_FAILURE_PATTERN = /not logged in|please run.*login|authenticat|\b401\b|invalid.*token|oauth/i;

/** Pointer at the auth-token setting, only when no token is in use yet --
 *  confident for an explicit auth error, hedged for an unexplained hang. */
function authTokenHint(authToken: string | undefined, confident: boolean): string {
  if (authToken) return "";
  const lead = confident ? "" : "If this keeps happening, try this: ";
  return ` ${lead}Run "claude setup-token" in a regular terminal and paste the token into Cited's settings under "Claude Code auth token".`;
}

/** The env every spawned claude gets: Obsidian's own, plus the login
 *  shell's (proxy/cert vars), plus the optional setup-token. On some
 *  machines a freshly spawned claude can't read Claude Code's normal
 *  Keychain login at all (a differently-signed parent asking for another
 *  app's Keychain item can raise an off-screen consent dialog that never
 *  resolves) -- CLAUDE_CODE_OAUTH_TOKEN bypasses that read entirely. Left
 *  unset when no token is configured, so the default stays the Keychain. */
async function buildSpawnEnv(authToken: string | undefined): Promise<NodeJS.ProcessEnv> {
  const loginShellEnv = await resolveLoginShellEnv();
  const env: NodeJS.ProcessEnv = { ...process.env, ...loginShellEnv };
  if (authToken) env.CLAUDE_CODE_OAUTH_TOKEN = authToken;
  return env;
}

interface PendingToolUse {
  toolUseId: string;
  toolName: string;
  file: string | null;
  /** Grep's `path` input, vault-relative, when it names a single file. */
  grepFile: string | null;
}

/** `cwd` is the actual working directory the `claude` process was spawned
 *  with (the vault root, or a scoped subfolder of it -- see runVaultQuery) --
 *  relative paths in tool inputs/results are relative to that, not
 *  necessarily the vault root, since that's how the OS/tools resolve them. */
function toVaultRelative(vaultBasePath: string, cwd: string, absOrRel: string): string {
  const abs = path.isAbsolute(absOrRel) ? absOrRel : path.join(cwd, absOrRel);
  return path.relative(vaultBasePath, abs);
}

/** Tool results arrive as either a plain string or an array of content
 *  blocks (text blocks, occasionally others) -- normalize to a single
 *  string either way. */
function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (block && typeof block === "object" && "text" in block ? String((block as { text: unknown }).text) : ""))
      .join("\n");
  }
  return "";
}

/** Read tool results come back with a "cat -n"-style line-number prefix on
 *  every line (e.g. "42\tsome text"). Strip it so excerpt-matching in
 *  parseAnswer.ts is comparing against the file's actual text, not against
 *  text that happens to have numbers glued to the front of it. */
function stripLineNumberPrefixes(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(/^\s*\d+\t/, ""))
    .join("\n");
}

/** A Grep call scoped to the whole vault returns matches from many files in
 *  a single tool_result, formatted one match per line as
 *  "<file>:<lineNumber>:<content>" (confirmed empirically -- see manual
 *  testing notes). Split that blob into per-file text so each file gets its
 *  own pool entry in parseAnswer.ts, instead of the whole multi-file result
 *  being attributed to nothing (or to the wrong single file). Lines that
 *  don't match the pattern -- a "Found N files" header, or bare filenames
 *  when Grep runs in files_with_matches mode -- carry no quotable content
 *  and are dropped, not attributed to any file. */
export function splitGrepResultByFile(resultText: string): Map<string, string> {
  const linesByFile = new Map<string, string[]>();
  for (const line of resultText.split("\n")) {
    // "file:12:text" for a match, "file-12-text" for a context line.
    const match = line.match(/^(.+?)[:-](\d+)[:-](.*)$/);
    if (!match) continue;
    const file = match[1]?.replace(/^\.\//, "");
    const content = match[3];
    if (file === undefined || content === undefined) continue;
    const lines = linesByFile.get(file) ?? [];
    lines.push(content);
    linesByFile.set(file, lines);
  }
  const byFile = new Map<string, string>();
  for (const [file, lines] of linesByFile) byFile.set(file, lines.join("\n"));
  return byFile;
}

/** Vault-relative path when a Grep `path` input names an existing file
 *  rather than a folder; null otherwise. */
function singleFileTarget(vaultBasePath: string, cwd: string, target: string): string | null {
  const abs = path.isAbsolute(target) ? target : path.join(cwd, target);
  try {
    return statSync(abs).isFile() ? path.relative(vaultBasePath, abs) : null;
  } catch {
    return null;
  }
}

/** Content of a single-file Grep result: "12:text" match lines and
 *  "13-text" context lines, with the line numbers stripped. */
export function grepLinesWithoutFilename(resultText: string): string {
  const lines: string[] = [];
  for (const line of resultText.split("\n")) {
    const match = line.match(/^\d+[:-](.*)$/);
    if (match) lines.push(match[1] ?? "");
  }
  return lines.join("\n");
}

/** Short label for the tool call driving one assistant turn, shown live in
 *  the chat panel while a query is running. Deliberately terse (basename
 *  only for Read, not the full vault-relative path) since this is a
 *  transient status line, not a citation -- the real path shows up later in
 *  the sources panel if it becomes one. */
function describeToolUse(block: Record<string, unknown>): string {
  const name = typeof block.name === "string" ? block.name : "unknown";
  const input = (block.input ?? {}) as Record<string, unknown>;

  if (name === "Read" && typeof input.file_path === "string") return `Reading ${path.basename(input.file_path)}`;
  if (name === "Grep" && typeof input.pattern === "string") return `Searching for "${input.pattern}"`;
  if (name === "Glob" && typeof input.pattern === "string") return `Listing files matching "${input.pattern}"`;
  return `Running ${name}`;
}

/** Builds the live progress label for one already-parsed assistant event --
 *  separate from parseTranscript's full pass so that one stays a pure,
 *  unit-testable function against a complete captured log, while this is
 *  only ever used for the transient "what's it doing right now" status
 *  line. Caller is responsible for confirming event.type === "assistant"
 *  first (see runVaultQuery's rl.on("line") handler). */
function describeAssistantEvent(event: Record<string, unknown>, turn: number, maxTurns: number): QueryProgress {
  const message = event.message as { content?: unknown[] } | undefined;
  const blocks = Array.isArray(message?.content) ? (message!.content as Array<Record<string, unknown>>) : [];
  const toolBlock = blocks.find((b) => b?.type === "tool_use");
  const label = toolBlock ? describeToolUse(toolBlock) : "Reviewing what it's found…";

  return { turn, maxTurns, label };
}

/**
 * Pure transcript parser, split out from the process-spawning I/O below so
 * it can be unit-tested directly against a captured stream-json log instead
 * of only ever being exercised end-to-end through a live `claude` process.
 */
export function parseTranscript(
  lines: string[],
  vaultBasePath: string,
  cwd: string,
  maxTurns: number
): Omit<QueryRunResult, "timings"> & { apiMs: number | null } {
  const pendingByToolUseId = new Map<string, PendingToolUse>();
  const toolCalls: ToolCallRecord[] = [];
  let rawAnswer = "";
  let sessionId: string | null = null;
  let resultErrorInfo: string | null = null;
  let apiMs: number | null = null;

  for (const line of lines) {
    if (!line.trim()) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line);
    } catch {
      continue; // stray non-JSON output on stdout; ignore and keep going
    }

    const message = event.message as { content?: unknown[] } | undefined;

    if (event.type === "assistant" && Array.isArray(message?.content)) {
      for (const block of message!.content as Array<Record<string, unknown>>) {
        if (block?.type !== "tool_use" || typeof block.id !== "string") continue;
        const input = (block.input ?? {}) as Record<string, unknown>;
        const toolName = typeof block.name === "string" ? block.name : "unknown";
        // Only Read names a single file up front; Grep's `path` input is
        // usually a directory (or absent, meaning the whole vault), so its
        // per-file attribution instead comes from parsing the result text
        // itself -- see splitGrepResultByFile above.
        const file = toolName === "Read" && typeof input.file_path === "string" ? toVaultRelative(vaultBasePath, cwd, input.file_path) : null;
        const grepFile = toolName === "Grep" && typeof input.path === "string" ? singleFileTarget(vaultBasePath, cwd, input.path) : null;
        pendingByToolUseId.set(block.id, { toolUseId: block.id, toolName, file, grepFile });
      }
    } else if (event.type === "user" && Array.isArray(message?.content)) {
      for (const block of message!.content as Array<Record<string, unknown>>) {
        if (block?.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
        const pending = pendingByToolUseId.get(block.tool_use_id);
        if (!pending) continue;
        const text = extractText(block.content);

        if (pending.toolName === "Grep") {
          // splitGrepResultByFile's keys are relative to cwd (ripgrep prints
          // paths relative to wherever it was run from) -- convert each to
          // vault-relative the same way Read's file_path is, so a scoped
          // query (cwd inside a subfolder) still produces citations keyed
          // the same way an unscoped one would.
          // A Grep aimed at one file prints "12:text" with no filename, so
          // its lines can't be split by file -- attribute them to that file.
          if (pending.grepFile) {
            const matchedText = grepLinesWithoutFilename(text);
            if (matchedText) toolCalls.push({ toolUseId: pending.toolUseId, toolName: pending.toolName, file: pending.grepFile, resultText: matchedText });
            continue;
          }
          for (const [file, matchedText] of splitGrepResultByFile(text)) {
            const vaultRelFile = toVaultRelative(vaultBasePath, cwd, file);
            toolCalls.push({ toolUseId: pending.toolUseId, toolName: pending.toolName, file: vaultRelFile, resultText: matchedText });
          }
          continue;
        }

        if (pending.toolName !== "Read") continue; // Glob and anything else carries no quotable file content
        toolCalls.push({
          toolUseId: pending.toolUseId,
          toolName: pending.toolName,
          file: pending.file,
          resultText: stripLineNumberPrefixes(text),
        });
      }
    } else if (event.type === "result") {
      if (typeof event.duration_api_ms === "number") apiMs = event.duration_api_ms;
      if (typeof event.result === "string" && !event.is_error) {
        rawAnswer = event.result;
      } else if (event.subtype === "error_max_turns") {
        // claude doesn't auto-summarize what it found so far when it hits
        // --max-turns -- it just errors out. A friendly, actionable message
        // beats dumping the raw JSON event at the user.
        resultErrorInfo = `Ran out of search turns before finding a complete answer (limit: ${maxTurns}). Try increasing "Max turns" in Cited's settings, or narrow your question or search scope.`;
      } else {
        // Some other non-success result (is_error: true with a different
        // subtype, etc.) -- keep the whole event (truncated) as the best
        // available diagnostic rather than silently dropping it, since we
        // haven't seen this shape before and don't yet know how to give it
        // a friendlier message.
        resultErrorInfo = JSON.stringify(event).slice(0, 2000);
      }
    } else if (event.type === "system" && typeof event.session_id === "string") {
      sessionId = event.session_id;
    }
  }

  return { rawAnswer, toolCalls, sessionId, resultErrorInfo, apiMs };
}

/**
 * Runs `claude -p <prompt>` as an agentic, read-only vault search: Claude is
 * given Read/Grep/Glob and searches the vault itself, and we capture every
 * tool call's exact input/output from the stream-json event log. That
 * transcript -- not Claude's own prose -- is the source of truth for which
 * files were actually opened and what they actually contained; parseAnswer.ts
 * cross-checks Claude's claimed citations against it before trusting any of
 * them. See the design notes
 * for the full rationale.
 */
export interface VaultQueryOptions {
  claudeBin: string;
  vaultBasePath: string;
  prompt: string;
  maxTurns: number;
  scopePath: string | null;
  resumeSessionId?: string | null;
  callbacks?: QueryCallbacks;
  authToken?: string;
  /** A `--model` alias ("sonnet", "opus", "haiku"...) or full id; empty or
   *  absent uses the CLI's own default. */
  model?: string;
  /** `--effort`: how much the model thinks before answering. Empty or
   *  absent uses the model's default. */
  effort?: string;
}

export async function runVaultQuery(options: VaultQueryOptions): Promise<QueryRunResult> {
  const { claudeBin, vaultBasePath, prompt, maxTurns, scopePath, resumeSessionId, callbacks, authToken, model: requestedModel, effort } = options;
  const startedAt = Date.now();
  // Real execution-level scoping, not just a prompt request: Glob/Grep both
  // default to searching their own cwd when Claude doesn't pass an explicit
  // path, so spawning inside the scoped folder means an unscoped Glob/Grep
  // call is *already* confined to it -- no tokens spent reading files
  // outside the requested folder just to discard their citations afterward.
  // Not a hard sandbox (Claude could still pass an absolute path elsewhere),
  // which is why parseAnswer.ts's isWithinScope filter stays as a backstop.
  const queryCwd = scopePath ? path.join(vaultBasePath, scopePath) : vaultBasePath;
  if (scopePath && (!existsSync(queryCwd) || !statSync(queryCwd).isDirectory())) {
    throw new Error(`Cited: scope folder "${scopePath}" doesn't exist in this vault.`);
  }

  // Obsidian's Electron process doesn't inherit the login shell's env (proxy
  // vars a network may require, etc.) -- without this, `claude`
  // can silently hang trying to reach the API directly instead of failing
  // fast, which is indistinguishable from a slow query until the timeout.
  const env = await buildSpawnEnv(authToken);
  const prepMs = Date.now() - startedAt;

  return new Promise((resolve, reject) => {
    const args = [
      "-p",
      prompt,
      "--allowedTools",
      "Read,Grep,Glob",
      // Belt-and-suspenders: observed --allowedTools alone still letting a
      // Bash tool_use through in manual testing (likely a quirk of testing
      // from a nested claude session, but cheap to guard against
      // regardless) -- this plugin's entire premise is read-only search,
      // so Bash is explicitly denied on top of only allow-listing the
      // read-only tools.
      "--disallowedTools",
      "Bash",
      "--output-format",
      "stream-json",
      "--verbose",
      // Token-by-token stream_event lines, so the answer can be shown while
      // it's being written rather than only once the whole run is done.
      "--include-partial-messages",
      "--max-turns",
      String(maxTurns),
      ...NON_INTERACTIVE_ARGS,
    ];
    // Carries prior turns' context forward within the same conversation
    // (confirmed working via manual testing: a second call with --resume
    // <id> correctly recalled something only mentioned in the first call).
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    if (requestedModel) args.push("--model", requestedModel);
    if (effort) args.push("--effort", effort);

    // stdin explicitly closed (matches `< /dev/null`): we never pipe
    // anything in, but an open, unwritten stdin pipe (spawn()'s default)
    // makes claude wait ~3s to see if piped input is coming, which has been
    // observed to end in a non-zero exit rather than just a delay.
    const child = spawn(claudeBin, args, {
      cwd: queryCwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const rawLines: string[] = [];
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`Cited: claude timed out after ${TIMEOUT_MS / 1000}s.${authTokenHint(authToken, false)}`));
    }, TIMEOUT_MS);

    let turn = 0;
    let readyAt: number | null = null;
    let model: string | null = null;
    const textTracker = new StreamTextTracker();
    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(line);
      } catch {
        rawLines.push(line);
        return; // stray non-JSON output; parseTranscript already tolerates this too
      }
      const now = Date.now();
      // Partial-message deltas only drive the live answer; parseTranscript
      // works from the complete assistant/user events, so these aren't kept.
      if (event.type === "stream_event") {
        const text = textTracker.handle(event.event, now);
        if (text !== null) callbacks?.onAnswerText?.(text);
        return;
      }
      rawLines.push(line);
      if (event.type === "system" && event.subtype === "init" && readyAt === null) {
        readyAt = now;
        if (typeof event.model === "string") model = event.model;
      }
      const onProgress = callbacks?.onProgress;
      if (!onProgress) return;
      // Every assistant event is a new turn against claude's own --max-turns
      // cap, whether or not it contains a tool call (a turn can be pure
      // reasoning/the final answer), so the counter increments regardless.
      if (event.type !== "assistant") return;
      turn++;
      onProgress(describeAssistantEvent(event, turn, maxTurns));
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (isEnoent(err)) {
        reject(
          new Error(
            `Cited couldn't find the claude CLI (looked for "${claudeBin}"). Make sure Claude Code is installed and that running "claude" works in a regular terminal, then restart Obsidian.`
          )
        );
        return;
      }
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const { apiMs, ...result } = parseTranscript(rawLines, vaultBasePath, queryCwd, maxTurns);
      const sinceStart = (at: number | null) => (at === null ? null : at - startedAt);
      const timings: QueryTimings = {
        totalMs: Date.now() - startedAt,
        prepMs,
        readyMs: sinceStart(readyAt),
        answerStartMs: sinceStart(textTracker.answerStartedAt()),
        citationsStartMs: sinceStart(textTracker.citationsStartedAt()),
        searchTurns: textTracker.searchTurns(),
        apiMs,
        model,
      };
      console.log("[Cited] query timings", timings);
      if (code !== 0 && !result.rawAnswer) {
        // Prefer the JSON stream's own error info (claude often reports
        // failures there, not stderr) over stderr, over a bare exit code.
        const detail = result.resultErrorInfo ?? (stderr ? stderr.slice(0, 2000) : null);
        const hint = detail && AUTH_FAILURE_PATTERN.test(detail) ? authTokenHint(authToken, true) : "";
        reject(new Error(`Cited: claude exited with code ${code}${detail ? `: ${detail}` : ""}${hint}`));
        return;
      }
      resolve({ ...result, timings });
    });
  });
}

/** Backs the settings tab's Test button: a minimal, tool-less round trip
 *  with the same flags/env a real query uses, so a pass means queries will
 *  authenticate and reach the API. Runs from the OS temp dir since it needs
 *  no vault access. Throws a readable message on failure. */
export async function testClaudeConnection(claudeBin: string, authToken?: string): Promise<void> {
  const env = await buildSpawnEnv(authToken);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(claudeBin, ["-p", "Reply with exactly: OK", "--allowedTools", "", "--output-format", "json", ...NON_INTERACTIVE_ARGS], {
      cwd: tmpdir(),
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`No response after ${TEST_TIMEOUT_MS / 1000}s.`));
    }, TEST_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(isEnoent(err) ? new Error(`Couldn't find the claude CLI (looked for "${claudeBin}").`) : err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let isError = code !== 0;
      let detail = stderr.trim();
      try {
        const parsed = JSON.parse(stdout) as { is_error?: boolean; result?: unknown };
        if (parsed.is_error) isError = true;
        if (isError && typeof parsed.result === "string") detail = parsed.result;
      } catch {
        if (!detail) detail = stdout.trim();
      }
      if (isError) reject(new Error(`claude exited with code ${code}${detail ? `: ${detail.slice(0, 500)}` : ""}`));
      else resolve();
    });
  });
}
