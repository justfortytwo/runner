import type { spawn } from 'node:child_process';
import type { Runtime } from './runtime.js';

export interface RuntimeOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  args?: readonly string[];
  resumeSessionId?: string;
  /** Grace period for EOF and then SIGTERM, in milliseconds. Default 1000. */
  shutdownGraceMs?: number;
  /** Instructions for the agent; appended to the default prompt unless systemPromptMode is 'replace'. */
  systemPrompt?: string;
  systemPromptMode?: 'append' | 'replace';
  /** Lock the run down: no tools, MCP, slash commands, settings or session persistence. Needs systemPrompt. */
  isolated?: boolean;
  /** Codex only: idle limit for one turn in milliseconds. Default 600000. */
  turnIdleMs?: number;
  /** Codex sessions only: limit for the start handshake in milliseconds. Default 30000. */
  startTimeoutMs?: number;
}
export interface RunnerOptions extends RuntimeOptions {
  spawn?: typeof spawn;
  bin?: string;
  runtime?: Runtime;
  /** Explicit one-shot wall-clock limit. Undefined means no limit. */
  timeoutMs?: number;
}
export interface RunOptions extends RuntimeOptions {
  prompt: string;
  timeoutMs?: number;
  /** Stops this run when aborted; the result has `aborted: true`. Per run, never a runner default. */
  signal?: AbortSignal;
}
export function duration(value: number | undefined, name: string): void {
  if (value !== undefined && (!Number.isFinite(value) || value < 0 || value > 2_147_483_647)) {
    throw new TypeError(`${name} must be a finite nonnegative timer duration`);
  }
}
export function configuration(defaults: RunnerOptions, options: RuntimeOptions): RuntimeOptions {
  const config: RuntimeOptions = {
    cwd: options.cwd ?? defaults.cwd,
    env: { ...process.env, ...defaults.env, ...options.env },
    args: [...(defaults.args ?? []), ...(options.args ?? [])],
    resumeSessionId: options.resumeSessionId ?? defaults.resumeSessionId,
    shutdownGraceMs: options.shutdownGraceMs ?? defaults.shutdownGraceMs,
    systemPrompt: options.systemPrompt ?? defaults.systemPrompt,
    systemPromptMode: options.systemPromptMode ?? defaults.systemPromptMode,
    isolated: options.isolated ?? defaults.isolated,
    turnIdleMs: options.turnIdleMs ?? defaults.turnIdleMs,
    startTimeoutMs: options.startTimeoutMs ?? defaults.startTimeoutMs,
  };
  duration(config.shutdownGraceMs, 'shutdownGraceMs');
  duration(config.turnIdleMs, 'turnIdleMs');
  duration(config.startTimeoutMs, 'startTimeoutMs');
  return config;
}
/** Extra Claude arguments must be plain strings and leave the runner's own flags alone. */
export function validateArgs(args: readonly unknown[]): asserts args is readonly string[] {
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.includes('\0')) throw new TypeError('Arguments must be strings without NUL');
    if (/^--(?:input-format|output-format)(?:=|$)/.test(arg)) {
      throw new TypeError('The runner owns input-format and output-format');
    }
  }
}

/** Environment variable carrying extra Claude arguments as a JSON array of strings. */
export const CLAUDE_ARGS_ENV = 'FORTYTWO_CLAUDE_ARGS';

/**
 * Extra Claude arguments an operator set for this install, e.g. `["--chrome"]`.
 * A JSON array keeps each argument intact (no shell splitting). createRunner never
 * reads this on its own: a caller that wants operator arguments passes the result
 * as `args`, so locked-down runs (isolated workers) stay unaffected.
 */
export function claudeArgsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env[CLAUDE_ARGS_ENV];
  if (raw === undefined || !raw.trim()) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw new TypeError(`${CLAUDE_ARGS_ENV} must be a JSON array of strings, e.g. ["--chrome"]`); }
  if (!Array.isArray(parsed)) throw new TypeError(`${CLAUDE_ARGS_ENV} must be a JSON array of strings, e.g. ["--chrome"]`);
  try { validateArgs(parsed); }
  catch (e) { throw new TypeError(`${CLAUDE_ARGS_ENV}: ${(e as Error).message}`); }
  return [...parsed];
}
export function command(options: RuntimeOptions, streaming: boolean, prompt?: string): string[] {
  const args = options.args ?? [];
  validateArgs(args);
  if (options.resumeSessionId !== undefined && (!options.resumeSessionId.trim() || options.resumeSessionId.includes('\0'))) {
    throw new TypeError('resumeSessionId must be nonempty and contain no NUL');
  }
  if (options.isolated && options.systemPrompt === undefined) throw new TypeError('isolated runs need a systemPrompt');
  const isolated = options.isolated ? ['--safe-mode', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--disable-slash-commands', '--no-session-persistence', '--setting-sources', ''] : [];
  const system = options.systemPrompt === undefined ? []
    : [options.systemPromptMode === 'replace' ? '--system-prompt' : '--append-system-prompt', options.systemPrompt];
  return ['-p', ...(streaming ? ['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--replay-user-messages'] : ['--output-format', 'json']),
    ...isolated, ...system, ...args, ...(options.resumeSessionId ? ['--resume', options.resumeSessionId] : []),
    ...(prompt === undefined ? [] : [prompt])];
}
export function validatePrompt(prompt: string): void {
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.includes('\0')) {
    throw new TypeError('Prompt must be a nonempty string without NUL');
  }
}
