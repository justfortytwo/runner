# @justfortytwo/runner

A small lifecycle and transport layer around Claude Code and, as a second
runtime, OpenAI Codex CLI. Supports one-shot jobs and persistent sessions. The
agent CLI owns agent execution, tools, permissions, subagents, MCP, plugins, and
memory. Callers own channels, scheduling, profiles, and persistence.

## One-shot jobs

```ts
import { createRunner } from '@justfortytwo/runner';

const runner = createRunner(); // CLAUDE_BIN or "claude" from PATH
const result = await runner.run({
  prompt: 'Summarize this repository',
  cwd: '/path/to/project',
  args: ['--model', 'my-model'],
  env: { ANTHROPIC_BASE_URL: 'https://provider.example' },
});
```

`run()` returns `RunResult`: `{ ok: boolean, text: string, raw: unknown }`, plus
`sessionId`, `turnId` and `nativeHeld` when known (see [Runtimes](#runtimes)).
`ok` requires exit code zero and no `is_error` in Claude's JSON. Invalid JSON
returns `ok: false`, the output as `text`, and `raw: null`. Spawn failures reject
with `RunnerSpawnError`; invalid input/options reject with `TypeError`.

`createRunner()` returns an object with `run()` and `createSession()` methods.
One-shot output is collected until exit.

## Persistent sessions

```ts
import { createInterface } from 'node:readline';
import { createRunner } from '@justfortytwo/runner';

const runner = createRunner();
const session = await runner.createSession({
  cwd: '/path/to/project',
  env: { ANTHROPIC_BASE_URL: 'https://provider.example' },
  args: ['--model', 'my-model'],
  // resumeSessionId: previouslySavedId,
});

session.on('assistant', message => console.log(message.text));
session.on('result', result => console.log(result.text));
session.on('error', error => console.error(error));
session.on('event', event => {
  // raw, assistant, result, stderr, exit, or error
});

// The caller supplies user turns and controls the session lifetime.
const input = createInterface({ input: process.stdin });
try {
  for await (const text of input) {
    if (text.trim()) await session.send(text);
  }
} finally {
  input.close();
  await session.close();
}
```

Creation resolves on OS process spawn; `ready` means writable, not authenticated
or fully initialized by Claude. `send(text)` writes one user JSONL message and
resolves after its stdin write completes, **not** after a response. Listen for
`result` to observe completion of a turn. Concurrent sends serialize writes in
invocation order; Claude controls processing of queued turns. Empty/whitespace,
non-string and NUL-containing inputs reject. New and queued writes reject once
closing begins. Broken stdin is reported with `RunnerClosedError`.

Output is decoded incrementally as UTF-8 JSONL, including fragmented lines and
an unterminated final line. Unknown valid events remain accessible. Malformed
lines produce a raw string and `RunnerProtocolError` (with `.line` and `.cause`),
and parsing continues. Stderr is diagnostic, not automatically fatal.

Events:

| Listener | Payload |
| --- | --- |
| `event` | `RunnerEvent` discriminated union of all events |
| `raw` | Parsed Claude event, or original malformed line |
| `assistant` | `{ type: 'assistant', text, raw }` for text in assistant messages |
| `result` | `RunResult` for each Claude result event |

The `event` union also carries `{ type: 'input', raw }` when Claude consumes a
submitted input (the runner passes `--replay-user-messages`). Inputs sent while a
turn runs steer that turn, so several inputs can share one `result`.
| `stderr` | Text chunk |
| `exit` | `{ type: 'exit', code, signal }`, after output cleanup |
| `error` | `Error` |

Partial token events, tool blocks, and other protocol details are available via
`raw`; assistant normalization does not duplicate token deltas. Session result
`ok` reflects Claude's turn result; a later process failure is reported separately
via `exit` and state. Errors always appear on `event`; an absent `error` listener
does not trigger EventEmitter's fatal unhandled-error behavior. Events are live
and are not replayed or retained.

Session properties: `state` (`starting`, `ready`, `running`, `closed`, `failed`),
`sessionId`, `startedAt` and `lastActivityAt` (epoch milliseconds), `exitCode`,
`exitSignal`, and a copied/frozen runtime `config`. Session IDs are captured from
Claude output; the runner neither stores them nor implements conversation memory.
Configuration includes environment values: callers should not log it.

`close()` is idempotent. It rejects outstanding writes, ends stdin, waits
`shutdownGraceMs`, sends SIGTERM, then sends SIGKILL after another grace period.
It resolves after the parent process is reaped and output is closed. Results may
continue arriving during graceful shutdown. After parent exit, pipe draining is
bounded by the same grace period so inherited pipes cannot hang cleanup; output
arriving beyond that period is discarded. Only the parent Claude process is
owned/signaled: descendants remain Claude's responsibility. No detached process,
daemon, global session registry, or process-tree orchestration is created.
The caller must keep its own process alive and close sessions during shutdown.

## Runtimes

`createRunner({ runtime: 'codex' })` drives OpenAI Codex CLI instead of Claude
Code; the default is `'claude'`. The binary is `opts.bin`, else `CODEX_BIN`, else
`codex` on PATH (Claude: `opts.bin`, `CLAUDE_BIN`, `claude`). The same
`run()` / `createSession()` API and `RunResult` shape serve both runtimes.

`createRunner` does not read the environment to pick a runtime. A caller that
wants an operator switch passes `runtimeFromEnv()`, which maps `FORTYTWO_RUNTIME`
(`claude` or `codex`; unset or empty means `claude`; anything else throws a
`TypeError`):

```ts
import { createRunner, runtimeFromEnv } from '@justfortytwo/runner';
const runner = createRunner({ runtime: runtimeFromEnv() });
```

Options added in 1.1.0 (runtime options, accepted by `createRunner`, `run` and
`createSession`):

| Option | Meaning |
| --- | --- |
| `systemPrompt` | Instructions for the agent. |
| `systemPromptMode` | `'append'` (default) adds to the runtime's own prompt; `'replace'` replaces it. |
| `isolated` | Lock the run down to a plain answer. Needs `systemPrompt`. Claude only: on Codex it rejects with `RunnerIsolationError`. |
| `turnIdleMs` | Codex sessions: idle limit for one turn, default 600000 (10 minutes). |

Options added in 1.2.0:

| Option | Meaning |
| --- | --- |
| `startTimeoutMs` | Codex sessions: limit for the start handshake (`initialize` plus `thread/start` or `thread/resume`), default 30000. On expiry `createSession()` rejects with `RunnerStartTimeoutError` and the app-server is shut down. The Claude runtime ignores it. A runtime option, so it can be a runner default or per session. |
| `signal` | `run()` only: an `AbortSignal` that stops the run. Per run, never a runner default. |

`RunResult.aborted` is `true` when `signal` stopped the run. On Codex the aborted
result carries what was read so far: `ok: false`, the last agent message as
`text`, and `sessionId` when known.

The opt-in real-Codex test (`RUNNER_CODEX_E2E=1`) leaves a trusted-project entry
for its temp folder in `~/.codex/config.toml`.

`RunResult` gained optional fields: `sessionId` (resume handle), `turnId`
(Codex sessions only; one-shot Codex runs have none) and `nativeHeld` (Claude
`tool_deferred`: `{ id, name, input }` of the tool call Claude held).

### Codex

- **One-shot** runs use `codex exec --json`. Resuming uses
  `codex exec resume <id>`; its sandbox is set through `-c sandbox_mode` and the
  folder comes from the process cwd. A run is `ok` only on `turn.completed` with
  exit code 0. Config-warning `error` items do not fail a run.
- **Sessions** use `codex app-server` (JSON-RPC over stdio). `send()` during a
  running turn steers it; a steer Codex rejects is delivered as a new turn.
  The runner answers every request the server initiates itself, so a turn never
  waits on a person: approvals are declined, user input and elicitations come back
  empty or cancelled, unknown methods get "method not found" (table in
  [docs/runtime.md](docs/runtime.md)). If a turn sees no output for `turnIdleMs`,
  the runner interrupts the turn, and kills the app-server only if the turn has
  still not ended `shutdownGraceMs` after the interrupt.
- **Defaults**: approval policy `never`, sandbox `workspace-write` with network
  access on, hosted web search disabled. Caller `args` come after these defaults,
  so an operator `-c key=value` overrides them. `--json`, `exec` and
  `app-server` belong to the runner and are refused in `args`. The prompt is
  passed after `--`.
- **MCP note**: under approval `never`, Codex fails MCP tool calls unless the
  server's entry in the Codex config sets `default_tools_approval_mode = "approve"`.
  That config belongs to whoever writes it, not to runner.

### `interrupt()`

| Runtime | Effect |
| --- | --- |
| Codex | Interrupts the running turn; the session stays open. The turn's `result` has `ok: false`. |
| Claude | Closes the session. Resume the conversation with `resumeSessionId`. |

### Isolation

`isolated: true` (with `systemPrompt`) removes everything but the model's answer.

- **Claude**: `--safe-mode --tools "" --strict-mcp-config --mcp-config '{"mcpServers":{}}' --disable-slash-commands --no-session-persistence --setting-sources ""`.
  Caller `args` are kept, so do not pass `claudeArgsFromEnv()` or other
  operator arguments to isolated Claude runs.
- **Codex**: not available. `isolated: true` on the Codex runtime always
  rejects with `RunnerIsolationError` (from `run()` and `createSession()`),
  before anything is spawned. Codex CLI (checked on 0.172.0) has no way to run
  with no tools and without the user-level instructions and skills, so the
  runner refuses instead of running with weaker isolation. Treat it as "feature
  unavailable on this runtime".

## Options

`createRunner(defaults)` accepts:

- `runtime`: `'claude'` (default) or `'codex'`.
- `bin`: executable path; defaults to `CLAUDE_BIN` or `claude` (`CODEX_BIN` or `codex` for Codex).
- `spawn`: injectable `child_process.spawn` implementation for tests.
- `cwd`, `env`, `args`, `resumeSessionId`, `shutdownGraceMs`, `systemPrompt`,
  `systemPromptMode`, `isolated`, `turnIdleMs`, `startTimeoutMs`: runtime defaults.
- `timeoutMs`: optional one-shot **wall-clock** limit.

`claudeArgsFromEnv(env?)` reads operator-supplied Claude arguments from
`FORTYTWO_CLAUDE_ARGS`, a JSON array of strings such as `["--chrome"]`, and
returns them validated (it throws a `TypeError` naming the variable otherwise).
`createRunner` never reads that variable itself: pass the result as `args` where
operator arguments should apply, and leave it out for locked-down runs.

```ts
import { claudeArgsFromEnv, createRunner } from '@justfortytwo/runner';
const runner = createRunner({ args: claudeArgsFromEnv() });
```

`run({ prompt, ...options })` and `createSession(options)` accept the runtime
options. `run` also accepts a per-job `timeoutMs`. Per-call arguments append to
default arguments; environment overlays are copied onto the parent environment
(defaults first, per-call values last). Caller objects are never mutated.
`shutdownGraceMs` defaults to 1000 ms. Durations must be finite, nonnegative,
and within Node's timer range. `timeoutMs: 0` means an immediate timeout.

One-shot jobs have no timeout unless `timeoutMs` is explicitly set. Application
environment variables such as `FORTYTWO_TURN_TIMEOUT` are not interpreted; callers
resolve their configuration before creating the runner. A timeout returns
`{ ok: false, text: '', raw: null }` after termination and cleanup. This is not an inactivity timeout. Persistent
sessions ignore one-shot timeout settings and have no automatic time limit.

Command arguments are centralized and passed with `shell: false`. Streaming uses
`-p --input-format stream-json --output-format stream-json --verbose`; resumption
adds `--resume <id>`. The runner owns format flags and rejects conflicting format
arguments. No permission bypass flags are added. All other Claude configuration,
including compatible providers, is passed through without provider branches.
See the [Claude Code CLI reference](https://code.claude.com/docs/en/cli-reference).

## Runtime design

See [Runtime lifecycle and transport](docs/runtime.md) for component boundaries,
state semantics, shutdown behavior, and session resumption.

## Development

```sh
npm ci
npm test
npm run build
```

Tests use local fake executables and controlled streams; no Claude or Codex
installation, API credentials, or network access is required for the test suite.

An opt-in smoke test drives the real `codex` binary (a few model turns on your
Codex account). It is skipped unless the variable is set:

```sh
RUNNER_CODEX_E2E=1 npx vitest run test/codex-e2e.test.ts
```
