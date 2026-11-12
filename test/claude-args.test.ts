import { describe, it, expect } from 'vitest';
import { CLAUDE_ARGS_ENV, claudeArgsFromEnv, createRunner } from '../src/index.js';

describe('claudeArgsFromEnv', () => {
  it('names the variable FORTYTWO_CLAUDE_ARGS', () => {
    expect(CLAUDE_ARGS_ENV).toBe('FORTYTWO_CLAUDE_ARGS');
  });

  it('returns no arguments when the variable is unset or blank', () => {
    expect(claudeArgsFromEnv({})).toEqual([]);
    expect(claudeArgsFromEnv({ FORTYTWO_CLAUDE_ARGS: '  ' })).toEqual([]);
  });

  it('reads a JSON array of strings verbatim, spaces included', () => {
    const env = { FORTYTWO_CLAUDE_ARGS: '["--chrome","--append-system-prompt","be brief"]' };
    expect(claudeArgsFromEnv(env)).toEqual(['--chrome', '--append-system-prompt', 'be brief']);
  });

  it('rejects anything that is not a JSON array of strings', () => {
    for (const bad of ['--chrome', '{"a":1}', '["--chrome", 1]', '"--chrome"', '[null]']) {
      expect(() => claudeArgsFromEnv({ FORTYTWO_CLAUDE_ARGS: bad }), bad).toThrow(/FORTYTWO_CLAUDE_ARGS/);
    }
  });

  it('rejects arguments the runner owns, naming the variable', () => {
    for (const owned of ['--input-format', '--output-format=json']) {
      expect(() => claudeArgsFromEnv({ FORTYTWO_CLAUDE_ARGS: JSON.stringify([owned]) }), owned)
        .toThrow(/FORTYTWO_CLAUDE_ARGS.*input-format and output-format/);
    }
    expect(() => claudeArgsFromEnv({ FORTYTWO_CLAUDE_ARGS: '["a\\u0000b"]' })).toThrow(/FORTYTWO_CLAUDE_ARGS/);
  });

  it('is not applied by createRunner on its own', async () => {
    const calls: string[][] = [];
    const spawn: any = (_bin: string, args: string[]) => {
      calls.push(args);
      throw new Error('stop here');
    };
    const before = process.env['FORTYTWO_CLAUDE_ARGS'];
    process.env['FORTYTWO_CLAUDE_ARGS'] = '["--chrome"]';
    try {
      await createRunner({ spawn, bin: 'claude' }).run({ prompt: 'hi' }).catch(() => undefined);
    } finally {
      if (before === undefined) delete process.env['FORTYTWO_CLAUDE_ARGS'];
      else process.env['FORTYTWO_CLAUDE_ARGS'] = before;
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toContain('--chrome');
  });
});
