import type { ArgsDef, CommandDef, CommandMeta, SubCommandsDef } from 'citty';
import { SignalctlError } from './errors.js';
import { editDistance, isCloseEnough } from './suggest.js';

type Command = CommandDef<ArgsDef>;
type Resolvable<T> = T | (() => T);

export interface ArgPlan {
  /** Leaf command the command line selects. */
  command: Command;
  /** Leaf path without the program name, e.g. ['metrics', 'query']. */
  path: string[];
  /** Arguments for `command`, rewritten into the one form citty parses without loss. */
  rawArgs: string[];
}

interface FlagSpec {
  /** Name as declared. */
  name: string;
  /** Every spelling accepted on the command line. */
  names: string[];
  kind: 'string' | 'enum' | 'boolean';
  options: string[];
  /** Declared on the root command, so valid at any position. */
  global: boolean;
}

interface PositionalSpec {
  name: string;
  required: boolean;
  description: string;
}

interface SubCommand {
  name: string;
  /** Name followed by its aliases. */
  labels: string[];
  command: Command;
}

type Item = { flag: FlagSpec; value: string } | { positional: string };

function resolve<T>(value: Resolvable<T> | undefined): T | undefined {
  return typeof value === 'function' ? (value as () => T)() : value;
}

function camelCase(name: string): string {
  return name.replace(/-([a-zA-Z0-9])/g, (_match, char: string) => char.toUpperCase());
}

function kebabCase(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

function argsOf(command: Command | undefined): ArgsDef {
  return resolve(command?.args as Resolvable<ArgsDef> | undefined) ?? {};
}

function flagSpecs(command: Command | undefined, global: boolean): FlagSpec[] {
  const specs: FlagSpec[] = [];
  for (const [name, def] of Object.entries(argsOf(command))) {
    if (!def || def.type === 'positional') continue;
    // `type` is optional on every citty argument, so the union does not narrow on it.
    const { alias, options } = def as { alias?: string | string[]; options?: string[] };
    const aliases = [name, camelCase(name), kebabCase(name)];
    if (alias) aliases.push(...(Array.isArray(alias) ? alias : [alias]));
    specs.push({
      name,
      names: [...new Set(aliases)],
      kind: def.type === 'boolean' ? 'boolean' : def.type === 'enum' ? 'enum' : 'string',
      options: def.type === 'enum' ? (options ?? []) : [],
      global
    });
  }
  return specs;
}

function positionalSpecs(command: Command): PositionalSpec[] {
  return Object.entries(argsOf(command))
    .filter(([, def]) => def?.type === 'positional')
    .map(([name, def]) => ({
      name,
      required: def?.required !== false && def?.default === undefined,
      description: def?.description ?? ''
    }));
}

function subCommandsOf(command: Command | undefined): SubCommand[] | undefined {
  const subs = resolve(command?.subCommands as Resolvable<SubCommandsDef> | undefined);
  if (!subs || Object.keys(subs).length === 0) return undefined;
  return Object.entries(subs).map(([name, def]) => {
    const sub = resolve(def as Resolvable<Command>) as Command;
    const meta = resolve(sub.meta as Resolvable<CommandMeta> | undefined);
    const alias = meta?.alias;
    return {
      name,
      labels: [name, ...(alias ? (Array.isArray(alias) ? alias : [alias]) : [])],
      command: sub
    };
  });
}

/** Names of every flag in the tree that takes a value. */
function valueFlagNames(command: Command): Set<string> {
  const names = new Set<string>();
  for (const spec of flagSpecs(command, false)) {
    if (spec.kind !== 'boolean') for (const name of spec.names) names.add(name);
  }
  for (const sub of subCommandsOf(command) ?? []) {
    for (const name of valueFlagNames(sub.command)) names.add(name);
  }
  return names;
}

function isPositional(token: string): boolean {
  return token === '-' || !token.startsWith('-');
}

/**
 * The deepest command the command line walks into, without judging the arguments.
 * Stops at the first positional that is not a subcommand of the current command.
 */
export function locateCommand(root: Command, argv: string[]): { command: Command; path: string[] } {
  const valueFlags = valueFlagNames(root);
  let command = root;
  const path: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === undefined || token === '--') break;
    if (!isPositional(token)) {
      const skipsValue =
        token.startsWith('--') && !token.includes('=') && valueFlags.has(token.slice(2));
      if (skipsValue) i += 1;
      continue;
    }
    const sub = subCommandsOf(command)?.find((candidate) => candidate.labels.includes(token));
    if (!sub) break;
    command = sub.command;
    path.push(sub.name);
  }
  return { command, path };
}

