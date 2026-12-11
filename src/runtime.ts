import type { EventEmitter } from 'node:events';
import type { RunnerEvent } from './session.js';
import type { RunResult } from './runner.js';
import type { RuntimeOptions } from './command.js';

export type Runtime = 'claude' | 'codex';
export const RUNTIME_ENV = 'FORTYTWO_RUNTIME';
/** FORTYTWO_RUNTIME → runtime; unset/empty → 'claude'; anything else throws TypeError. */
export function runtimeFromEnv(env: NodeJS.ProcessEnv = process.env): Runtime {
  const raw = env[RUNTIME_ENV]?.trim();
  if (!raw) return 'claude';
  if (raw === 'claude' || raw === 'codex') return raw;
  throw new TypeError(`${RUNTIME_ENV} must be "claude" or "codex"`);
}

/** A tool call the runtime itself reports as held (Claude `tool_deferred`). */
export interface HeldCall { id: string; name: string; input: Record<string, unknown> }

export type SessionState = 'starting' | 'ready' | 'running' | 'closed' | 'failed';
type AssistantEvent = Extract<RunnerEvent, { type: 'assistant' }>;
type ExitEvent = Extract<RunnerEvent, { type: 'exit' }>;
export interface SessionEvents {
  event: [RunnerEvent]; raw: [unknown]; assistant: [AssistantEvent];
  result: [RunResult]; stderr: [string]; exit: [ExitEvent]; error: [Error];
}

/** What callers rely on from a live session, whatever the runtime. */
export interface AgentSession extends EventEmitter<SessionEvents> {
  readonly state: SessionState; readonly sessionId: string | undefined;
  readonly startedAt: number; readonly lastActivityAt: number;
  readonly exitCode: number | null; readonly exitSignal: string | null;
  readonly config: Readonly<RuntimeOptions>;
  send(text: string): Promise<void>; interrupt(): Promise<void>; close(): Promise<void>;
}
