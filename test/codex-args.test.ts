import { describe, expect, it } from 'vitest';
import { CODEX_ISOLATION_FEATURES, codexExecArgs, codexThreadParams, validateCodexArgs } from '../src/codex/args.js';
import { isolationSupported, parseCodexVersion } from '../src/codex/version.js';

const defaults = ['-c', 'approval_policy="never"', '-c', 'sandbox_workspace_write.network_access=true', '-c', 'web_search="disabled"'];

describe('codexExecArgs', () => {
  it('builds a plain run', () => {
    expect(codexExecArgs({ cwd: '/p' }, 'hi')).toEqual(['exec', '--json', '--skip-git-repo-check', '-C', '/p', '-s', 'workspace-write', ...defaults, '--', 'hi']);
  });
  it('omits -C without cwd', () => {
    expect(codexExecArgs({}, 'hi')).toEqual(['exec', '--json', '--skip-git-repo-check', '-s', 'workspace-write', ...defaults, '--', 'hi']);
  });
  it('resumes a thread without -C or -s', () => {
    expect(codexExecArgs({ cwd: '/p', resumeSessionId: 't1' }, 'hi')).toEqual([
      'exec', 'resume', 't1', '--json', '--skip-git-repo-check', '-c', 'sandbox_mode="workspace-write"', ...defaults, '--', 'hi']);
  });
  it('appends instructions as a TOML string', () => {
    const args = codexExecArgs({ systemPrompt: 'a "b" \\ c' }, 'hi');
    expect(args.slice(-4)).toEqual(['-c', 'developer_instructions="a \\"b\\" \\\\ c"', '--', 'hi']);
  });
  it('escapes newlines and control characters', () => {
    const args = codexExecArgs({ systemPrompt: 'l1\nl2\r\t\u0001' }, 'hi');
    expect(args).toContain('developer_instructions="l1\\nl2\\r\\t\\u0001"');
  });
  it('replaces instructions through a file', () => {
    const args = codexExecArgs({ systemPrompt: 'S', systemPromptMode: 'replace' }, 'hi', '/tmp/x.md');
    expect(args).toContain('model_instructions_file="/tmp/x.md"');
    expect(args.some((a) => a.startsWith('developer_instructions'))).toBe(false);
  });
  it('refuses replace without a file', () => {
    expect(() => codexExecArgs({ systemPrompt: 'S', systemPromptMode: 'replace' }, 'hi')).toThrow(TypeError);
  });
  it('puts caller args after defaults', () => {
    const args = codexExecArgs({ args: ['-c', 'web_search="live"'] }, 'hi');
    expect(args.slice(-4)).toEqual(['-c', 'web_search="live"', '--', 'hi']);
  });
  it('validates caller args and the session id', () => {
    expect(() => codexExecArgs({ args: ['--json'] }, 'hi')).toThrow(TypeError);
    expect(() => codexExecArgs({ resumeSessionId: ' ' }, 'hi')).toThrow(TypeError);
    expect(() => codexExecArgs({ resumeSessionId: 'a\0' }, 'hi')).toThrow(TypeError);
  });
  it('keeps a dash-leading prompt after --', () => {
    for (const o of [{}, { resumeSessionId: 't1' }]) expect(codexExecArgs(o, '--help').slice(-2)).toEqual(['--', '--help']);
    expect(codexExecArgs({ isolated: true, systemPrompt: 'W' }, '--help', '/tmp/w.md').slice(-2)).toEqual(['--', '--help']);
  });
  it('refuses a session id that looks like an option', () => {
    expect(() => codexExecArgs({ resumeSessionId: '-x' }, 'hi')).toThrow(TypeError);
  });
  it('builds an isolated run', () => {
    const args = codexExecArgs({ isolated: true, systemPrompt: 'W', systemPromptMode: 'replace', cwd: '/empty', args: ['-c', 'x=1'] }, 'p', '/tmp/w.md');
    expect(args).toEqual([
      'exec', '--json', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '--ignore-rules', '-C', '/empty',
      '-s', 'read-only', '-c', 'approval_policy="never"', '-c', 'web_search="disabled"', '-c', 'model_instructions_file="/tmp/w.md"',
      ...CODEX_ISOLATION_FEATURES.flatMap((f) => ['-c', `features.${f}=false`]), '--', 'p']);
    expect(args).not.toContain('x=1');
    expect(args).not.toContain('resume');
    expect(args.join(' ')).not.toContain('network_access');
  });
  it('isolated runs cannot resume a session', () => {
    expect(() => codexExecArgs({ isolated: true, systemPrompt: 'W', resumeSessionId: 't1' }, 'p', '/tmp/w.md')).toThrow('isolated runs cannot resume a session');
  });
  it('isolated runs always replace the instructions, whatever the mode', () => {
    const args = codexExecArgs({ isolated: true, systemPrompt: 'W', systemPromptMode: 'append' }, 'p', '/tmp/w.md');
    expect(args).toContain('model_instructions_file="/tmp/w.md"');
    expect(args.some((a) => a.startsWith('developer_instructions'))).toBe(false);
  });
  it('session thread params still honour resume and mode when not isolated', () => {
    expect(codexThreadParams({ systemPrompt: 'S', systemPromptMode: 'append', resumeSessionId: 't1' })).toMatchObject({ developerInstructions: 'S' });
  });
  it('isolated runs need a systemPrompt and an instructions file', () => {
    expect(() => codexExecArgs({ isolated: true }, 'p', '/tmp/w.md')).toThrow('isolated runs need a systemPrompt');
    expect(() => codexExecArgs({ isolated: true, systemPrompt: 'W' }, 'p')).toThrow(TypeError);
  });
  it('lists the sixteen isolation features', () => {
    expect(CODEX_ISOLATION_FEATURES).toHaveLength(16);
    expect(CODEX_ISOLATION_FEATURES[0]).toBe('shell_tool');
    expect(CODEX_ISOLATION_FEATURES[15]).toBe('remote_plugin');
  });
});