function program(path: string[]): string {
  return ['signalctl', ...path].join(' ');
}

function nearest(target: string, candidates: string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const distance = editDistance(target.toLowerCase(), candidate.toLowerCase());
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best !== undefined && isCloseEnough(best, bestDistance) ? best : undefined;
}

function invalid(message: string, detail: Record<string, unknown>): SignalctlError {
  return new SignalctlError('validation_error', message, detail);
}

function unknownArgument(typed: string, allowed: Map<string, FlagSpec>, path: string[]) {
  const valid = [...new Set([...allowed.values()].map((spec) => spec.name))];
  const suggestion = nearest(typed.replace(/^--/, ''), valid);
  return invalid(
    `unknown argument ${typed} for "${program(path)}"${
      suggestion ? `; did you mean --${suggestion}?` : ''
    }. Valid arguments: ${valid.map((name) => `--${name}`).join(', ')} (see --help)`,
    { argument: typed, suggestion: suggestion ? `--${suggestion}` : undefined, valid }
  );
}

function unknownCommand(token: string, subs: SubCommand[], path: string[]) {
  const suggestion = nearest(
    token,
    subs.flatMap((sub) => sub.labels)
  );
  return invalid(
    `unknown command "${token}" for "${program(path)}"${
      suggestion ? `; did you mean "${suggestion}"?` : ''
    }. Available commands: ${subs
      .map((sub) => `${sub.name} (${sub.labels.slice(1).join(', ')})`)
      .join(', ')
      // a group without aliases has nothing to add
      .replace(/ \(\)/g, '')}`,
    {
      command: token,
      suggestion,
      available: subs.map((sub) => sub.name),
      help: `${program(path)} <command> --help`
    }
  );
}

function missingSubCommand(subs: SubCommand[], path: string[]) {
  return invalid(
    `"${program(path)}" needs a subcommand. Available commands: ${subs
      .map((sub) => sub.name)
      .join(', ')}. Run "${program(path)} <command> --help" for details`,
    { available: subs.map((sub) => sub.name), help: `${program(path)} <command> --help` }
  );
}

function invalidValue(spec: FlagSpec, value: string, path: string[]) {
  return invalid(
    `invalid value "${value}" for --${spec.name} of "${program(
      path
    )}"; expected one of: ${spec.options.join(', ')}`,
    { argument: `--${spec.name}`, value, valid: spec.options }
  );
}

function missingValue(spec: FlagSpec, path: string[]) {
  const example = spec.options[0] ?? 'value';
  return invalid(
    `--${spec.name} of "${program(path)}" needs a value, e.g. --${spec.name} ${example}`,
    { argument: `--${spec.name}` }
  );
}

function emptyValue(spec: FlagSpec, path: string[]) {
  return invalid(
    `--${spec.name} of "${program(path)}" was given an empty value. Pass a real value, or leave the flag out to use the environment variable`,
    { argument: `--${spec.name}` }
  );
}

function missingPositional(spec: PositionalSpec, all: PositionalSpec[], path: string[]) {
  const scope = path.join(' ');
  return invalid(
    `missing required argument <${spec.name.toUpperCase()}> for "${program(path)}"${
      spec.description ? ` (${spec.description})` : ''
    }. Usage: signalctl ${scope} ${all.map((pos) => `<${pos.name.toUpperCase()}>`).join(' ')} (see "signalctl ${scope} --help")`,
    { argument: spec.name, description: spec.description }
  );
}

