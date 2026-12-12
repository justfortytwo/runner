import { describe, it, expect } from 'vitest';
import { resolve } from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRunner, RunnerIsolationError } from '../src/index.js';
import { spawn } from 'node:child_process';

const bin = resolve('test/fixtures/codex.mjs');
const runner = (env: NodeJS.ProcessEnv = {}) => createRunner({ runtime: 'codex', bin, env });
const argvOf = (text: string): string[] => JSON.parse(text);
const after = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1]!;
const modelFile = (argv: string[]) => /^model_instructions_file="(.*)"$/.exec(argv.find(a => a.startsWith('model_instructions_file='))!)![1]!;

describe('codex run', () => {
  it('runs a prompt and returns the last agent message', async () => {
    const out = await runner().run({ prompt: 'hi' });
    expect(out).toMatchObject({ ok: true, text: 'hi' });
    expect(out.sessionId).toMatch(/^thread-/);
    expect(out.turnId).toBeUndefined();
    expect(Array.isArray(out.raw)).toBe(true);
  });
  it('skips stray stdout that is not a JSON object', async () => {
    const out = await runner().run({ prompt: 'junk' });
    expect(out).toMatchObject({ ok: true, text: 'ok' });
  });
  it('config-warning error items do not fail a run', async () => {
    const out = await runner().run({ prompt: 'hi' });
    expect((out.raw as any[]).filter(e => e.item?.type === 'error')).toHaveLength(2);
    expect(out.ok).toBe(true);
  });
  it('a failed turn is ok:false with the message', async () => {
    const out = await runner().run({ prompt: 'fail' });
    expect(out.ok).toBe(false);
    expect(out.text).toContain('boom');
  });
  it('a run that dies before printing JSON carries the stderr tail as text', async () => {
    expect(await runner().run({ prompt: 'nologin' })).toMatchObject({ ok: false, text: 'Not logged in', raw: [] });
  });
  it('keeps only the last 4096 bytes of stderr', async () => {
    const out = await runner().run({ prompt: 'noisy' });
    expect(out.ok).toBe(false);
    expect(Buffer.byteLength(out.text)).toBeLessThanOrEqual(4096);
    expect(out.text.endsWith('END')).toBe(true);
  });
  it('a failure message from the events wins over stderr', async () => {
    expect((await runner().run({ prompt: 'fail' })).text).toBe('boom');
  });
  it('a successful run ignores stderr', async () => {
    expect(await runner().run({ prompt: 'chatty' })).toMatchObject({ ok: true, text: 'chatty' });
  });
  it('spawn failures name Codex CLI', async () => {
    await expect(createRunner({ runtime: 'codex', bin: '/missing/codex' }).run({ prompt: 'hi' })).rejects.toThrow('Failed to spawn Codex CLI');
  });
  it('resumes by session id', async () => {
    expect((await runner().run({ prompt: 'hi', resumeSessionId: 't9' })).sessionId).toBe('t9');
  });
  it('stdin is closed', async () => {
    expect((await runner().run({ prompt: 'stdin' })).text).toBe('closed');
  });
  it('timeoutMs ends a hung run', async () => {
    expect(await runner().run({ prompt: 'hang', timeoutMs: 200, shutdownGraceMs: 50 })).toEqual({ ok: false, text: '', raw: null });
  });
  it('rejects with RunnerSpawnError when the binary is missing', async () => {
    await expect(createRunner({ runtime: 'codex', bin: '/missing/codex' }).run({ prompt: 'hi' })).rejects.toMatchObject({ name: 'RunnerSpawnError' });
  });
  it('replace mode writes the instructions to a file and removes it afterwards', async () => {
    const out = await runner().run({ prompt: 'argv', systemPrompt: 'W', systemPromptMode: 'replace' });
    expect(existsSync(modelFile(argvOf(out.text)))).toBe(false);
  });
});

describe('codex isolated runs', () => {
  const iso = { isolated: true, systemPrompt: 'W', systemPromptMode: 'replace' as const };
  const message = 'Isolated runs are not available on Codex CLI: it cannot run without tools or user-level instructions';
  it('are refused before anything is spawned', async () => {
    const spawned: unknown[] = [];
    const spy = ((...a: unknown[]) => { spawned.push(a); throw new Error('must not spawn'); }) as unknown as typeof spawn;
    const r = createRunner({ runtime: 'codex', bin, spawn: spy });
    await expect(r.run({ prompt: 'hi', ...iso })).rejects.toBeInstanceOf(RunnerIsolationError);
    await expect(r.run({ prompt: 'hi', ...iso })).rejects.toThrow(message);
    await expect(createRunner({ runtime: 'codex', bin, spawn: spy, isolated: true }).run({ prompt: 'hi', systemPrompt: 'W' })).rejects.toBeInstanceOf(RunnerIsolationError);
    expect(spawned).toEqual([]);
  });
});

describe('codex run signal', () => {
  it('returns what was read so far when the signal aborts', async () => {
    const c = new AbortController();
    let seen: (() => void) | undefined;
    const started = new Promise<void>(r => { seen = r; });
    const spy = ((...a: Parameters<typeof spawn>) => {
      const child = spawn(...a);
      child.stdout?.on('data', d => { if (String(d).includes('partial')) seen!(); });
      return child;
    }) as typeof spawn;
    const p = createRunner({ runtime: 'codex', bin, spawn: spy, shutdownGraceMs: 50 }).run({ prompt: 'hang-after-message', signal: c.signal });
    await started;
    c.abort();
    const r = await p;
    expect(r).toMatchObject({ ok: false, aborted: true, text: 'partial' });
    expect(r.sessionId).toMatch(/^thread-/);
    expect(Array.isArray(r.raw)).toBe(true);
  });
  it('does not spawn when the signal is already aborted', async () => {
    let spawned = 0;
    const spy = ((...a: Parameters<typeof spawn>) => { spawned++; return spawn(...a); }) as typeof spawn;
    const r = await createRunner({ runtime: 'codex', bin, spawn: spy }).run({ prompt: 'x', signal: AbortSignal.abort() });
    expect(r).toMatchObject({ ok: false, text: '', aborted: true });
    expect(spawned).toBe(0);
  });
  it('leaves a run without a signal unchanged', async () => {
    expect(await runner().run({ prompt: 'hi' })).not.toHaveProperty('aborted');
  });
  it('honors an abort that arrives while the instructions file is being set up', async () => {
    const dirs = () => readdirSync(tmpdir()).filter(n => n.startsWith('runner-codex-instructions-')).length;
    const before = dirs();
    let spawned = 0;
    const spy = ((...a: Parameters<typeof spawn>) => { spawned++; return spawn(...a); }) as typeof spawn;
    const c = new AbortController();
    const p = createRunner({ runtime: 'codex', bin, spawn: spy }).run({ prompt: 'x', systemPrompt: 'W', systemPromptMode: 'replace', signal: c.signal });
    c.abort();
    expect(await p).toMatchObject({ ok: false, aborted: true });
    expect(spawned).toBe(0);
    expect(dirs()).toBe(before);
  });
});
