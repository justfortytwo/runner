import { describe, it, expect } from 'vitest';
import { runtimeFromEnv } from '../src/runtime.js';
import { command } from '../src/command.js';
import { resultFrom } from '../src/runner.js';

describe('shared runtime and claude mappings', () => {
  it('runtimeFromEnv defaults to claude and rejects unknown values', () => {
    expect(runtimeFromEnv({})).toBe('claude');
    expect(runtimeFromEnv({ FORTYTWO_RUNTIME: '' })).toBe('claude');
    expect(runtimeFromEnv({ FORTYTWO_RUNTIME: 'codex' })).toBe('codex');
    expect(() => runtimeFromEnv({ FORTYTWO_RUNTIME: 'gpt' })).toThrow(TypeError);
  });
  it('claude argv is unchanged without the new options', () => {
    expect(command({ args: ['--model', 'm'] }, false, 'p'))
      .toEqual(['-p', '--output-format', 'json', '--model', 'm', 'p']);
  });
  it('systemPrompt appends by default and replaces on request', () => {
    expect(command({ systemPrompt: 'S' }, false, 'p')).toEqual(['-p', '--output-format', 'json', '--append-system-prompt', 'S', 'p']);
    expect(command({ systemPrompt: 'S', systemPromptMode: 'replace' }, false, 'p')).toEqual(['-p', '--output-format', 'json', '--system-prompt', 'S', 'p']);
  });
  it('isolated produces the Oneiros lockdown flags', () => {
    expect(command({ isolated: true, systemPrompt: 'W', systemPromptMode: 'replace' }, false, 'p')).toEqual(['-p', '--output-format', 'json',
      '--safe-mode', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--disable-slash-commands',
      '--no-session-persistence', '--setting-sources', '', '--system-prompt', 'W', 'p']);
  });
  it('isolated without a systemPrompt throws', () => {
    expect(() => command({ isolated: true }, false, 'p')).toThrow(new TypeError('isolated runs need a systemPrompt'));
  });
  it('resultFrom normalizes session id and a deferred tool call', () => {
    const raw = { result: '', is_error: false, session_id: 's1', stop_reason: 'tool_deferred',
      deferred_tool_use: { id: 'tu_1', name: 'Bash', input: { command: 'rm x' } } };
    expect(resultFrom(raw)).toEqual({ ok: true, text: '', raw, sessionId: 's1',
      nativeHeld: { id: 'tu_1', name: 'Bash', input: { command: 'rm x' } } });
    expect(resultFrom({ result: 'hi', is_error: false })).toEqual({ ok: true, text: 'hi', raw: { result: 'hi', is_error: false } });
  });
});
