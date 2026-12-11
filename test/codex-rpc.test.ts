import { describe, it, expect } from 'vitest';
import { PassThrough } from 'node:stream';
import { CodexRpc, answerServerRequest } from '../src/codex/rpc.js';
import { RunnerClosedError, RunnerProtocolError } from '../src/errors.js';

const tick = () => new Promise(r => setTimeout(r, 10));
function setup() {
  const input = new PassThrough();
  const output = new PassThrough();
  const written: string[] = [];
  output.on('data', d => written.push(...String(d).split('\n').filter(Boolean)));
  const rpc = new CodexRpc(input, output);
  const send = (o: unknown) => input.write(`${typeof o === 'string' ? o : JSON.stringify(o)}\n`);
  return { input, output, written, rpc, send };
}

describe('answerServerRequest', () => {
  const table: [string, unknown][] = [
    ['item/commandExecution/requestApproval', { result: { decision: 'decline' } }],
    ['item/fileChange/requestApproval', { result: { decision: 'decline' } }],
    ['execCommandApproval', { result: { decision: 'denied' } }],
    ['applyPatchApproval', { result: { decision: 'denied' } }],
    ['item/permissions/requestApproval', { result: { permissions: {} } }],
    ['item/tool/requestUserInput', { result: { answers: {} } }],
    ['mcpServer/elicitation/request', { result: { action: 'cancel' } }],
    ['item/tool/call', { result: { success: false, contentItems: [] } }],
    ['account/chatgptAuthTokens/refresh', { error: { code: -32601, message: 'Method not found: account/chatgptAuthTokens/refresh' } }],
    ['attestation/generate', { error: { code: -32601, message: 'Method not found: attestation/generate' } }],
    ['something/new', { error: { code: -32601, message: 'Method not found: something/new' } }],
  ];
  it.each(table)('answers every known server request: %s', (method, reply) => {
    expect(answerServerRequest(method)).toEqual(reply);
  });
});

