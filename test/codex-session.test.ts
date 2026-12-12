import { describe, it, expect, afterEach } from 'vitest';
import { resolve } from 'node:path';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { createRunner, RunnerClosedError, RunnerIsolationError, RunnerStartTimeoutError } from '../src/index.js';
import { configuration } from '../src/command.js';
import { codexThreadParams } from '../src/codex/args.js';
import { CodexSession } from '../src/codex/session.js';
import type { AgentSession } from '../src/runtime.js';

const bin = resolve('test/fixtures/codex.mjs');
const sessions: AgentSession[] = [];
afterEach(async () => { await Promise.all(sessions.splice(0).map(s => s.close())); });
async function start(options = {}, env: NodeJS.ProcessEnv = {}) {
  const session = await createRunner({ runtime: 'codex', bin, env }).createSession(options);
  sessions.push(session);
  return session;
}
function next(session: AgentSession, name: 'result' | 'exit' | 'error' | 'assistant'): Promise<any> {
  return new Promise(resolve => session.once(name, resolve as any));
}
function results(session: AgentSession, count: number): Promise<any[]> {
  const seen: any[] = [];
  return new Promise(resolve => session.on('result', r => { seen.push(r); if (seen.length === count) resolve(seen); }));
}
function inputs(session: AgentSession): unknown[] {
  const seen: unknown[] = [];
  session.on('event', e => { if (e.type === 'input') seen.push(e.raw); });
  return seen;
}
const methods = (result: any): string[] => result.raw.received.map((m: any) => m.method);

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

describe('codex session start limit', () => {
  for (const silent of ['initialize', 'thread']) {
    it(`rejects and ends app-server when ${silent} never answers`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'runner-start-'));
      try {
        const pidfile = join(dir, 'pid');
        const env = { FAKE_CODEX_SILENT: silent, FAKE_CODEX_PIDFILE: pidfile };
        await expect(createRunner({ runtime: 'codex', bin, env }).createSession({ startTimeoutMs: 100 }))
          .rejects.toBeInstanceOf(RunnerStartTimeoutError);
        expect(alive(Number(readFileSync(pidfile, 'utf8')))).toBe(false);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }

  it('the error names the Codex CLI and the limit', async () => {
    const error = await createRunner({ runtime: 'codex', bin, env: { FAKE_CODEX_SILENT: 'initialize' } })
      .createSession({ startTimeoutMs: 50 }).catch(e => e);
    expect(error).toBeInstanceOf(RunnerStartTimeoutError);
    expect(error.name).toBe('RunnerStartTimeoutError');
    expect(error.message).toBe('Codex CLI did not start within 50 ms');
  });

  it('starts normally within the limit and leaves no timer behind', async () => {
    const s = await start({ startTimeoutMs: 5000 });
    expect(s.state).toBe('ready');
    const result = next(s, 'result');
    await s.send('hi');
    expect((await result).text).toBe('hi');
  });

  it('the runner default applies and a session can override it', async () => {
    const runner = createRunner({ runtime: 'codex', bin, env: { FAKE_CODEX_SILENT: 'initialize' }, startTimeoutMs: 50 });
    await expect(runner.createSession()).rejects.toBeInstanceOf(RunnerStartTimeoutError);
    expect(configuration({ startTimeoutMs: 7 }, {}).startTimeoutMs).toBe(7);
    expect(configuration({ startTimeoutMs: 7 }, { startTimeoutMs: 9 }).startTimeoutMs).toBe(9);
    expect(() => configuration({}, { startTimeoutMs: -1 })).toThrow(TypeError);
  });
});