describe('codexThreadParams', () => {
  const config = { sandbox_workspace_write: { network_access: true }, web_search: 'disabled' };
  it('appends instructions', () => {
    expect(codexThreadParams({ cwd: '/p', systemPrompt: 'S' })).toEqual({
      cwd: '/p', approvalPolicy: 'never', sandbox: 'workspace-write', developerInstructions: 'S', config });
  });
  it('replaces instructions', () => {
    const p = codexThreadParams({ systemPrompt: 'S', systemPromptMode: 'replace' });
    expect(p).toEqual({ approvalPolicy: 'never', sandbox: 'workspace-write', baseInstructions: 'S', config });
    expect('cwd' in p).toBe(false);
  });
});

describe('validateCodexArgs', () => {
  it('refuses runner-owned flags', () => {
    for (const a of ['--json', 'exec', 'app-server']) expect(() => validateCodexArgs([a])).toThrow(TypeError);
  });
  it('refuses non-strings and NUL', () => {
    expect(() => validateCodexArgs([1])).toThrow(TypeError);
    expect(() => validateCodexArgs(['a\0'])).toThrow(TypeError);
  });
  it('accepts ordinary arguments', () => {
    expect(() => validateCodexArgs(['-c', 'x=1'])).not.toThrow();
  });
});

describe('version gate', () => {
  it('parses and gates', () => {
    expect(parseCodexVersion('codex-cli 0.172.0\n')).toBe('0.172.0');
    expect(parseCodexVersion('nope')).toBeUndefined();
    expect(parseCodexVersion('codex-cli 0.172.0-alpha.1')).toBe('0.172.0-alpha.1');
    expect(isolationSupported('0.172.0-alpha.1')).toBe(false);
    expect(isolationSupported('0.172.0')).toBe(true);
    expect(isolationSupported('0.172.9')).toBe(true);
    expect(isolationSupported('0.173.0')).toBe(false);
    expect(isolationSupported('0.171.0')).toBe(false);
    expect(isolationSupported(undefined)).toBe(false);
  });
});
