import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { RunnerClosedError, RunnerProtocolError } from '../errors.js';

export interface RpcMessage { id?: number | string; method?: string; params?: any; result?: any; error?: any }
type Reply = { result: unknown } | { error: { code: number; message: string } };

const REFUSALS: Record<string, Reply> = {
  'item/commandExecution/requestApproval': { result: { decision: 'decline' } },
  'item/fileChange/requestApproval': { result: { decision: 'decline' } },
  'execCommandApproval': { result: { decision: 'denied' } },
  'applyPatchApproval': { result: { decision: 'denied' } },
  'item/permissions/requestApproval': { result: { permissions: {} } },
  'item/tool/requestUserInput': { result: { answers: {} } },
  'mcpServer/elicitation/request': { result: { action: 'cancel' } },
  'item/tool/call': { result: { success: false, contentItems: [] } },
};

/** The reply for a server-initiated request (spec §2 table, spike Q5). */
export function answerServerRequest(method: string): Reply {
  const known = Object.hasOwn(REFUSALS, method) ? REFUSALS[method] : undefined;
  return known ? structuredClone(known) : { error: { code: -32601, message: `Method not found: ${method}` } };
}

interface Pending { resolve(value: any): void; reject(reason: unknown): void }

/** Line-delimited JSON-RPC over a pair of streams; answers every server request itself so a turn never waits on one. */
export class CodexRpc extends EventEmitter<{ notification: [RpcMessage]; raw: [unknown]; protocolError: [RunnerProtocolError]; answered: [string, unknown] }> {
  private nextId = 1;
  private readonly pending = new Map<number | string, Pending>();
  private closed?: Error;
  private readonly lines;

  constructor(input: Readable, private readonly output: Writable) {
    super();
    output.on('error', () => {});
    const onInputError = (cause: unknown) => this.close(new RunnerClosedError(cause));
    input.on('error', onInputError);
    this.lines = createInterface({ input });
    this.lines.on('error', onInputError);
    this.lines.on('line', line => this.onLine(line));
    this.lines.on('close', () => this.close(new RunnerClosedError()));
  }

  /** `written` runs once the request line has been flushed to the output stream. */
  request(method: string, params: unknown, written?: () => void): Promise<any> {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ id, method, params }, err => {
        if (!err) { written?.(); return; }
        this.pending.delete(id);
        reject(err);
      });
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    this.write(params === undefined ? { method } : { method, params });
  }

  close(reason: Error): void {
    if (this.closed) return;
    this.closed = reason;
    this.lines.close();
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const p of pending) p.reject(reason);
  }

  /** Emits without letting a throwing listener stop parsing; the listener bug is rethrown asynchronously so it stays visible. */
  private safeEmit(event: string, ...args: unknown[]): void {
    try { (this as EventEmitter).emit(event, ...args); }
    catch (e) { queueMicrotask(() => { throw e; }); }
  }

  private write(message: unknown, done?: (err?: Error | null) => void): void {
    try { this.output.write(`${JSON.stringify(message)}\n`, done); }
    catch (err) { done?.(err as Error); }
  }

  private onLine(line: string): void {
    if (this.closed || !line.trim()) return;
    let message: unknown;
    try { message = JSON.parse(line); }
    catch (cause) { this.safeEmit('raw', line); this.safeEmit('protocolError', new RunnerProtocolError(line, cause, 'Codex CLI')); return; }
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
      this.safeEmit('raw', line);
      this.safeEmit('protocolError', new RunnerProtocolError(line, new TypeError('Not a JSON object'), 'Codex CLI'));
      return;
    }
    const msg = message as RpcMessage;
    this.safeEmit('raw', msg);
    if (msg.method !== undefined && msg.id !== undefined) this.answer(msg.id, msg.method);
    else if (msg.method !== undefined) this.safeEmit('notification', msg);
    else if (msg.id !== undefined) this.settle(msg);
  }

  private answer(id: number | string, method: string): void {
    const reply = answerServerRequest(method);
    this.write({ id, ...reply }, err => { if (!err) this.safeEmit('answered', method, reply); });
  }

  private settle(msg: RpcMessage): void {
    const p = this.pending.get(msg.id!);
    if (!p) return;
    this.pending.delete(msg.id!);
    if (msg.error == null) { p.resolve(msg.result); return; }
    const error = new Error(typeof msg.error?.message === 'string' && msg.error.message ? msg.error.message : 'JSON-RPC error');
    if (typeof msg.error?.code === 'number') (error as Error & { code?: number }).code = msg.error.code;
    p.reject(error);
  }
}