describe('codex session', () => {
  it('starts a thread and runs a turn', async () => {
    const s = await start({ cwd: process.cwd() });
    expect(s.state).toBe('ready');
    expect(s.sessionId).toMatch(/^thread-/);
    const order: string[] = [];
    s.on('assistant', m => order.push(`assistant:${m.text}`));
    s.on('result', r => order.push(`result:${r.text}`));
    const result = next(s, 'result');
    await s.send('hi');
    const r = await result;
    expect(r).toMatchObject({ ok: true, text: 'hi', sessionId: s.sessionId });
    expect(typeof r.turnId).toBe('string');
    expect(order).toEqual(['assistant:hi', 'result:hi']);
    expect(s.state).toBe('ready');
    expect(s.lastActivityAt).toBeGreaterThanOrEqual(s.startedAt);
    expect(methods(r).slice(0, 3)).toEqual(['initialize', 'initialized', 'thread/start']);
    expect(r.raw.received[0].params.clientInfo).toEqual({ name: 'fortytwo-runner', version: expect.stringMatching(/^\d+\.\d+\.\d+/) });
  });

  it('resumes a thread', async () => {
    const s = await start({ resumeSessionId: 't7' });
    expect(s.sessionId).toBe('t7');
    const result = next(s, 'result');
    await s.send('hi');
    const r = await result;
    const resume = r.raw.received.find((m: any) => m.method === 'thread/resume');
    expect(resume.params).toEqual({ threadId: 't7', ...codexThreadParams({}) });
  });

  it('thread params carry approval never, sandbox and instructions', async () => {
    const cwd = process.cwd();
    const s = await start({ cwd, systemPrompt: 'S' });
    const result = next(s, 'result');
    await s.send('hi');
    const r = await result;
    expect(r.raw.received.find((m: any) => m.method === 'thread/start').params).toEqual(codexThreadParams({ cwd, systemPrompt: 'S' }));
  });

  it('caller args follow app-server in the argv; app-server in args is refused', async () => {
    const s = await start({ args: ['-c', 'model="x"'] });
    const result = next(s, 'result');
    await s.send('argv');
    expect(JSON.parse((await result).text)).toEqual(['app-server', '-c', 'model="x"']);
    await expect(createRunner({ runtime: 'codex', bin }).createSession({ args: ['app-server'] })).rejects.toThrow(TypeError);
  });

  it('send during a turn steers it', async () => {
    const s = await start();
    const seen = inputs(s);
    const all: any[] = [];
    s.on('result', r => all.push(r));
    const result = next(s, 'result');
    await s.send('slow');
    await s.send('now');
    expect((await result).text).toBe('now');
    expect(seen).toHaveLength(2);
    expect(all).toHaveLength(1);
    expect(s.state).toBe('ready');
  });

  it('a rejected steer is delivered as a new turn', async () => {
    const s = await start();
    const two = results(s, 2);
    await s.send('steerfail');
    await s.send('later');
    const [first, second] = await two;
    expect(first.text).toBe('steerfail');
    expect(second).toMatchObject({ ok: true, text: 'later' });
    expect(second.turnId).not.toBe(first.turnId);
    expect(s.state).toBe('ready');
  });

  it('a rejected turn/start reports an error and releases the result, then the session keeps working', async () => {
    const s = await start();
    const error = next(s, 'error'), result = next(s, 'result');
    await s.send('startfail');
    expect((await error).message).toMatch(/startfail/);
    expect(await result).toMatchObject({ ok: false, text: '', raw: null, sessionId: s.sessionId });
    expect(s.state).toBe('ready');
    const ok = next(s, 'result');
    await s.send('hi');
    expect((await ok).text).toBe('hi');
  });

  it('interrupt ends the running turn', async () => {
    const s = await start();
    const result = next(s, 'result');
    await s.send('slow');
    await s.interrupt();
    const r = await result;
    expect(r.ok).toBe(false);
    expect(r.raw.turn.status).toBe('interrupted');
    expect(s.state).toBe('ready');
  });

  it('interrupt with no running turn is a no-op', async () => {
    const s = await start();
    await s.interrupt();
    const result = next(s, 'result');
    await s.send('hi');
    expect(methods(await result)).not.toContain('turn/interrupt');
  });

  it('result text falls back to the last agentMessage seen for the turn', async () => {
    const s = await start();
    const result = next(s, 'result');
    await s.send('nophase');
    expect((await result).text).toBe('nophase');
  });

  it.each([
    ['mcpServer/elicitation/request', { action: 'cancel' }],
    ['item/commandExecution/requestApproval', { decision: 'decline' }],
  ])('answers server requests mid-turn: %s', async (method, reply) => {
    const s = await start();
    const raws: any[] = [];
    s.on('raw', r => raws.push(r));
    const result = next(s, 'result');
    await s.send(`ask:${method}`);
    expect(JSON.parse((await result).text)).toEqual(reply);
    expect(raws).toContainEqual({ answered: method, reply: { result: reply } });
  });

  it('answers unknown server requests with method not found', async () => {
    const s = await start();
    const result = next(s, 'result');
    await s.send('ask:something/new');
    expect(JSON.parse((await result).text)).toMatchObject({ code: -32601 });
  });

  it('idle turn is interrupted', async () => {
    const s = await start({ turnIdleMs: 200 });
    const result = next(s, 'result');
    await s.send('silent');
    const r = await result;
    expect(r.ok).toBe(false);
    expect(r.raw.turn.status).toBe('interrupted');
    expect(s.state).toBe('ready');
  }, 2000);

  it('an idle turn that ignores interrupt gets the app-server killed', async () => {
    const s = await start({ turnIdleMs: 100, shutdownGraceMs: 100 });
    const result = next(s, 'result'), exit = next(s, 'exit');
    await s.send('deaf');
    expect(await result).toMatchObject({ ok: false, text: '', raw: null, sessionId: s.sessionId });
    expect((await exit).signal).toBe('SIGTERM');
    expect(s.state).toBe('failed');
  }, 3000);

  it('send before the thread exists is delivered after start', async () => {
    const result = await createRunner({ runtime: 'codex', bin }).createSession().then(s => {
      sessions.push(s);
      const r = next(s, 'result');
      void s.send('hi');
      return r;
    });
    expect(result.text).toBe('hi');
  });

  it('a send issued while thread/start is pending is not lost', async () => {
    const config = configuration({}, { env: { FAKE_CODEX_SLOW_START: '300' } });
    const s = CodexSession.launch(bin, spawn, config);
    sessions.push(s);
    expect(s.state).toBe('starting');
    const result = next(s, 'result');
    const sent = s.send('hi');
    await s.ready;
    await sent;
    expect((await result).text).toBe('hi');
  });

  it('app-server crash mid-turn fails the session and releases a result waiter', async () => {
    const s = await start();
    const result = next(s, 'result'), exit = next(s, 'exit');
    await s.send('crash');
    expect(await result).toMatchObject({ ok: false, text: '', raw: null });
    expect((await exit).code).toBe(3);
    expect(s.state).toBe('failed');
    expect(s.exitCode).toBe(3);
    await expect(s.send('late')).rejects.toBeInstanceOf(RunnerClosedError);
    await s.interrupt();
  }, 5000);

  it('a crash stays failed when close() is called after the process exit event', async () => {
    let child: ChildProcess | undefined;
    const spy = ((...a: Parameters<typeof spawn>) => (child = spawn(...a))) as typeof spawn;
    const s = await createRunner({ runtime: 'codex', bin, spawn: spy }).createSession();
    sessions.push(s);
    const closed = new Promise<void>(resolve => child!.once('exit', () => { void s.close().then(resolve); }));
    await s.send('crash');
    await closed;
    expect(s.state).toBe('failed');
  }, 5000);

  it('exposes config on the session returned by createRunner', async () => {
    const s = await start({ cwd: process.cwd() });
    const cwd: string | undefined = s.config.cwd;
    expect(cwd).toBe(process.cwd());
  });

  it('close shuts the app-server down', async () => {
    const s = await start();
    await Promise.all([s.close(), s.close()]);
    expect(s.state).toBe('closed');
    await expect(s.send('late')).rejects.toBeInstanceOf(RunnerClosedError);
  });

  it('close during a turn releases a result waiter', async () => {
    const s = await start();
    const result = next(s, 'result');
    await s.send('slow');
    await s.close();
    expect((await result).ok).toBe(false);
    expect(s.state).toBe('closed');
  });

  it('isolated sessions are refused', async () => {
    await expect(start({ isolated: true, systemPrompt: 'W', systemPromptMode: 'replace' })).rejects.toThrow('Isolated runs are not available on Codex CLI');
  });

  it('rejects with RunnerSpawnError when the binary is missing', async () => {
    await expect(createRunner({ runtime: 'codex', bin: '/missing/codex' }).createSession()).rejects.toMatchObject({ name: 'RunnerSpawnError' });
  });
});
