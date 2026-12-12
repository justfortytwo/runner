import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import type { ChildProcess, spawn } from 'node:child_process';
import { validatePrompt, type RuntimeOptions } from '../command.js';
import { RunnerClosedError, RunnerIsolationError, RunnerSpawnError, RunnerStartTimeoutError } from '../errors.js';
import { boundOutputDrain, shutdown } from '../lifecycle.js';
import type { RunResult } from '../runner.js';
import type { RunnerEvent } from '../session.js';
import type { AgentSession, SessionEvents, SessionState } from '../runtime.js';
import { codexThreadParams, validateCodexArgs } from './args.js';
import { CodexRpc, type RpcMessage } from './rpc.js';

/** Resolves to the package root from both src/codex and dist/codex. */
const VERSION: string = createRequire(import.meta.url)('../../package.json').version;

interface Written { resolve(): void; reject(error: Error): void }
/** A turn from its turn/start until turn/completed, a rejected start, or process exit. */
interface Turn { id?: string; expired: boolean; answered: Promise<void>; answer(): void; ended: Promise<void>; end(): void }

function newTurn(): Turn {
  const turn = { expired: false } as Turn;
  turn.answered = new Promise(resolve => { turn.answer = resolve; });
  turn.ended = new Promise(resolve => { turn.end = resolve; });
  return turn;
}

/** A persistent Codex thread over `codex app-server`; looks to callers like the Claude RunnerSession. */
export class CodexSession extends EventEmitter<SessionEvents> implements AgentSession {
  private currentState: SessionState = 'starting';
  private id?: string;
  private activity = Date.now();
  readonly startedAt = this.activity;
  private code: number | null = null;
  private signal: string | null = null;
  private closing = false;
  private exited = false;
  private finished = false;
  private inputError?: Error;
  private turn?: Turn;
  private lastCompleted?: string;
  private readonly lastTexts = new Map<string, string>();
  private writes: Promise<void> = Promise.resolve();
  private readonly pendingWrites = new Set<(error: Error) => void>();
  private idleTimer?: ReturnType<typeof setTimeout>;
  private killTimer?: ReturnType<typeof setTimeout>;
  private stopShutdown?: () => void;
  private readonly rpc: CodexRpc;
  private readonly grace: number;
  private readonly idleMs: number;
  private readonly completion: Promise<void>;
  private complete!: () => void;
  /** Settles once the thread id is known; every request waits for it. */
  readonly ready: Promise<void>;
  readonly config: Readonly<RuntimeOptions>;

  get state(): SessionState { return this.currentState; }
  get sessionId(): string | undefined { return this.id; }
  get lastActivityAt(): number { return this.activity; }
  get exitCode(): number | null { return this.code; }
  get exitSignal(): string | null { return this.signal; }

  private constructor(private readonly child: ChildProcess, options: RuntimeOptions) {
    super();
    this.config = Object.freeze({ ...options, env: Object.freeze({ ...options.env }), args: Object.freeze([...(options.args ?? [])]) });
    this.grace = options.shutdownGraceMs ?? 1000;
    this.idleMs = options.turnIdleMs ?? 600_000;
    this.completion = new Promise(resolve => { this.complete = resolve; });
    boundOutputDrain(child, this.grace);
    this.rpc = new CodexRpc(child.stdout!, child.stdin!);
    this.rpc.on('raw', data => this.publish({ type: 'raw', data }));
    this.rpc.on('notification', this.onNotification);
    this.rpc.on('protocolError', error => this.publish({ type: 'error', error }));
    this.rpc.on('answered', (method, reply) => this.publish({ type: 'raw', data: { answered: method, reply } }));
    child.stdout!.on('data', this.onActivity);
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', this.onStderr);
    child.stdin!.on('error', this.onInputError);
    child.stdin!.on('close', this.onInputClose);
    child.on('error', this.onProcessError);
    child.once('exit', this.onProcessExit);
    child.once('close', this.onClose);
    this.ready = this.handshake();
    this.ready.catch(() => {});
  }

