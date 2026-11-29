import { ChildProcessWithoutNullStreams, spawn } from "child_process";
import { existsSync, statSync } from "fs";
import * as readline from "readline";
import * as path from "path";
import { isEnoent } from "../util/errors";
import type { QueryTimings } from "../model";
import { StreamTextTracker } from "./streamText";
import {
  AUTH_FAILURE_PATTERN,
  authTokenHint,
  buildSpawnEnv,
  describeAssistantEvent,
  NON_INTERACTIVE_ARGS,
  parseTranscript,
  QueryCallbacks,
  QueryRunResult,
  TIMEOUT_MS,
} from "./queryVault";

/** Everything a `claude` process is started with. Two questions can share
 *  a process only if all of these match (see ClaudePool). */
export interface ProcessSpec {
  claudeBin: string;
  vaultBasePath: string;
  /** Where claude runs: the vault root, or the question's scope folder. */
  cwd: string;
  maxTurns: number;
  authToken?: string;
  model?: string;
  effort?: string;
  /** The conversation to continue, for a process started for a follow-up
   *  (or a reopened conversation). Null starts a new conversation. */
  resumeSessionId: string | null;
}

/** A question that ended with a failed `result` event. Carries what the
 *  run had gathered so far, so a recoverable failure (running out of
 *  search turns) can still be answered from it. */
export class ClaudeResultError extends Error {
  constructor(message: string, readonly subtype: string | null, readonly partial: Omit<AskResult, "timings">) {
    super(message);
  }
}

/** The user pressed Stop. */
export class QueryCancelledError extends Error {
  constructor() {
    super("Stopped.");
  }
}

/** Sent after Claude runs out of search turns: the conversation still holds
 *  everything it read, so it can answer from that instead of failing. */
const OUT_OF_TURNS_PROMPT =
  "You've used all your search turns. Don't use any more tools. Answer the original question now from what you've already found, in exactly the same two-part format (answer, then the citations line and JSON). If what you found only partly answers it, say what's missing.";

/** The spec minus the conversation: what has to match for reuse. */
function launchKey(spec: ProcessSpec): string {
  const { resumeSessionId: _ignored, ...rest } = spec;
  return JSON.stringify(rest);
}

/** One answered question, with timings counted from when it was sent. */
type AskResult = Omit<QueryRunResult, "timings"> & { timings: Omit<QueryTimings, "prepMs"> };

interface ActiveQuestion {
  startedAt: number;
  lines: string[];
  tracker: StreamTextTracker;
  turn: number;
  readyAt: number | null;
  model: string | null;
  callbacks?: QueryCallbacks;
  resolve: (result: AskResult) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * One long-running `claude -p --input-format stream-json` process. It does
 * its start-up (settings, hooks, plugins) as soon as it's spawned, then
 * answers each question written to its stdin, keeping the conversation in
 * memory between them -- so a question sent to a ready process skips both
 * start-up and the `--resume` reload. Verified with the CLI: start-up
 * finishes before any input, each question gets its own `system` init and
 * `result` event, and context carries over between questions.
 */
export class ClaudeProcess {
  readonly key: string;
  /** The conversation this process holds: the spec's resume id until the
   *  first question reports its own. */
  sessionId: string | null;
  private child: ChildProcessWithoutNullStreams;
  private current: ActiveQuestion | null = null;
  private stderr = "";
  private exited = false;
  private used = false;

