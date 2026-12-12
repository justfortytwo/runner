#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
if (args[0] === 'app-server') {
  appServer();
} else {
  const prompt = args.at(-1);
  if (prompt === 'nologin') { process.stderr.write('Not logged in\n'); process.exit(1); }
  if (prompt === 'noisy') { process.stderr.write('x'.repeat(10000) + 'END\n'); process.exit(1); }
  if (prompt === 'chatty') process.stderr.write('some warning\n');
  const resumed = args[0] === 'exec' && args[1] === 'resume';
  const warn = (id) => emit({ type: 'item.completed', item: { id, type: 'error', message: '`[features].multi_agent` is deprecated.' } });
  const message = text => emit({ type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text } });
  emit({ type: 'thread.started', thread_id: resumed ? args[2] : `thread-${process.pid}` });
  warn('item_0'); warn('item_1');
  emit({ type: 'turn.started' });
  if (prompt === 'hang') { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
  else if (prompt === 'hang-after-message') { message('partial'); setInterval(() => {}, 1000); }
  else if (prompt === 'fail') {
    emit({ type: 'error', message: 'boom' });
    emit({ type: 'turn.failed', error: { message: 'boom' } });
    process.exit(1);
  } else if (prompt === 'stdin') {
    let state = 'open';
    process.stdin.on('data', () => {});
    process.stdin.on('end', () => { state = 'closed'; });
    setTimeout(() => { message(state); emit({ type: 'turn.completed', usage: {} }); process.exit(0); }, 200);
  } else if (prompt === 'junk') {
    for (const line of ['null', '42', '"x"', '[1]', 'not json']) console.log(line);
    message('ok');
    emit({ type: 'turn.completed', usage: {} });
  } else {
    message(prompt === 'argv' ? JSON.stringify(args) : prompt);
    emit({ type: 'turn.completed', usage: {} });
  }
}

function appServer() {
  const threadId = `thread-${process.pid}`;
  const silent = process.env.FAKE_CODEX_SILENT; // 'initialize' or 'thread': never answer that request
  if (process.env.FAKE_CODEX_PIDFILE) writeFileSync(process.env.FAKE_CODEX_PIDFILE, String(process.pid));
  const received = [];
  const asks = new Map();
  let turns = 0, asked = 0, steerFail = false, turn = null;
  const reply = (id, result) => emit({ id, result });
  const fail = (id, message) => emit({ id, error: { code: -32000, message } });
  const complete = (status, text, phase = 'final_answer') => {
    const current = turn; turn = null;
    clearInterval(current.timer);
    const items = text === undefined || phase === null ? [] : [{ type: 'agentMessage', id: 'msg', text, phase }];
    if (text !== undefined) emit({ method: 'item/completed', params: { threadId: current.thread, turnId: current.id, item: { type: 'agentMessage', id: 'msg', text } } });
    emit({ method: 'turn/completed', params: { threadId: current.thread, turn: { id: current.id, items, status }, received } });
  };
  const run = (text) => {
    if (text === 'slow' || text === 'steerfail') {
      turn.timer = setInterval(() => emit({ method: 'item/agentMessage/delta', params: { threadId: turn.thread, turnId: turn.id, itemId: 'msg', delta: '.' } }), 50);
      if (text === 'steerfail') steerFail = true;
    } else if (text === 'silent') { /* waits for steer or interrupt */ }
    else if (text === 'deaf') turn.deaf = true;
    else if (text === 'crash') process.stdout.write('', () => process.exit(3));
    else if (text.startsWith('ask:')) {
      const id = `srv-${++asked}`;
      asks.set(id, msg => complete('completed', JSON.stringify(msg.result ?? msg.error)));
      emit({ id, method: text.slice(4), params: { threadId: turn.thread, turnId: turn.id } });
    } else if (text === 'nophase') complete('completed', 'nophase', null);
    else complete('completed', text === 'argv' ? JSON.stringify(args) : text);
  };
  const handle = (msg) => {
    const { id, method, params } = msg;
    if (method === undefined) { asks.get(id)?.(msg); asks.delete(id); return; }
    if (method === 'initialize' && silent === 'initialize') return;
    if ((method === 'thread/start' || method === 'thread/resume') && silent === 'thread') return;
    if (method === 'initialize') reply(id, { userAgent: 'fake' });
    else if (method === 'thread/start') setTimeout(() => reply(id, { thread: { id: threadId } }), Number(process.env.FAKE_CODEX_SLOW_START ?? 0));
    else if (method === 'thread/resume') reply(id, { thread: { id: params.threadId } });
    else if (method === 'turn/start') {
      const text = params.input[0].text;
      if (text === 'startfail') { fail(id, 'turn/start refused: startfail'); return; }
      turn = { id: `turn-${++turns}`, thread: params.threadId, timer: undefined, deaf: false };
      reply(id, { turn: { id: turn.id } });
      run(text);
    } else if (method === 'turn/steer') {
      if (steerFail || !turn || turn.id !== params.expectedTurnId) {
        if (steerFail && turn) complete('completed', 'steerfail');
        steerFail = false;
        fail(id, 'no active turn to steer');
        return;
      }
      reply(id, { turnId: turn.id });
      complete('completed', params.input[0].text);
    } else if (method === 'turn/interrupt') {
      reply(id, {});
      if (turn && !turn.deaf) complete('interrupted');
    }
  };
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      received.push(msg);
      handle(msg);
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
