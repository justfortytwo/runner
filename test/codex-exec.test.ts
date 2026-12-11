import { describe, it, expect } from 'vitest';
import { resolve } from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRunner, RunnerIsolationError } from '../src/index.js';
import { runCodex } from '../src/codex/exec.js';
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
  it('check the codex version', async () => {
    await expect(runner({ FAKE_CODEX_VERSION: '0.173.0' }).run({ prompt: 'hi', ...iso })).rejects.toBeInstanceOf(RunnerIsolationError);
    const out = await runner().run({ prompt: 'argv', ...iso });
    const argv = argvOf(out.text);
    expect(argv).toContain('--ignore-user-config');
    expect(existsSync(modelFile(argv))).toBe(false);
  });
  it('fail closed when the version is unreadable', async () => {
    await expect(createRunner({ runtime: 'codex', bin: '/missing/codex' }).run({ prompt: 'hi', ...iso })).rejects.toBeInstanceOf(RunnerIsolationError);
    await expect(runner({ FAKE_CODEX_VERSION: 'nonsense' }).run({ prompt: 'hi', ...iso })).rejects.toBeInstanceOf(RunnerIsolationError);
  });
  it('run in an empty directory', async () => {
    const out = await runner().run({ prompt: 'argv', cwd: process.cwd(), ...iso });
    const argv = argvOf(out.text);
    const dir = after(argv, '-C'), file = modelFile(argv);
    expect(dir).not.toBe(process.cwd());
    expect([tmpdir(), realpathSync(tmpdir())].some(t => dir.startsWith(t))).toBe(true);
    expect(file.startsWith(dir + '/')).toBe(false);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(file)).toBe(false);
  });
  it('a hung version lookup is bounded and fails closed', async () => {
    const config = { env: { ...process.env, FAKE_CODEX_VERSION: 'hang' }, ...iso };
    await expect(runCodex(bin, spawn, config, 'hi', undefined, 100)).rejects.toBeInstanceOf(RunnerIsolationError);
  });
  it('reads the version on every isolated run, never caching it', async () => {
    const r = runner();
    expect((await r.run({ prompt: 'hi', env: { FAKE_CODEX_VERSION: '0.172.0' }, ...iso })).ok).toBe(true);
    await expect(r.run({ prompt: 'hi', env: { FAKE_CODEX_VERSION: '0.173.0' }, ...iso })).rejects.toBeInstanceOf(RunnerIsolationError);
  });
  it('rejects resume on an isolated run', async () => {
    await expect(runner().run({ prompt: 'hi', resumeSessionId: 't1', ...iso })).rejects.toThrow('isolated runs cannot resume a session');
  });
  it('isolated append mode still replaces the instructions', async () => {
    const out = await runner().run({ prompt: 'argv', isolated: true, systemPrompt: 'W', systemPromptMode: 'append' });
    const argv = argvOf(out.text);
    expect(argv.some(a => a.startsWith('model_instructions_file='))).toBe(true);
    expect(argv.some(a => a.startsWith('developer_instructions='))).toBe(false);
  });
  it('does not cache a failed version lookup', async () => {
    const r = runner();
    await expect(r.run({ prompt: 'hi', env: { FAKE_CODEX_VERSION: 'nonsense' }, ...iso })).rejects.toBeInstanceOf(RunnerIsolationError);
    expect((await r.run({ prompt: 'hi', env: { FAKE_CODEX_VERSION: '0.172.0' }, ...iso })).ok).toBe(true);
  });
});