  private constructor(readonly spec: ProcessSpec, env: NodeJS.ProcessEnv) {
    this.key = launchKey(spec);
    this.sessionId = spec.resumeSessionId;

    const args = [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      // Token-by-token stream_event lines, so the answer can be shown while
      // it's being written rather than only once the whole run is done.
      "--include-partial-messages",
      "--allowedTools",
      "Read,Grep,Glob",
      // Belt-and-suspenders: --allowedTools alone was once observed letting
      // a Bash call through in manual testing; Cited is read-only by design.
      "--disallowedTools",
      "Bash",
      "--max-turns",
      String(spec.maxTurns),
      ...NON_INTERACTIVE_ARGS,
    ];
    if (spec.resumeSessionId) args.push("--resume", spec.resumeSessionId);
    if (spec.model) args.push("--model", spec.model);
    if (spec.effort) args.push("--effort", spec.effort);

    // stdin stays open: it's how questions are sent. Closing it (or Obsidian
    // quitting) makes claude exit by itself.
    this.child = spawn(spec.claudeBin, args, { cwd: spec.cwd, env, stdio: ["pipe", "pipe", "pipe"] });

    readline.createInterface({ input: this.child.stdout }).on("line", (line) => this.onLine(line));
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-4000);
    });
    this.child.stdin.on("error", () => {
      // EPIPE after the process died; the close handler reports it.
    });
    this.child.on("error", (err) => this.onExit(null, err));
    this.child.on("close", (code) => this.onExit(code, null));
  }

  /** Builds the env (login-shell lookup, cached after the first call) and
   *  starts the process. Resolves as soon as it's spawned, not when it's
   *  ready: a question sent early just waits in its stdin. */
  static async start(spec: ProcessSpec): Promise<ClaudeProcess> {
    const env = await buildSpawnEnv(spec.authToken);
    return new ClaudeProcess(spec, env);
  }

  get alive(): boolean {
    return !this.exited;
  }

  get busy(): boolean {
    return this.current !== null;
  }

  /** Whether a question in conversation `sessionId` can go to this process. */
  canAnswer(key: string, sessionId: string | null): boolean {
    if (!this.alive || this.busy || key !== this.key) return false;
    // Unused: it was started for exactly this conversation (or a new one).
    // Used: it holds whatever conversation its last answer reported.
    return this.used ? this.sessionId !== null && this.sessionId === sessionId : this.spec.resumeSessionId === sessionId;
  }

  ask(prompt: string, callbacks?: QueryCallbacks): Promise<AskResult> {
    return new Promise<AskResult>((resolve, reject) => {
      if (!this.alive) return reject(new Error("Cited: the claude process had already exited."));
      if (this.busy) return reject(new Error("Cited: already answering a question."));
      this.used = true;
      const timer = setTimeout(() => {
        this.fail(new Error(`Cited: claude timed out after ${TIMEOUT_MS / 1000}s.${authTokenHint(this.spec.authToken, false)}`));
        this.kill();
      }, TIMEOUT_MS);
      this.current = {
        startedAt: Date.now(),
        lines: [],
        tracker: new StreamTextTracker(),
        turn: 0,
        readyAt: null,
        model: null,
        callbacks,
        resolve,
        reject,
        timer,
      };
      const message = { type: "user", message: { role: "user", content: prompt } };
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    });
  }

  /** Abandons the current question (Stop) and shuts the process down: its
   *  conversation state mid-answer isn't something to build on. */
  cancel(): void {
    this.fail(new QueryCancelledError());
    this.kill();
  }

  kill(): void {
    if (this.exited) return;
    this.child.stdin.end();
    this.child.kill();
  }

  private onLine(line: string): void {
    const q = this.current;
    // Start-up output (hooks, plugin status) and anything after a result
    // arrives with no question waiting: nothing to record.
    if (!q || !line.trim()) return;

    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line);
    } catch {
      q.lines.push(line); // stray non-JSON output; parseTranscript tolerates it
      return;
    }
    const now = Date.now();

    // Partial-message deltas only drive the live answer; parseTranscript
    // works from the complete assistant/user events, so these aren't kept.
    if (event.type === "stream_event") {
      const text = q.tracker.handle(event.event, now);
      if (text !== null) q.callbacks?.onAnswerText?.(text);
      return;
    }
    q.lines.push(line);

    if (event.type === "system" && event.subtype === "init" && q.readyAt === null) {
      q.readyAt = now;
      if (typeof event.model === "string") q.model = event.model;
    }
    if (event.type === "assistant") {
      // Each assistant event is a turn against --max-turns, tool call or not.
      q.turn++;
      q.callbacks?.onProgress?.(describeAssistantEvent(event, q.turn, this.spec.maxTurns));
    }
    if (event.type === "result") this.finish(q);
  }

  private finish(q: ActiveQuestion): void {
    clearTimeout(q.timer);
    this.current = null;
    const { apiMs, ...result } = parseTranscript(q.lines, this.spec.vaultBasePath, this.spec.cwd, this.spec.maxTurns);
    if (result.sessionId) this.sessionId = result.sessionId;
    if (!result.rawAnswer && result.resultErrorInfo) {
      const hint = AUTH_FAILURE_PATTERN.test(result.resultErrorInfo) ? authTokenHint(this.spec.authToken, true) : "";
      q.reject(new ClaudeResultError(`Cited: ${result.resultErrorInfo}${hint}`, result.resultSubtype, result));
      return;
    }
    const since = (at: number | null) => (at === null ? null : at - q.startedAt);
    q.resolve({
      ...result,
      timings: {
        totalMs: Date.now() - q.startedAt,
        readyMs: since(q.readyAt),
        answerStartMs: since(q.tracker.answerStartedAt()),
        citationsStartMs: since(q.tracker.citationsStartedAt()),
        searchTurns: q.tracker.searchTurns(),
        apiMs,
        model: q.model,
      },
    });
  }

  private fail(err: Error): void {
    const q = this.current;
    if (!q) return;
    clearTimeout(q.timer);
    this.current = null;
    q.reject(err);
  }

  private onExit(code: number | null, err: Error | null): void {
    if (this.exited) return;
    this.exited = true;
    if (!this.current) return;
    if (err && isEnoent(err)) {
      this.fail(
        new Error(
          `Cited couldn't find the claude CLI (looked for "${this.spec.claudeBin}"). Make sure Claude Code is installed and that running "claude" works in a regular terminal, then restart Obsidian.`
        )
      );
      return;
    }
    if (err) {
      this.fail(err);
      return;
    }
    // Exited mid-question: prefer claude's own error event over stderr,
    // over a bare exit code.
    const partial = parseTranscript(this.current.lines, this.spec.vaultBasePath, this.spec.cwd, this.spec.maxTurns);
    const detail = partial.resultErrorInfo ?? (this.stderr.trim() ? this.stderr.trim().slice(0, 2000) : null);
    const hint = detail && AUTH_FAILURE_PATTERN.test(detail) ? authTokenHint(this.spec.authToken, true) : "";
    this.fail(new Error(`Cited: claude exited with code ${code}${detail ? `: ${detail}` : ""}${hint}`));
  }
}

