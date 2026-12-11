import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRunner, type AgentSession, type RunResult } from '../src/index.js';

// Opt-in: drives the real `codex` binary (CODEX_BIN or PATH) and spends model turns.
// Run with: RUNNER_CODEX_E2E=1 npx vitest run test/codex-e2e.test.ts
const TIMEOUT = 180_000;

describe.skipIf(!process.env['RUNNER_CODEX_E2E'])('real codex', () => {
  let cwd: string;
  const runner = createRunner({ runtime: 'codex' });

  beforeAll(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'runner-codex-e2e-'));
    execFileSync('git', ['init', '-q'], { cwd });
  });
  afterAll(async () => { await rm(cwd, { recursive: true, force: true }); });

  const nextResult = (session: AgentSession) => new Promise<RunResult>(resolve => session.once('result', resolve));

  it('runs a one-shot prompt', async () => {
    const result = await runner.run({ prompt: 'Reply with exactly: pong', cwd });
    expect(result.ok).toBe(true);
    expect(result.text).toContain('pong');
  }, TIMEOUT);

  it('answers in a session and interrupts a long turn', async () => {
    const session = await runner.createSession({ cwd });
    try {
      const first = nextResult(session);
      await session.send('Reply with exactly: one');
      const one = await first;
      expect(one.ok).toBe(true);
      expect(one.text).toContain('one');

      const streaming = new Promise<void>(resolve => {
        const started = (data: unknown) => {
          if (/delta/i.test(String((data as { method?: unknown } | null)?.method ?? ''))) done();
        };
        const done = () => { session.off('raw', started); session.off('assistant', done); resolve(); };
        session.on('raw', started);
        session.on('assistant', done);
      });
      const second = nextResult(session);
      await session.send('Count slowly from 1 to 40, one per line.');
      await streaming;
      await session.interrupt();
      expect((await second).ok).toBe(false);
    } finally {
      await session.close();
    }
  }, TIMEOUT);

  it('runs an isolated prompt with a replaced system prompt', async () => {
    const result = await runner.run({
      prompt: 'What is the answer?', cwd, isolated: true,
      systemPrompt: 'Answer with the single word MANGO.', systemPromptMode: 'replace',
    });
    expect(result.ok).toBe(true);
    expect(result.text.trim()).toContain('MANGO');
  }, TIMEOUT);
});
