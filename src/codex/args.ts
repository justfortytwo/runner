import type { RuntimeOptions } from '../command.js';

/** Codex features switched off in isolated runs, so the agent has no tools beyond answering. */
export const CODEX_ISOLATION_FEATURES: readonly string[] = [
  'shell_tool', 'unified_exec', 'apps', 'browser_use', 'browser_use_external', 'computer_use', 'in_app_browser',
  'image_generation', 'plugins', 'multi_agent', 'view_image', 'sleep_tool', 'tool_suggest', 'skill_search', 'hooks', 'remote_plugin',
];

const OWNED = new Set(['--json', 'exec', 'app-server']);

/** Extra Codex arguments must be plain strings and leave the runner's own words alone. */
export function validateCodexArgs(args: readonly unknown[]): asserts args is readonly string[] {
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.includes('\0')) throw new TypeError('Arguments must be strings without NUL');
    if (OWNED.has(arg)) throw new TypeError('The runner owns --json, exec and app-server');
  }
}

/** A TOML basic string on one line: quotes, backslashes and control characters escaped. */
function toml(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return `"${out}"`;
}

function checkSession(id: string | undefined): void {
  if (id !== undefined && (!id.trim() || id.includes('\0'))) throw new TypeError('resumeSessionId must be nonempty and contain no NUL');
  if (id !== undefined && id.startsWith('-')) throw new TypeError("resumeSessionId must not start with '-'");
}

export function codexExecArgs(o: RuntimeOptions, prompt: string, instructionsFile?: string): string[] {
  if (o.isolated) {
    if (o.systemPrompt === undefined) throw new TypeError('isolated runs need a systemPrompt');
    if (instructionsFile === undefined) throw new TypeError('isolated runs need an instructions file');
    if (o.resumeSessionId !== undefined) throw new TypeError('isolated runs cannot resume a session');
    return ['exec', '--json', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '--ignore-rules',
      ...(o.cwd ? ['-C', o.cwd] : []), '-s', 'read-only', '-c', 'approval_policy="never"', '-c', 'web_search="disabled"',
      '-c', `model_instructions_file=${toml(instructionsFile)}`,
      ...CODEX_ISOLATION_FEATURES.flatMap((f) => ['-c', `features.${f}=false`]), '--', prompt];
  }
  const args = o.args ?? [];
  validateCodexArgs(args);
  checkSession(o.resumeSessionId);
  const head = o.resumeSessionId
    ? ['exec', 'resume', o.resumeSessionId, '--json', '--skip-git-repo-check', '-c', 'sandbox_mode="workspace-write"']
    : ['exec', '--json', '--skip-git-repo-check', ...(o.cwd ? ['-C', o.cwd] : []), '-s', 'workspace-write'];
  let instructions: string[] = [];
  if (o.systemPrompt !== undefined) {
    if (o.systemPromptMode !== 'replace') instructions = ['-c', `developer_instructions=${toml(o.systemPrompt)}`];
    else if (instructionsFile === undefined) throw new TypeError('replacing instructions needs an instructions file');
    else instructions = ['-c', `model_instructions_file=${toml(instructionsFile)}`];
  }
  return [...head, '-c', 'approval_policy="never"', '-c', 'sandbox_workspace_write.network_access=true', '-c', 'web_search="disabled"',
    ...instructions, ...args, '--', prompt];
}

export function codexThreadParams(o: RuntimeOptions): Record<string, unknown> {
  const params: Record<string, unknown> = {
    ...(o.cwd ? { cwd: o.cwd } : {}),
    approvalPolicy: 'never',
    sandbox: 'workspace-write',
    config: { sandbox_workspace_write: { network_access: true }, web_search: 'disabled' },
  };
  if (o.systemPrompt !== undefined) params[o.systemPromptMode === 'replace' ? 'baseInstructions' : 'developerInstructions'] = o.systemPrompt;
  return params;
}