/** How long a ready process is kept with no questions before it's shut
 *  down. Bounds what an idle process can cost (plugins the user has
 *  installed into Claude Code still run inside it). */
export const IDLE_SHUTDOWN_MS = 5 * 60_000;

/**
 * Keeps at most one ready `claude` process: the one holding the current
 * conversation, or one started ahead of the next question. A question that
 * matches it (same folder, model, settings and conversation) goes straight
 * to it; anything else replaces it.
 */
export class ClaudePool {
  private process: ClaudeProcess | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  /** Starts a process for `spec` now, unless a matching one is ready. */
  prewarm(spec: ProcessSpec): void {
    if (this.matching(spec)) {
      this.resetIdleTimer();
      return;
    }
    void this.replace(spec).catch((err) => console.warn("[Cited] couldn't start claude ahead of time", err));
  }

  /** A process for `spec`: the ready one if it matches, else a new one.
   *  `warm` says which. */
  async acquire(spec: ProcessSpec): Promise<{ process: ClaudeProcess; warm: boolean }> {
    this.clearIdleTimer();
    const ready = this.matching(spec);
    if (ready) return { process: ready, warm: true };
    return { process: await this.replace(spec), warm: false };
  }

  /** After a question: keep the process for a follow-up, for a while. */
  release(): void {
    this.resetIdleTimer();
  }

  dispose(): void {
    this.clearIdleTimer();
    this.process?.kill();
    this.process = null;
  }

  private matching(spec: ProcessSpec): ClaudeProcess | null {
    const p = this.process;
    return p && p.canAnswer(launchKey(spec), spec.resumeSessionId) ? p : null;
  }