describe('CodexRpc', () => {
  it('replies to a server request on the wire with the same id', async () => {
    const { rpc, send, written } = setup();
    const answered: unknown[] = [];
    rpc.on('answered', (m, r) => answered.push([m, r]));
    send({ id: 7, method: 'mcpServer/elicitation/request', params: {} });
    await tick();
    expect(written.map(l => JSON.parse(l))).toEqual([{ id: 7, result: { action: 'cancel' } }]);
    expect(answered).toEqual([['mcpServer/elicitation/request', { result: { action: 'cancel' } }]]);
  });

  it('echoes string ids unchanged', async () => {
    const { send, written, rpc } = setup();
    send({ id: 'abc', method: 'something/new' });
    await tick();
    expect(JSON.parse(written[0]!)).toEqual({ id: 'abc', error: { code: -32601, message: 'Method not found: something/new' } });
    rpc.close(new Error('done'));
  });

  it('request resolves with the matching response', async () => {
    const { rpc, send, written } = setup();
    const p = rpc.request('thread/start', {});
    await tick();
    expect(JSON.parse(written[0]!)).toEqual({ id: 1, method: 'thread/start', params: {} });
    send({ id: 1, result: { thread: { id: 't' } } });
    await expect(p).resolves.toEqual({ thread: { id: 't' } });
  });

  it('request rejects on an error response, keeping the code', async () => {
    const { rpc, send } = setup();
    const p = rpc.request('x', {});
    send({ id: 1, error: { code: -32000, message: 'boom' } });
    await expect(p).rejects.toMatchObject({ message: 'boom', code: -32000 });
  });

  it('error response without a message falls back', async () => {
    const { rpc, send } = setup();
    const p = rpc.request('x', {});
    send({ id: 1, error: {} });
    await expect(p).rejects.toThrow('JSON-RPC error');
  });

  it('emits notifications and does not answer them', async () => {
    const { rpc, send, written } = setup();
    const seen: unknown[] = [];
    rpc.on('notification', m => seen.push(m));
    send({ method: 'turn/completed', params: { a: 1 } });
    await tick();
    expect(seen).toEqual([{ method: 'turn/completed', params: { a: 1 } }]);
    expect(written).toEqual([]);
  });

  it('emits every parsed message as raw; unmatched responses are only raw', async () => {
    const { rpc, send, written } = setup();
    const raws: unknown[] = [];
    const notes: unknown[] = [];
    rpc.on('raw', m => raws.push(m));
    rpc.on('notification', m => notes.push(m));
    send({ id: 99, result: {} });
    send({ method: 'n' });
    await tick();
    expect(raws).toEqual([{ id: 99, result: {} }, { method: 'n' }]);
    expect(notes).toEqual([{ method: 'n' }]);
    expect(written).toEqual([]);
  });

  it('reports malformed lines and keeps going', async () => {
    const { rpc, send } = setup();
    const raws: unknown[] = [];
    const errs: unknown[] = [];
    rpc.on('raw', m => raws.push(m));
    rpc.on('protocolError', e => errs.push(e));
    send('not json');
    send('[1]');
    send('null');
    send('');
    const p = rpc.request('x', {});
    send({ id: 1, result: 5 });
    await expect(p).resolves.toBe(5);
    expect(raws.slice(0, 3)).toEqual(['not json', '[1]', 'null']);
    expect(errs).toHaveLength(3);
    expect(errs[0]).toBeInstanceOf(RunnerProtocolError);
    expect((errs[0] as Error).message).toBe('Malformed Codex CLI JSONL output');
  });

  it('close rejects pending requests and later requests', async () => {
    const { rpc, written } = setup();
    const reason = new Error('closing');
    const p = rpc.request('x', {});
    rpc.close(reason);
    await expect(p).rejects.toBe(reason);
    await expect(rpc.request('y', {})).rejects.toBe(reason);
    rpc.notify('z');
    await tick();
    expect(written.map(l => JSON.parse(l).method)).toEqual(['x']);
  });

  it('notify writes a request without id', async () => {
    const { rpc, written } = setup();
    rpc.notify('initialized');
    await tick();
    expect(JSON.parse(written[0]!)).toEqual({ method: 'initialized' });
  });

  it('input end rejects pending requests with RunnerClosedError', async () => {
    const { rpc, input } = setup();
    const p = rpc.request('x', {});
    input.end();
    await expect(p).rejects.toBeInstanceOf(RunnerClosedError);
    await expect(rpc.request('y', {})).rejects.toBeInstanceOf(RunnerClosedError);
  });

  it('a destroyed output rejects the request without an unhandled error', async () => {
    const { rpc, output } = setup();
    output.destroy();
    await expect(rpc.request('x', {})).rejects.toBeInstanceOf(Error);
    rpc.notify('n');
    await tick();
  });

  it('input error closes the client and rejects pending requests', async () => {
    const { rpc, input } = setup();
    const p = rpc.request('x', {});
    input.destroy(new Error('boom'));
    await expect(p).rejects.toBeInstanceOf(RunnerClosedError);
  });

  it('a throwing listener neither stops parsing nor skips the reply, and is rethrown asynchronously', async () => {
    const saved = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    const caught: unknown[] = [];
    process.on('uncaughtException', e => caught.push(e));
    try {
      const { rpc, input, written } = setup();
      const boom = new Error('listener bug');
      rpc.on('raw', () => { throw boom; });
      const p = rpc.request('x', {});
      input.write(`${JSON.stringify({ id: 5, method: 'something/new' })}\n${JSON.stringify({ method: 'n' })}\n${JSON.stringify({ id: 1, result: 'ok' })}\n`);
      await expect(p).resolves.toBe('ok');
      await tick();
      expect(written.map(l => JSON.parse(l)).some(m => m.id === 5 && m.error)).toBe(true);
      expect(caught.length).toBeGreaterThan(0);
      expect(caught.every(e => e === boom)).toBe(true);
    } finally {
      process.removeAllListeners('uncaughtException');
      for (const l of saved) process.on('uncaughtException', l);
    }
  });

  it('answered is not emitted when the reply write failed', async () => {
    const { rpc, send, output } = setup();
    const answered: unknown[] = [];
    rpc.on('answered', (m) => answered.push(m));
    output.destroy();
    send({ id: 1, method: 'something/new' });
    await tick();
    expect(answered).toEqual([]);
  });

  it('an error: null response with a result is a success', async () => {
    const { rpc, send } = setup();
    const p = rpc.request('x', {});
    send({ id: 1, error: null, result: 3 });
    await expect(p).resolves.toBe(3);
  });
});
