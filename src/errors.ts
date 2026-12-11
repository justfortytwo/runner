export class RunnerSpawnError extends Error {
  override name = 'RunnerSpawnError';
  constructor(cause: unknown, runtime = 'Claude Code') { super(`Failed to spawn ${runtime}`, { cause }); }
}
export class RunnerClosedError extends Error {
  override name = 'RunnerClosedError';
  constructor(cause?: unknown) { super('Session input is closed', { cause }); }
}
export class RunnerProtocolError extends Error {
  override name = 'RunnerProtocolError';
  constructor(readonly line: string, cause: unknown, runtime = 'Claude') { super(`Malformed ${runtime} JSONL output`, { cause }); }
}
export class RunnerIsolationError extends Error {
  override name = 'RunnerIsolationError';
  constructor(reason: string, cause?: unknown) { super(`Cannot guarantee an isolated Codex run: ${reason}`, { cause }); }
}