  /** Spawns the app-server and returns at once; `ready` settles when the thread exists. */
  static launch(binary: string, spawnChild: typeof spawn, options: RuntimeOptions): CodexSession {
    if (options.isolated) throw new RunnerIsolationError();
    const args = options.args ?? [];
    validateCodexArgs(args);
    const resume = options.resumeSessionId;
    if (resume !== undefined && (!resume.trim() || resume.includes('\0'))) throw new TypeError('resumeSessionId must be nonempty and contain no NUL');
    let child: ChildProcess;
    try { child = spawnChild(binary, ['app-server', ...args], { cwd: options.cwd, env: options.env, shell: false, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (cause) { throw new RunnerSpawnError(cause, 'Codex CLI'); }
    return new CodexSession(child, options);
  }

  static async start(binary: string, spawnChild: typeof spawn, options: RuntimeOptions): Promise<CodexSession> {
    const session = CodexSession.launch(binary, spawnChild, options);
    const limit = options.startTimeoutMs ?? 30_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new RunnerStartTimeoutError(limit)), limit); });
    try { await Promise.race([session.ready, expired]); }
    catch (error) { await session.close(); throw error; }
    finally { clearTimeout(timer); }
    return session;
  }

  /** Resolves once the turn/start or turn/steer request is written, not after its result. */
  async send(text: string): Promise<void> {
    validatePrompt(text);
    this.assertWritable();
    return new Promise<void>((resolve, reject) => {
      const done = (error?: Error) => { this.pendingWrites.delete(done); if (error) reject(error); else resolve(); };
      this.pendingWrites.add(done);
      this.writes = this.writes.then(() => this.deliver(text, { resolve: () => done(), reject: done })).catch(() => {});
    });
  }

  async interrupt(): Promise<void> {
    if (this.dead()) return;
    try { await this.ready; } catch { return; }
    const turn = this.turn;
    if (!turn) return;
    await turn.answered;
    if (this.turn !== turn || turn.id === undefined || this.dead()) return;
    try { await this.rpc.request('turn/interrupt', { threadId: this.id, turnId: turn.id }); }
    catch (error) { if (this.turn === turn && !this.dead(error)) throw error; }
  }

  close(): Promise<void> {
    if (!this.finished && !this.closing) {
      this.closing = true;
      this.rejectWrites(new RunnerClosedError());
      this.clearTimers();
      this.stopShutdown ??= shutdown(this.child, this.grace, true);
    }
    return this.completion;
  }

  private async handshake(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const onError = (cause: Error) => { this.child.off('spawn', onSpawn); reject(new RunnerSpawnError(cause, 'Codex CLI')); };
      const onSpawn = () => { this.child.off('error', onError); resolve(); };
      this.child.once('error', onError);
      this.child.once('spawn', onSpawn);
    });
    try {
      await this.rpc.request('initialize', { clientInfo: { name: 'fortytwo-runner', version: VERSION } });
      this.rpc.notify('initialized');
      const params = codexThreadParams(this.config);
      const resume = this.config.resumeSessionId;
      const reply = await (resume ? this.rpc.request('thread/resume', { threadId: resume, ...params }) : this.rpc.request('thread/start', params));
      const id: unknown = reply?.thread?.id;
      if (typeof id !== 'string' || !id) throw new TypeError('Codex returned no thread id');
      this.id = id;
    } catch (cause) { throw new RunnerSpawnError(cause, 'Codex CLI'); }
    if (this.currentState === 'starting') this.currentState = 'ready';
  }

  /** One queued input: steer the running turn, or start one; a rejected steer becomes one new turn/start. */
  private async deliver(text: string, sent: Written): Promise<void> {
    let written = false;
    const onWritten = () => { written = true; sent.resolve(); };
    const input = [{ type: 'text', text }];
    try { await this.ready; this.assertWritable(); }
    catch (error) { sent.reject(error instanceof RunnerClosedError ? error : new RunnerClosedError(error)); return; }
    const steered = this.turn;
    if (steered?.id !== undefined) {
      try {
        const reply = await this.rpc.request('turn/steer', { threadId: this.id, expectedTurnId: steered.id, input }, onWritten);
        this.publish({ type: 'input', raw: reply });
        return;
      } catch (error) {
        if (!written) { sent.reject(new RunnerClosedError(error)); return; }
        if (this.dead(error)) return;
        // Bounded: the turn completes, or the idle backstop or process exit ends it.
        await steered.ended;
        if (this.dead()) return;
      }
    }
    const turn = this.beginTurn();
    try {
      const reply = await this.rpc.request('turn/start', { threadId: this.id, input }, onWritten);
      const id: unknown = reply?.turn?.id;
      if (typeof id !== 'string' || !id) throw new TypeError('Codex returned no turn id');
      turn.id = id;
      if (id === this.lastCompleted) this.endTurn(turn);
      this.publish({ type: 'input', raw: reply });
    } catch (error) {
      if (!written) sent.reject(new RunnerClosedError(error));
      if (this.dead(error)) return; // the exit path releases result waiters
      this.endTurn(turn);
      this.publish({ type: 'error', error: error instanceof Error ? error : new Error(String(error)) });
      this.release();
    } finally { turn.answer(); }
  }

  private beginTurn(): Turn {
    const turn = newTurn();
    this.turn = turn;
    this.currentState = 'running';
    this.armIdle();
    return turn;
  }
  private endTurn(turn: Turn): void {
    if (this.turn !== turn) return;
    this.clearTimers();
    this.turn = undefined;
    turn.end();
    if (!this.dead()) this.currentState = 'ready';
  }
  private armIdle(): void {
    clearTimeout(this.idleTimer);
    if (this.turn && !this.turn.expired) this.idleTimer = setTimeout(this.onIdle, this.idleMs);
  }
  private onIdle = (): void => {
    const turn = this.turn;
    if (!turn) return;
    turn.expired = true;
    this.interrupt().catch(() => {});
    this.killTimer = setTimeout(() => {
      if (this.turn === turn && !this.finished) this.stopShutdown ??= shutdown(this.child, this.grace, false);
    }, this.grace);
  };
  private clearTimers(): void {
    clearTimeout(this.idleTimer); clearTimeout(this.killTimer);
    this.idleTimer = this.killTimer = undefined;
  }
  private dead(error?: unknown): boolean {
    return this.closing || this.exited || this.finished || this.inputError !== undefined || error instanceof RunnerClosedError;
  }
  private assertWritable(): void {
    if (this.closing || this.exited || this.finished || this.inputError || this.child.stdin?.destroyed || this.child.stdin?.writableEnded) {
      throw new RunnerClosedError(this.inputError);
    }
  }
  private rejectWrites(error: Error): void {
    for (const reject of [...this.pendingWrites]) reject(error);
  }
  private publishResult(result: RunResult): void { this.publish({ type: 'result', result, raw: result.raw }); }
  /** A failed result so a caller awaiting `result` is never left hanging. */
  private release(turnId?: string): void {
    this.publishResult({ ok: false, text: '', raw: null, sessionId: this.id, ...(turnId ? { turnId } : {}) });
  }
  private publish(event: RunnerEvent): void {
    this.emit('event', event);
    switch (event.type) {
      case 'raw': this.emit('raw', event.data); break;
      case 'assistant': this.emit('assistant', event); break;
      case 'result': this.emit('result', event.result); break;
      case 'stderr': this.emit('stderr', event.text); break;
      case 'exit': this.emit('exit', event); break;
      case 'error': if (this.listenerCount('error')) this.emit('error', event.error); break;
    }
  }
  private onNotification = (message: RpcMessage): void => {
    const params = message.params;
    if (!params || typeof params !== 'object' || params.threadId !== this.id) return;
    if (message.method === 'item/completed' && params.item?.type === 'agentMessage' && typeof params.item.text === 'string') {
      if (typeof params.turnId === 'string') this.lastTexts.set(params.turnId, params.item.text);
      this.publish({ type: 'assistant', text: params.item.text, raw: message });
    } else if (message.method === 'turn/completed' && typeof params.turn?.id === 'string') {
      const turn = params.turn;
      const messages = (Array.isArray(turn.items) ? turn.items : []).filter((item: any) => item?.type === 'agentMessage' && typeof item.text === 'string');
      const failure = turn.status === 'failed' && typeof turn.error?.message === 'string' ? turn.error.message : '';
      const text: string = messages.find((item: any) => item.phase === 'final_answer')?.text ?? messages.at(-1)?.text ?? this.lastTexts.get(turn.id) ?? failure;
      this.lastTexts.delete(turn.id);
      this.lastCompleted = turn.id;
      const current = this.turn;
      if (current && current.id === turn.id) this.endTurn(current);
      this.publishResult({ ok: turn.status === 'completed', text, raw: params, sessionId: this.id, turnId: turn.id });
    }
  };
  private onActivity = (): void => {
    this.activity = Date.now();
    if (this.idleTimer) this.armIdle();
  };
  private onStderr = (text: string): void => {
    this.activity = Date.now(); this.publish({ type: 'stderr', text });
  };
  /** Broken input makes the session useless: kill the app-server so the exit path releases every waiter. */
  private onInputError = (cause: Error): void => {
    if (this.inputError) return;
    this.inputError = new RunnerClosedError(cause);
    this.rejectWrites(this.inputError);
    if (this.closing || this.exited) return;
    this.currentState = 'failed';
    this.stopShutdown ??= shutdown(this.child, this.grace, false);
    this.publish({ type: 'error', error: this.inputError });
  };
  private onInputClose = (): void => {
    if (!this.closing && !this.exited && !this.inputError) this.onInputError(new RunnerClosedError());
    this.inputError ??= new RunnerClosedError();
    this.rejectWrites(this.inputError);
  };
  private onProcessError = (cause: Error): void => {
    this.currentState = 'failed';
    this.rpc.close(new RunnerClosedError(cause));
    this.publish({ type: 'error', error: new RunnerSpawnError(cause, 'Codex CLI') });
  };
  private onProcessExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (this.exited) return;
    this.exited = true; this.code = code; this.signal = signal;
    this.currentState = this.closing ? 'closed' : 'failed';
    this.clearTimers();
    this.rejectWrites(new RunnerClosedError());
  };
  private onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
    this.onProcessExit(code, signal);
    this.finished = true;
    this.activity = Date.now();
    this.stopShutdown?.();
    this.child.stdout?.off('data', this.onActivity);
    this.child.stderr?.off('data', this.onStderr);
    this.child.stdin?.off('error', this.onInputError);
    this.child.stdin?.off('close', this.onInputClose);
    this.child.off('error', this.onProcessError);
    this.child.off('exit', this.onProcessExit);
    this.rpc.close(new RunnerClosedError());
    this.rpc.removeAllListeners();
    const turn = this.turn;
    this.turn = undefined;
    this.complete();
    if (turn) {
      turn.end();
      this.release(turn.id);
    }
    this.publish({ type: 'exit', code, signal });
  };
}
