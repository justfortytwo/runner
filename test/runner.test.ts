import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { createRunner } from '../src/runner.js';

// Fake child process: emits canned stdout then closes with `code`.
// `calls` (when provided) records the (bin, args) the runner spawned with.
function fakeSpawn(
  stdout: string,
  code: number | null = 0,
  calls?: Array<{ bin: string; args: string[] }>,
) {
  return (bin: string, args: string[]) => {
    calls?.push({ bin, args });
    const child: any = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.from(stdout));
      child.emit('close', code);
    });
    return child;
  };
}

describe('createRunner', () => {
  it('returns the assistant text from claude -p --output-format json', async () => {
    const json = JSON.stringify({ result: 'the rundown', is_error: false });
    const runner = createRunner({ spawn: fakeSpawn(json), bin: 'claude', timeoutMs: 1000 });
    const out = await runner.run({ prompt: 'do the briefing' });
    expect(out.text).toBe('the rundown');
    expect(out.ok).toBe(true);
  });

  it('marks ok=false on a non-zero exit', async () => {
    const runner = createRunner({ spawn: fakeSpawn('', 1), bin: 'claude', timeoutMs: 1000 });
    const out = await runner.run({ prompt: 'x' });
    expect(out.ok).toBe(false);
  });

  it('marks ok=false when exit is 0 but the JSON reports is_error', async () => {
    const json = JSON.stringify({ result: 'oops', is_error: true });
    const runner = createRunner({ spawn: fakeSpawn(json, 0), bin: 'claude', timeoutMs: 1000 });
    const out = await runner.run({ prompt: 'x' });
    expect(out.ok).toBe(false);
    expect(out.text).toBe('oops');
  });

  it('passes args in the exact order: -p --output-format json <prompt>', async () => {
    const calls: Array<{ bin: string; args: string[] }> = [];
    const json = JSON.stringify({ result: 'ok', is_error: false });
    const runner = createRunner({ spawn: fakeSpawn(json, 0, calls), bin: 'claude', timeoutMs: 1000 });
    await runner.run({ prompt: 'the prompt' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.bin).toBe('claude');
    expect(calls[0]?.args).toEqual(['-p', '--output-format', 'json', 'the prompt']);
  });
});

it('passes copied provider environment and extra arguments without a shell', async () => {
  let captured: any;
  const env = Object.freeze({ ANTHROPIC_BASE_URL: 'https://compatible.example', TEST_MARKER: 'default' });
  const spawn: any = (bin: string, args: string[], options: any) => {
    captured = { bin, args, options };
    return fakeSpawn('{"result":"ok"}')(bin, args);
  };
  const runner = createRunner({ spawn, env, args: ['--model', 'custom'] });
  await runner.run({ prompt: 'literal $(command); text', cwd: '/tmp', env: { TEST_MARKER: 'call' }, args: ['--max-turns', '2'], resumeSessionId: 'session-id' });
  expect(captured.options.shell).toBe(false);
  expect(captured.options.cwd).toBe('/tmp');
  expect(captured.options.env.ANTHROPIC_BASE_URL).toBe(env.ANTHROPIC_BASE_URL);
  expect(captured.options.env.TEST_MARKER).toBe('call');
  expect(env.TEST_MARKER).toBe('default');
  expect(captured.args).toEqual(['-p', '--output-format', 'json', '--model', 'custom', '--max-turns', '2', '--resume', 'session-id', 'literal $(command); text']);
});

it('rejects invalid durations and protocol overrides before spawning', async () => {
  expect(() => createRunner({ timeoutMs: NaN })).toThrow(TypeError);
  const runner = createRunner();
  await expect(runner.run({ prompt: 'hello', args: ['--output-format=text'] })).rejects.toThrow(/format/);
  await expect(runner.run({ prompt: 'hello', timeoutMs: -1 })).rejects.toThrow(TypeError);
});

// A child that stays alive until it is killed, then closes like a signalled process.
function hangingSpawn(spawned: string[]) {
  return (bin: string) => {
    spawned.push(bin);
    const child: any = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => { queueMicrotask(() => child.emit('close', null)); return true; };
    return child;
  };
}

describe('run signal', () => {
  it('stops the child and reports aborted', async () => {
    const spawned: string[] = [];
    const runner = createRunner({ spawn: hangingSpawn(spawned) as any, bin: 'claude' });
    const c = new AbortController();
    const p = runner.run({ prompt: 'x', signal: c.signal });
    expect(spawned).toHaveLength(1);
    c.abort();
    expect(await p).toEqual({ ok: false, text: '', raw: null, aborted: true });
  });
  it('does not spawn when the signal is already aborted', async () => {
    const spawned: string[] = [];
    const runner = createRunner({ spawn: hangingSpawn(spawned) as any, bin: 'claude' });
    expect(await runner.run({ prompt: 'x', signal: AbortSignal.abort() })).toEqual({ ok: false, text: '', raw: null, aborted: true });
    expect(spawned).toHaveLength(0);
  });
  it('leaves a run without a signal unchanged', async () => {
    const runner = createRunner({ spawn: fakeSpawn('{"result":"ok"}'), bin: 'claude' });
    expect(await runner.run({ prompt: 'x' })).not.toHaveProperty('aborted');
  });
  it('ignores an abort after the run settled', async () => {
    const runner = createRunner({ spawn: fakeSpawn('{"result":"ok"}'), bin: 'claude' });
    const c = new AbortController();
    const out = await runner.run({ prompt: 'x', signal: c.signal });
    c.abort();
    expect(out).toMatchObject({ ok: true, text: 'ok' });
    expect(out).not.toHaveProperty('aborted');
  });
});

describe('run signal with timeout', () => {
  // Closes 40ms after the first kill; counts kill calls.
  const slowClose = (kills: string[]) => () => {
    const child: any = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = (sig: string) => { kills.push(sig); if (kills.length === 1) setTimeout(() => child.emit('close', null), 40); return true; };
    return child;
  };
  it('abort first: shuts down once and reports aborted', async () => {
    const kills: string[] = [];
    const c = new AbortController();
    const p = createRunner({ spawn: slowClose(kills) as any, bin: 'claude', timeoutMs: 20, shutdownGraceMs: 500 }).run({ prompt: 'x', signal: c.signal });
    c.abort();
    expect(await p).toEqual({ ok: false, text: '', raw: null, aborted: true });
    expect(kills).toEqual(['SIGTERM']);
  });
  it('timeout first: shuts down once and does not report aborted', async () => {
    const kills: string[] = [];
    const c = new AbortController();
    const p = createRunner({ spawn: slowClose(kills) as any, bin: 'claude', timeoutMs: 10, shutdownGraceMs: 500 }).run({ prompt: 'x', signal: c.signal });
    setTimeout(() => c.abort(), 25);
    expect(await p).toEqual({ ok: false, text: '', raw: null });
    expect(kills).toEqual(['SIGTERM']);
  });
});
