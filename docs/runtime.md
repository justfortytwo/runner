# Runtime lifecycle and transport

`createRunner(defaults)` returns a plain object with two methods:

```ts
const result = await runner.run({ prompt, cwd, env, args });
const session = await runner.createSession({ cwd, env, args, resumeSessionId });
```

The runner owns the parent agent process and its transport (Claude Code, or
Codex CLI with `runtime: 'codex'`). The agent CLI owns agent execution, tool
permissions, subagents, MCP, plugins, and memory. Callers own configuration resolution, scheduling, channels, and persistence.
There is no global session registry or orchestration layer.

## Components

| Module | Responsibility |
| --- | --- |
| `src/runner.ts` | Runner factory and one-shot execution/result parsing |
| `src/command.ts` | Runtime option snapshots, validation, argument construction |
| `src/session.ts` | Session state, serialized input, JSONL parsing, output events |
| `src/lifecycle.ts` | Shutdown escalation and bounded output draining |
| `src/errors.ts` | Spawn, protocol, closed-input, and isolation errors |
| `src/runtime.ts` | `Runtime` type, `runtimeFromEnv()`, the `AgentSession` interface |
| `src/index.ts` | Public exports |

Codex adapter (`runtime: 'codex'`), the same lifecycle with a different transport:

| Module | Responsibility |
| --- | --- |
| `src/codex/args.ts` | `codex exec` arguments, app-server thread parameters and argument validation |
| `src/codex/exec.ts` | One-shot runs over `codex exec --json`: instruction temp files, stderr tail, event folding into `RunResult` |
| `src/codex/rpc.ts` | Line-delimited JSON-RPC client; answers every server-initiated request |
| `src/codex/session.ts` | `CodexSession` over `codex app-server`: turns, steering, interrupt, idle backstop |

Each session owns its child, input queue, parser, timestamps, identity, exit
information, and configuration snapshot. Independent sessions share no mutable
runtime state. Environment overlays and argument arrays are copied. Spawn uses
an argument array, `shell: false`, and piped standard streams.

## Input and output

`send(text)` serializes a Claude user message as one JSONL record:

```json
{"type":"user","session_id":"","message":{"role":"user","content":"hello"},"parent_tool_use_id":null}
```

The session ID is included when known. Concurrent sends preserve invocation
order and wait for each write callback before starting the next write. Their
promises acknowledge transport, not turn completion. A `result` event announces
Claude's turn result. The runner does not add request correlation, retries,
turn scheduling, or an agent loop.

Stdout is parsed incrementally, preserving UTF-8 characters across chunks. Each
valid line produces a raw event; assistant text and result messages also produce
normalized events. Unknown event shapes remain available through raw events.
Malformed lines produce their original text and a `RunnerProtocolError`, then
parsing continues. Stderr is forwarded without marking the session failed.
Events are not buffered for later subscribers.

## State and activity

| State | Meaning |
| --- | --- |
| `starting` | Child created; OS spawn confirmation pending |
| `ready` | Process spawned, with no locally outstanding turns |
| `running` | At least one turn written without a matching result yet |
| `closed` | Parent exited successfully or shutdown was requested |
| `failed` | Spawn/input failure or unexpected unsuccessful parent exit |

`createSession()` resolves on OS spawn, not on Claude initialization or provider
authentication. Register output listeners before sending turns. State is a small
lifecycle summary; it does not model Claude's internal execution. During shutdown,
new writes reject immediately even though the visible state may remain `ready`
or `running` until exit. An input failure prevents further writes, but callers
must still close the session to terminate a parent that remains alive.

`startedAt` and `lastActivityAt` are epoch milliseconds. Activity includes writes,
stdout chunks, stderr, and final process cleanup. `exitCode` and `exitSignal` are
null until known. A result's `ok` concerns that turn; the later parent exit is a
separate event.

## Codex sessions

