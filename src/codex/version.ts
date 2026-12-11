/** Codex versions the isolation recipe (flags and feature names) was verified against. */
export const CODEX_ISOLATION_TESTED = { min: '0.172.0', maxExclusive: '0.173.0' };

/** `codex-cli 0.172.0` -> `0.172.0`. */
export function parseCodexVersion(output: string): string | undefined {
  return /\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]*)?)/.exec(output)?.[1];
}

function compare(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
  return 0;
}

export function isolationSupported(version: string | undefined): boolean {
  if (version === undefined || !/^\d+\.\d+\.\d+$/.test(version)) return false;
  return compare(version, CODEX_ISOLATION_TESTED.min) >= 0 && compare(version, CODEX_ISOLATION_TESTED.maxExclusive) < 0;
}
