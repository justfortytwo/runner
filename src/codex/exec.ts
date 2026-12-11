import type { spawn as nodeSpawn } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duration, validatePrompt, type RuntimeOptions } from '../command.js';
import { RunnerIsolationError, RunnerSpawnError } from '../errors.js';
import { boundOutputDrain, shutdown } from '../lifecycle.js';
import type { RunResult } from '../runner.js';
import { codexExecArgs } from './args.js';
import { isolationSupported, parseCodexVersion } from './version.js';

type Spawn = typeof nodeSpawn;
const STDERR_TAIL_BYTES = 4096;
const VERSION_BOUND_MS = 10_000;

function readVersion(bin: string, spawn: Spawn, env: NodeJS.ProcessEnv | undefined, boundMs: number): Promise<string | undefined> {
  return new Promise(resolve => {
    let out = '';
    let child;
    try { child = spawn(bin, ['--version'], { env, shell: false, stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { resolve(undefined); return; }
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(undefined); }, boundMs);
    child.stdout?.setEncoding?.('utf8');
    child.stdout?.on('data', (data: string | Buffer) => { out += data.toString(); });
    child.once('error', () => { clearTimeout(timer); resolve(undefined); });
    child.once('close', code => { clearTimeout(timer); resolve(code === 0 ? parseCodexVersion(out) : undefined); });
  });
}

function failure(events: unknown[]): string {
  let message = '';
  for (const e of events as Array<{ type?: string; message?: unknown; error?: { message?: unknown } }>) {
    if (e.type === 'turn.failed' && typeof e.error?.message === 'string') return e.error.message;
    if (e.type === 'error' && typeof e.message === 'string') message = e.message;
  }
  return message;
}

function resultFrom(events: unknown[], code: number | null, stderrTail: string): RunResult {
  let sessionId: string | undefined, text = '', completed = false;
  for (const e of events as Array<{ type?: string; thread_id?: unknown; item?: { type?: string; text?: unknown } }>) {
    if (e.type === 'thread.started' && typeof e.thread_id === 'string') sessionId = e.thread_id;
    else if (e.type === 'turn.completed') completed = true;
    else if (e.type === 'item.completed' && e.item?.type === 'agent_message' && typeof e.item.text === 'string') text = e.item.text;
  }
  const ok = completed && code === 0;
  const result: RunResult = { ok, text: ok ? text : failure(events) || text || stderrTail, raw: events };
  if (sessionId !== undefined) result.sessionId = sessionId;
  return result;
}

export async function runCodex(bin: string, spawn: Spawn, config: RuntimeOptions, prompt: string,
  timeoutMs?: number, versionBoundMs: number = VERSION_BOUND_MS): Promise<RunResult> {
  validatePrompt(prompt);
  duration(timeoutMs, 'timeoutMs');
  if (config.isolated) {
    const version = await readVersion(bin, spawn, config.env, versionBoundMs);
    if (!isolationSupported(version)) {
      throw new RunnerIsolationError(version === undefined ? 'the Codex version could not be read' : `Codex ${version} is outside the tested range`);
    }
  }
  const temps: string[] = [];
  const temp = async (name: string) => {
    const dir = await mkdtemp(join(tmpdir(), name));
    temps.push(dir);
    await chmod(dir, 0o700);
    return dir;
  };
  try {
    let cwd = config.cwd, instructionsFile: string | undefined;
    if (config.isolated) cwd = await temp('runner-codex-cwd-');
    if (config.isolated || (config.systemPrompt !== undefined && config.systemPromptMode === 'replace')) {
      instructionsFile = join(await temp('runner-codex-instructions-'), 'instructions.md');
      await writeFile(instructionsFile, config.systemPrompt ?? '', { mode: 0o600 });
    }
    const args = codexExecArgs({ ...config, cwd }, prompt, instructionsFile);
    return await new Promise<RunResult>((resolve, reject) => {
      let child;
      try { child = spawn(bin, args, { cwd, env: config.env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] }); }
      catch (cause) { reject(new RunnerSpawnError(cause, 'Codex CLI')); return; }
      const grace = config.shutdownGraceMs ?? 1000;
      boundOutputDrain(child, grace);
      let out = '', timedOut = false;
      let stopShutdown: (() => void) | undefined;
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => { timedOut = true; stopShutdown = shutdown(child, grace, false); }, timeoutMs);
      child.stdout?.setEncoding?.('utf8');
      child.stdout?.on('data', (data: string | Buffer) => { out += data.toString(); });
      let tail = Buffer.alloc(0);
      child.stderr?.on('data', (data: string | Buffer) => {
        tail = Buffer.concat([tail, Buffer.from(data)]);
        if (tail.length > STDERR_TAIL_BYTES) tail = tail.subarray(tail.length - STDERR_TAIL_BYTES);
      });
      child.once('error', cause => { clearTimeout(timer); stopShutdown?.(); reject(new RunnerSpawnError(cause, 'Codex CLI')); });
      child.once('close', code => {
        clearTimeout(timer); stopShutdown?.();
        if (timedOut) { resolve({ ok: false, text: '', raw: null }); return; }
        const events: unknown[] = [];
        for (const line of out.split('\n')) {
          try {
            const event: unknown = JSON.parse(line);
            if (typeof event === 'object' && event !== null && !Array.isArray(event)) events.push(event);
          } catch { /* stray non-JSON output */ }
        }
        resolve(resultFrom(events, code, tail.toString('utf8').trim()));
      });
    });
  } finally {
    await Promise.all(temps.map(dir => rm(dir, { recursive: true, force: true })));
  }
}
