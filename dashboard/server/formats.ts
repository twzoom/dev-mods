/** Small YAML and TOML readers for the files the setup analysis reads. Unreadable input is `undefined`. */
export type Value = string | number | boolean | null | Value[] | { [key: string]: Value };
export type Table = { [key: string]: Value };

export function table(value: unknown): Table | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Table : undefined;
}

type Line = { indent: number; text: string; raw: string };

/** The line without its comment; `#` inside quotes is kept. */
function uncomment(text: string) {
  let quote = '';
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) { if (char === quote) quote = ''; }
    else if ((char === '"' || char === "'") && /(^|[\s[,:{-])$/.test(text.slice(0, index))) quote = char;
    else if (char === '#' && (index === 0 || /\s/.test(text[index - 1]))) return text.slice(0, index).trimEnd();
  }
  return text.trimEnd();
}

/** The entries of a flow list or map: split at the commas outside quotes and brackets. */
function entries(text: string): string[] {
  const found: string[] = [];
  let quote = '';
  let depth = 0;
  let from = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) { if (char === quote) quote = ''; }
    else if ((char === '"' || char === "'") && /(^|[[{,:])\s*$/.test(text.slice(0, index))) quote = char;
    else if (char === '[' || char === '{') depth++;
    else if (char === ']' || char === '}') depth--;
    else if (char === ',' && !depth) { found.push(text.slice(from, index)); from = index + 1; }
  }
  found.push(text.slice(from));
  return found.map(entry => entry.trim()).filter(Boolean);
}

/** A flow value this reader cannot follow stays as its text, so the rest of the file is still read. */
function scalar(text: string): Value {
  if (text.startsWith('[') && text.endsWith(']')) return entries(text.slice(1, -1)).map(scalar);
  if (text.startsWith('{') && text.endsWith('}')) {
    const pairs = entries(text.slice(1, -1)).map(entry => KEY.exec(entry));
    return pairs.every(pair => pair !== null)
      ? Object.fromEntries(pairs.map(pair => [pair[1] ?? pair[2] ?? pair[3], scalar(pair[4])])) : text;
  }
  const quoted = /^"(.*)"$|^'(.*)'$/.exec(text);
  if (quoted) return quoted[1] ?? quoted[2];
  if (text === 'true' || text === 'false') return text === 'true';
  if (text === '' || text === '~' || text === 'null') return null;
  return text;
}

const KEY = /^(?:"([^"]*)"|'([^']*)'|([^\s"'[{#-][^#]*?|-[^\s#][^#]*?))\s*:(?:\s+|$)(.*)$/;
const ITEM = /^-(\s+|$)/;

export function readYaml(source: string): Value | undefined {
  const lines: Line[] = source.split(/\r?\n/).map(raw => {
    const indent = raw.length - raw.trimStart().length;
    return { indent, text: uncomment(raw.slice(indent)), raw };
  });
  let at = 0;
  let depth = 0;
  const peek = () => {
    while (at < lines.length && (!lines[at].text || lines[at].text === '---')) at++;
    return lines[at];
  };
  function block(): Value {
    if (++depth > 40) throw Error('Too deep');
    const first = peek();
    const result = ITEM.test(first.text) ? list(first.indent)
      : KEY.test(first.text) ? map(first.indent) : (at++, scalar(first.text));
    depth--;
    return result;
  }
  function list(indent: number): Value[] {
    const result: Value[] = [];
    for (let line = peek(); line && line.indent === indent && ITEM.test(line.text); line = peek()) {
      const rest = line.text.replace(ITEM, '');
      if (rest) {
        // Read what follows the dash as a block of its own, at its column.
        lines[at] = { ...line, indent: indent + line.text.length - rest.length, text: rest };
        result.push(block());
      } else {
        at++;
        const next = peek();
        result.push(next && next.indent > indent ? block() : null);
      }
    }
    return result;
  }
  function map(indent: number): Table {
    const result: Table = {};
    for (let line = peek(); line && line.indent === indent && !ITEM.test(line.text); line = peek()) {
      const match = KEY.exec(line.text);
      if (!match) throw Error('Unreadable line');
      const key = match[1] ?? match[2] ?? match[3];
      const rest = match[4];
      at++;
      if (/^[|>][+-]?\d*$/.test(rest)) {
        const text: string[] = [];
        while (at < lines.length && (!lines[at].raw.trim() || lines[at].indent > indent)) text.push(lines[at++].raw.trim());
        result[key] = text.join('\n').trim();
      } else if (rest) {
        result[key] = scalar(rest);
        // A plain value may continue on deeper lines.
        for (let next = peek(); next && next.indent > indent; next = peek()) at++;
      } else {
        const next = peek();
        const nested = next && (next.indent > indent || (next.indent === indent && ITEM.test(next.text)));
        result[key] = nested ? block() : null;
      }
    }
    return result;
  }
  try {
    if (!peek()) return undefined;
    const result = block();
    return peek() ? undefined : result;
  } catch { return undefined; }
}

