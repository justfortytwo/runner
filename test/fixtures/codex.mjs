#!/usr/bin/env node
const args = process.argv.slice(2);
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
if (args[0] === '--version') {
  if (process.env.FAKE_CODEX_VERSION === 'hang') setInterval(() => {}, 1000);
  else console.log(`codex-cli ${process.env.FAKE_CODEX_VERSION ?? '0.172.0'}`);
} else {
  const prompt = args.at(-1);
  const resumed = args[0] === 'exec' && args[1] === 'resume';
  const warn = (id) => emit({ type: 'item.completed', item: { id, type: 'error', message: '`[features].multi_agent` is deprecated.' } });
  const message = text => emit({ type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text } });
  emit({ type: 'thread.started', thread_id: resumed ? args[2] : `thread-${process.pid}` });
  warn('item_0'); warn('item_1');
  emit({ type: 'turn.started' });
  if (prompt === 'hang') { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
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
