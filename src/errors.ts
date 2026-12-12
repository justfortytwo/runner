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
/** Codex CLI cannot run without tools or user-level instructions, so isolation is refused rather than weakened. */
export const CODEX_ISOLATION_UNAVAILABLE = 'Isolated runs are not available on Codex CLI: it cannot run without tools or user-level instructions';
export class RunnerIsolationError extends Error {
  override name = 'RunnerIsolationError';
  constructor(message: string = CODEX_ISOLATION_UNAVAILABLE, cause?: unknown) { super(message, { cause }); }
}
/** Codex CLI started but did not finish its start handshake within the limit. */
export class RunnerStartTimeoutError extends Error {
  override name = 'RunnerStartTimeoutError';
  constructor(readonly timeoutMs: number, runtime = 'Codex CLI') { super(`${runtime} did not start within ${timeoutMs} ms`); }
}