export function readToml(source: string): Table | undefined {
  let at = 0;
  let depth = 0;
  const rest = () => source.slice(at);
  const take = (pattern: RegExp) => {
    const match = pattern.exec(rest());
    if (match) at += match[0].length;
    return match;
  };
  const expect = (pattern: RegExp) => {
    const match = take(pattern);
    if (!match) throw Error('Unreadable TOML');
    return match;
  };
  const space = () => take(/^(?:\s|#[^\n]*)*/);
  const unescape = (text: string) => text.replace(/\\(["\\nt])/g, (_, char) => char === 'n' ? '\n' : char === 't' ? '\t' : char);
  function string(): string | undefined {
    const long = take(/^"""([\s\S]*?)"""/) ?? take(/^'''([\s\S]*?)'''/);
    if (long) return long[1].replace(/^\r?\n/, '');
    const basic = take(/^"((?:[^"\\\n]|\\.)*)"/);
    if (basic) return unescape(basic[1]);
    return take(/^'([^'\n]*)'/)?.[1];
  }
  function keys(): string[] {
    const path: string[] = [];
    do {
      take(/^[ \t]*/);
      path.push(string() ?? expect(/^[\w-]+/)[0]);
      take(/^[ \t]*/);
    } while (take(/^\./));
    return path;
  }
  function value(): Value {
    if (++depth > 40) throw Error('Too deep');
    const result = read();
    depth--;
    return result;
  }
  function read(): Value {
    const text = string();
    if (text !== undefined) return text;
    if (take(/^\[/)) {
      const items: Value[] = [];
      for (space(); !take(/^\]/); space()) {
        items.push(value());
        space();
        if (!take(/^,/)) { expect(/^\]/); break; }
      }
      return items;
    }
    if (take(/^\{/)) {
      const result: Table = {};
      for (space(); !take(/^\}/); space()) {
        assign(result, keys());
        space();
        if (!take(/^,/)) { expect(/^\}/); break; }
      }
      return result;
    }
    const word = expect(/^[^\s,\]}#]+/)[0];
    if (word === 'true' || word === 'false') return word === 'true';
    const number = Number(word.replaceAll('_', ''));
    return Number.isNaN(number) ? word : number;
  }
  function enter(parent: Table, path: string[]) {
    for (const key of path) {
      const next = Object.hasOwn(parent, key) ? parent[key] : (parent[key] = {});
      const found = table(Array.isArray(next) ? next.at(-1) : next);
      if (!found) throw Error('Not a table');
      parent = found;
    }
    return parent;
  }
  function assign(parent: Table, path: string[]) {
    expect(/^=[ \t]*/);
    const target = enter(parent, path.slice(0, -1));
    target[path.at(-1)!] = value();
  }
  const root: Table = {};
  let current = root;
  try {
    for (space(); at < source.length; space()) {
      if (take(/^\[\[/)) {
        const path = keys();
        expect(/^\]\]/);
        const parent = enter(root, path.slice(0, -1));
        const key = path.at(-1)!;
        const list = Object.hasOwn(parent, key) ? parent[key] : (parent[key] = []);
        if (!Array.isArray(list)) throw Error('Not a list');
        list.push(current = {});
      } else if (take(/^\[/)) {
        current = enter(root, keys());
        expect(/^\]/);
      } else assign(current, keys());
    }
    return root;
  } catch { return undefined; }
}