function unexpectedArgument(token: string, all: PositionalSpec[], path: string[]) {
  const scope = path.join(' ');
  const takes =
    all.length === 0
      ? 'takes no positional arguments'
      : `takes only ${all.map((pos) => `<${pos.name.toUpperCase()}>`).join(' ')}`;
  return invalid(
    `unexpected argument "${token}" for "${program(path)}": it ${takes} (see "signalctl ${scope} --help")`,
    { argument: token }
  );
}

/**
 * Reads the whole command line strictly, then rewrites it for citty.
 *
 * citty parses each command level with that level's arguments only and never
 * rejects anything, so a misplaced or misspelled flag is silently dropped. Here
 * every token must be a declared argument of the leaf or a global flag, wherever
 * it stands, and the leaf gets one argument list it can parse without loss.
 */
export function planArgv(root: Command, argv: string[]): ArgPlan {
  const leaf = locateCommand(root, argv).command;
  const allowed = new Map<string, FlagSpec>();
  for (const spec of [...flagSpecs(root, true), ...flagSpecs(leaf, false)]) {
    for (const name of spec.names) if (!allowed.has(name)) allowed.set(name, spec);
  }

  const local: Item[] = [];
  const global: Item[] = [];
  let separator: number | undefined;
  let command = root;
  const path: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === undefined) break;
    if (token === '--') {
      separator = local.length;
      for (const rest of argv.slice(i + 1)) local.push({ positional: rest });
      break;
    }
    if (token.startsWith('--')) {
      const equals = token.indexOf('=');
      const typed = token.slice(2, equals < 0 ? undefined : equals);
      const inline = equals < 0 ? undefined : token.slice(equals + 1);
      const spec = allowed.get(typed);
      if (!spec) throw unknownArgument(`--${typed}`, allowed, path);
      let value: string;
      if (spec.kind === 'boolean') {
        if (inline !== undefined && !['true', 'false'].includes(inline)) {
          throw invalidValue(spec, inline, path);
        }
        value = inline ?? 'true';
      } else {
        const picked = inline ?? argv[i + 1];
        if (picked === undefined) throw missingValue(spec, path);
        if (inline === undefined) i += 1;
        if (spec.kind === 'enum' && !spec.options.includes(picked)) {
          throw invalidValue(spec, picked, path);
        }
        if (spec.global && picked === '') throw emptyValue(spec, path);
        value = picked;
      }
      (spec.global ? global : local).push({ flag: spec, value });
      continue;
    }
    if (!isPositional(token)) {
      throw invalid(
        `unknown option ${token} for "${program(path)}"; only long arguments like --help exist (see --help)`,
        {
          argument: token
        }
      );
    }
    const subs = subCommandsOf(command);
    if (subs) {
      const sub = subs.find((candidate) => candidate.labels.includes(token));
      if (!sub) throw unknownCommand(token, subs, path);
      command = sub.command;
      path.push(sub.name);
      continue;
    }
    local.push({ positional: token });
  }

  const subs = subCommandsOf(command);
  if (subs) throw missingSubCommand(subs, path);

  const positionals = positionalSpecs(command);
  const given = local.filter((item): item is { positional: string } => 'positional' in item);
  const extra = given[positionals.length];
  if (extra) throw unexpectedArgument(extra.positional, positionals, path);
  for (const [index, spec] of positionals.entries()) {
    if (spec.required && given[index] === undefined)
      throw missingPositional(spec, positionals, path);
  }

  const render = (item: Item): string => {
    if (!('flag' in item)) return item.positional;
    // citty treats any "--no-…" token as the negation of a boolean, so booleans go by camel case.
    if (item.flag.kind === 'boolean') {
      return `--${camelCase(item.flag.name)}${item.value === 'true' ? '' : `=${item.value}`}`;
    }
    return `--${item.flag.name}=${item.value}`;
  };
  // Tokens after "--" are positionals whatever they look like, so the separator travels with them.
  const cut = separator ?? local.length;
  const kept: Item[] = [...local.slice(0, cut)];
  if (separator !== undefined) kept.push({ positional: '--' });
  return { command, path, rawArgs: [...kept, ...local.slice(cut), ...global].map(render) };
}
