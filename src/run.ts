import type { ArgsDef, CommandDef } from 'citty';
import { renderUsage, runCommand } from 'citty';
import { locateCommand, planArgv } from './argv.js';
import { cli } from './cli.js';
import { isSignalctlError } from './errors.js';
import { appendDocSection } from './help.js';
import { maxBytesFrom, writeJson, writeStderr } from './output.js';
import { VERSION } from './version.js';

type Command = CommandDef<ArgsDef>;

export interface Envelope {
  error: string;
  message: string;
  detail?: unknown;
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

/** One failure, one object. citty's own errors (usage mistakes) count as validation errors. */
export function toEnvelope(e: unknown): Envelope {
  if (isSignalctlError(e)) return e.toJSON();
  const err = e as { name?: string; code?: string; message?: string } | null;
  const message = (err?.message ?? String(e)).replace(ANSI, '');
  if (err?.name === 'CLIError') {
    return {
      error: 'validation_error',
      message: `${message} (run "signalctl <command> --help" for usage)`,
      detail: { source: 'parser', code: err.code }
    };
  }
  return { error: 'internal_error', message };
}

/** Values given to --token. They never belong in output, not even when a message echoes arguments. */
export function collectSecrets(argv: string[]): string[] {
  const secrets: string[] = [];
  for (const [index, token] of argv.entries()) {
    if (token === '--token') secrets.push(argv[index + 1] ?? '');
    else if (token.startsWith('--token=')) secrets.push(token.slice('--token='.length));
  }
  // A very short value such as "t" occurs inside ordinary words, and blanking it would shred
  // every message. Real tokens are long; those are the ones worth hiding.
  return secrets.filter((secret) => secret.length >= 8);
}

export function redact<T>(payload: T, secrets: string[]): T {
  if (secrets.length === 0) return payload;
  let text = JSON.stringify(payload);
  for (const secret of secrets) text = text.split(JSON.stringify(secret).slice(1, -1)).join('***');
  return JSON.parse(text) as T;
}

async function renderHelp(argv: string[]): Promise<string> {
  const { path } = locateCommand(cli, argv);
  let command: Command = cli;
  let parent: Command | undefined;
  for (const name of path) {
    const subs = (command.subCommands ?? {}) as Record<string, Command | undefined>;
    const next = subs[name];
    if (!next) break;
    parent = command;
    command = next;
  }
  // Help is read by people and agents alike; colors would only break parsers.
  // citty names a command by its parent only, so the usage line gets the full path to copy.
  const names = [...path];
  const short = parent
    ? names.length >= 2
      ? names.slice(-2).join(' ')
      : names.at(-1)
    : 'signalctl';
  const full = ['signalctl', ...path].join(' ');
  const usage = (await renderUsage(command, parent))
    .replace(ANSI, '')
    .replace(`USAGE ${short}`, `USAGE ${full}`)
    .replaceAll(`Use ${short} <command> --help`, `Use ${full} <command> --help`);
  return `${appendDocSection(usage, path)}\n`;
}

/** Runs one command line end to end and returns the exit code. */
export async function runCli(argv: string[]): Promise<number> {
  const secrets = collectSecrets(argv);
  try {
    if (argv.includes('--help') || argv.includes('-h')) {
      process.stdout.write(await renderHelp(argv));
      return 0;
    }
    const only = argv.length === 1 ? argv[0] : undefined;
    if (only === '--version' || only === '-v') {
      writeJson({ name: 'signalctl', version: VERSION });
      return 0;
    }
    const plan = planArgv(cli, argv);
    // A malformed --max-bytes is a usage mistake: say so before any request goes out.
    for (const arg of plan.rawArgs) {
      if (arg.startsWith('--max-bytes=')) maxBytesFrom(arg.slice('--max-bytes='.length));
    }
    await runCommand(plan.command, { rawArgs: plan.rawArgs });
    return 0;
  } catch (e) {
    writeStderr(redact(toEnvelope(e), secrets));
    return 1;
  }
}
