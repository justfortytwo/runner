import { describe, it, expect } from 'vitest';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRunner, RunnerIsolationError } from '../src/index.js';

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
  it('createSession is not available yet', async () => {
    await expect(runner().createSession()).rejects.toThrow('codex sessions are not available yet');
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
    const dir = after(argvOf(out.text), '-C');
    expect(dir).not.toBe(process.cwd());
    expect(dir.startsWith(tmpdir()) || dir.includes('/tmp') || dir.includes('/var/')).toBe(true);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(modelFile(argvOf(out.text)))).toBe(false);
  });
  it('leave no temp entries behind', async () => {
    const before = readdirSync(tmpdir()).length;
    await runner().run({ prompt: 'hi', ...iso });
    await runner().run({ prompt: 'hang', timeoutMs: 200, shutdownGraceMs: 50, ...iso });
    expect(readdirSync(tmpdir()).length).toBe(before);
  });
});