  private async replace(spec: ProcessSpec): Promise<ClaudeProcess> {
    this.dispose();
    const started = await ClaudeProcess.start(spec);
    // A newer replace() may have run while the env was resolving.
    if (this.process) started.kill();
    else this.process = started;
    this.resetIdleTimer();
    return started;
  }

  private resetIdleTimer(): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      if (this.process?.busy) return;
      this.dispose();
    }, IDLE_SHUTDOWN_MS);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}

/** Where claude runs for a question: the vault root or its scope folder.
 *  Running inside the scope folder confines Glob/Grep's default search
 *  root to it; parseAnswer.ts's scope filter stays as the backstop. */
export function queryCwd(vaultBasePath: string, scopePath: string | null): string {
  const cwd = scopePath ? path.join(vaultBasePath, scopePath) : vaultBasePath;
  if (scopePath && (!existsSync(cwd) || !statSync(cwd).isDirectory())) {
    throw new Error(`Cited: scope folder "${scopePath}" doesn't exist in this vault.`);
  }
  return cwd;
}

export interface VaultQueryOptions {
  spec: ProcessSpec;
  prompt: string;
  callbacks?: QueryCallbacks;
  /** Reuse a ready process when one matches. Without a pool, a process is
   *  started for this one question and closed after it. */
  pool?: ClaudePool;
  /** Aborting stops the question (and its process). */
  signal?: AbortSignal;
}

/**
 * Asks one question as an agentic, read-only vault search: Claude gets
 * Read/Grep/Glob and searches the vault itself, and every tool call's exact
 * input/output is captured from the stream-json log. That transcript -- not
 * Claude's own prose -- is the source of truth for which files were opened
 * and what they contained; parseAnswer.ts checks every citation against it.
 */
export async function runVaultQuery(options: VaultQueryOptions): Promise<QueryRunResult> {
  const startedAt = Date.now();
  const { spec, pool, signal } = options;
  if (signal?.aborted) throw new QueryCancelledError();
  const { process: claude, warm } = pool ? await pool.acquire(spec) : { process: await ClaudeProcess.start(spec), warm: false };
  const prepMs = Date.now() - startedAt;
  const onAbort = () => claude.cancel();
  signal?.addEventListener("abort", onAbort);
  try {
    if (signal?.aborted) throw new QueryCancelledError();
    let result: AskResult;
    let partial = false;
    try {
      result = await claude.ask(options.prompt, options.callbacks);
    } catch (err) {
      if (!(err instanceof ClaudeResultError) || err.subtype !== "error_max_turns" || !claude.alive || signal?.aborted) throw err;
      // Out of search turns: ask for an answer from what it already read.
      // Its earlier tool calls are still the evidence citations are
      // checked against.
      const askedAt = Date.now();
      const recovery = await claude.ask(OUT_OF_TURNS_PROMPT, options.callbacks);
      const offset = askedAt - startedAt - prepMs;
      const shiftBy = (ms: number | null) => (ms === null ? null : ms + offset);
      result = {
        ...recovery,
        toolCalls: [...err.partial.toolCalls, ...recovery.toolCalls],
        steps: [...err.partial.steps, ...recovery.steps],
        sessionId: recovery.sessionId ?? err.partial.sessionId,
        timings: {
          ...recovery.timings,
          totalMs: recovery.timings.totalMs + offset,
          readyMs: shiftBy(recovery.timings.readyMs),
          answerStartMs: shiftBy(recovery.timings.answerStartMs),
          citationsStartMs: shiftBy(recovery.timings.citationsStartMs),
        },
      };
      partial = true;
    }
    // Marks from ask() count from when the question was written; shift
    // them to count from when this call started.
    const shift = (ms: number | null) => (ms === null ? null : ms + prepMs);
    const t = result.timings;
    const timings: QueryTimings = {
      ...t,
      totalMs: t.totalMs + prepMs,
      prepMs,
      readyMs: shift(t.readyMs),
      answerStartMs: shift(t.answerStartMs),
      citationsStartMs: shift(t.citationsStartMs),
      warmStart: warm,
    };
    console.log("[Cited] query timings", timings);
    return { ...result, partial, timings };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (pool) pool.release();
    else claude.kill();
  }
}
