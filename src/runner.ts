import { spawn as nodeSpawn } from 'node:child_process';
import { command, configuration, duration, validatePrompt, type RunnerOptions, type RunOptions, type RuntimeOptions } from './command.js';
import { RunnerSpawnError } from './errors.js';
import { boundOutputDrain, shutdown } from './lifecycle.js';
import { RunnerSession } from './session.js';
import { runCodex } from './codex/exec.js';
import { CodexSession } from './codex/session.js';
import type { AgentSession, HeldCall } from './runtime.js';
export type { RunnerOptions, RunOptions, RuntimeOptions } from './command.js';
export interface RunResult {
  ok: boolean; text: string; raw: unknown;
  sessionId?: string; turnId?: string; nativeHeld?: HeldCall;
  /** Set when the caller's AbortSignal stopped the run. */
  aborted?: true;
}
export function resultFrom(raw: unknown, success = true): RunResult {
  const value = raw as { result?: unknown; is_error?: unknown; session_id?: unknown; stop_reason?: unknown; deferred_tool_use?: { id?: unknown; name?: unknown; input?: unknown } } | null;
  const result: RunResult = { ok: success && !value?.is_error, text: typeof value?.result === 'string' ? value.result : '', raw };
  if (typeof value?.session_id === 'string') result.sessionId = value.session_id;
  const held = value?.deferred_tool_use;
  if (value?.stop_reason === 'tool_deferred' && typeof held?.name === 'string') {
    result.nativeHeld = { id: typeof held.id === 'string' ? held.id : '', name: held.name,
      input: held.input && typeof held.input === 'object' ? held.input as Record<string, unknown> : {} };
  }
  return result;
}
export interface Runner {
  run(options: RunOptions): Promise<RunResult>;
  createSession(options?: RuntimeOptions): Promise<AgentSession>;
}
export function createRunner(opts: RunnerOptions = {}): Runner {
  const defaults = { ...opts, env: { ...opts.env }, args: [...(opts.args ?? [])] };
  const spawn = opts.spawn ?? nodeSpawn;
  const codex = opts.runtime === 'codex';
  const bin = opts.bin ?? (codex ? process.env['CODEX_BIN'] ?? 'codex' : process.env['CLAUDE_BIN'] ?? 'claude');
  const defaultTimeout = opts.timeoutMs;
  duration(defaultTimeout, 'timeoutMs');
  const run = async (options: RunOptions): Promise<RunResult> => {
    validatePrompt(options.prompt);
    const config = configuration(defaults, options);
    if (codex) {
      const limit = options.timeoutMs ?? defaultTimeout;
      duration(limit, 'timeoutMs');
      return runCodex(bin, spawn, config, options.prompt, limit, options.signal);
    }
    const args = command(config, false, options.prompt);
    const timeoutMs = options.timeoutMs ?? defaultTimeout;
    duration(timeoutMs, 'timeoutMs');
    const signal = options.signal;
    if (signal?.aborted) return { ok: false, text: '', raw: null, aborted: true };
    return new Promise((resolve, reject) => {
      let child;
      try { child = spawn(bin, args, { cwd: config.cwd, env: config.env, shell: false, stdio: ['pipe', 'pipe', 'pipe'] }); }
      catch (cause) { reject(new RunnerSpawnError(cause)); return; }
      boundOutputDrain(child, config.shutdownGraceMs ?? 1000);
      let out = '', timedOut = false, aborted = false;
      let stopShutdown: (() => void) | undefined;
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
        if (aborted) return;
        timedOut = true; stopShutdown = shutdown(child, config.shutdownGraceMs ?? 1000, false);
      }, timeoutMs);
      const onAbort = () => {
        if (timedOut || aborted) return;
        aborted = true; clearTimeout(timer); stopShutdown = shutdown(child, config.shutdownGraceMs ?? 1000, false);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const settled = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); stopShutdown?.(); };
      child.stdout?.setEncoding?.('utf8');
      child.stdout?.on('data', (data: string | Buffer) => { out += data.toString(); });
      child.stderr?.resume?.();
      child.stdin?.on('error', () => {});
      child.stdin?.end();
      child.once('error', cause => { settled(); reject(new RunnerSpawnError(cause)); });
      child.once('close', code => {
        settled();
        if (aborted) { resolve({ ok: false, text: '', raw: null, aborted: true }); return; }
        if (timedOut) { resolve({ ok: false, text: '', raw: null }); return; }
        try { resolve(resultFrom(JSON.parse(out), code === 0)); }
        catch { resolve({ ok: false, text: out, raw: null }); }
      });
    });
  };
  return {
    run,
    createSession: (options: RuntimeOptions = {}) => codex
      ? CodexSession.start(bin, spawn, configuration(defaults, options))
      : RunnerSession.start(bin, spawn, configuration(defaults, options)),
  };
}