`CodexSession` starts `codex app-server`, sends `initialize`, then `thread/start`
(or `thread/resume` for `resumeSessionId`). `createSession()` resolves once the
thread id is known. `send()` writes `turn/start`, or `turn/steer` when a turn is
running; if Codex rejects the steer, the text is delivered as a new turn after
the running one ends. `turn/completed` produces the `result` event (`ok` only for
status `completed`, with `sessionId` and `turnId`). `interrupt()` sends
`turn/interrupt`: the turn ends with `ok: false` and the session stays usable.

If a turn produces no output for `turnIdleMs` (default 600000), the runner
interrupts the turn. If the turn has still not ended `shutdownGraceMs` after the
interrupt, the runner terminates the process. A process exit during a turn releases waiters with an `ok: false` result.

The start handshake is bounded by `startTimeoutMs` (default 30000, a runtime
option like `turnIdleMs`). If `initialize` and `thread/start` (or
`thread/resume`) have not both been answered in time, `createSession()` rejects
with `RunnerStartTimeoutError` and the app-server is shut down (EOF, SIGTERM,
SIGKILL) before the rejection is delivered. The timer is cleared as soon as the
start settles. The Claude runtime ignores the option.

A one-shot run stopped through `RunOptions.signal` resolves with `aborted: true`.
On Codex the result carries the events read so far (`ok: false`, last agent
message as `text`, `sessionId` when known).

### Server-initiated requests

The app-server may ask the client to decide something. The runner never waits on
a person: `answerServerRequest` replies to each request itself, and publishes the
reply as a `raw` event `{ answered, reply }`.

| Request method | Reply |
| --- | --- |
| `item/commandExecution/requestApproval` | `{ decision: 'decline' }` |
| `item/fileChange/requestApproval` | `{ decision: 'decline' }` |
| `execCommandApproval` | `{ decision: 'denied' }` |
| `applyPatchApproval` | `{ decision: 'denied' }` |
| `item/permissions/requestApproval` | `{ permissions: {} }` |
| `item/tool/requestUserInput` | `{ answers: {} }` |
| `mcpServer/elicitation/request` | `{ action: 'cancel' }` |
| `item/tool/call` | `{ success: false, contentItems: [] }` |
| any other method | JSON-RPC error `-32601`, `Method not found: <method>` |

## Shutdown and time limits

`close()` is idempotent and returns the same completion promise. It rejects
outstanding writes and ends stdin. If the parent remains alive after
`shutdownGraceMs` (default 1000 ms), it sends SIGTERM, then SIGKILL after another
grace period. Completion waits for the parent to be reaped and streams to close.

After parent exit, output pipes have a bounded grace period to drain. They are
then destroyed so descendants inheriting those pipes cannot block completion.
Late descendant output is discarded. Descendant processes are not owned or
signaled by the runner; Claude remains responsible for them. No detached process
or process-group supervision is introduced.

Persistent sessions have no automatic timeout. One-shot `timeoutMs` is an
explicit wall-clock limit, not an inactivity limit. On timeout, SIGTERM is sent
immediately, with SIGKILL escalation after the grace period; `run()` resolves an
unsuccessful result after cleanup. There is no implicit five-minute timeout and
no interpretation of application-specific timeout environment variables.

## Resumption and providers

Capture `session.sessionId` after a raw or normalized output event exposes it,
and store it in the calling application. Pass it to a later session:

```ts
const resumed = await runner.createSession({
  cwd: projectDirectory,
  resumeSessionId: savedSessionId,
  env: providerEnvironment,
});
```

This constructs `--resume <id>`; Claude performs the actual resumption. The runner
neither persists IDs nor guarantees that a requested conversation exists.
Provider configuration is passed through environment variables and CLI arguments,
without provider-specific branches or profile resolution.

## Validation

The test suite uses a local fake Claude executable plus controlled streams. It
covers one-shot results, process startup and exit, concurrent turns and sessions,
UTF-8 fragmentation, malformed JSONL, session IDs, resume arguments, environment
passing, broken input, shutdown escalation, inherited pipes, and explicit timeout
configuration. Run `npm test` and `npm run build`; normal tests require no Claude
installation or API access.
