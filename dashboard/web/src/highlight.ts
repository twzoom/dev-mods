/** Splits code into colored pieces. The pieces are plain text, so whatever the code holds is shown and never becomes markup. */
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import go from 'highlight.js/lib/languages/go';
import ini from 'highlight.js/lib/languages/ini';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import powershell from 'highlight.js/lib/languages/powershell';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import { createLowlight } from 'lowlight';
import type { Hunk } from '../../diff';

const lowlight = createLowlight({ bash, css, go, ini, javascript, json, markdown, powershell, python, rust, sql, typescript, xml, yaml });
const endings = new Map(Object.entries({
  py: 'python', pyi: 'python', ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript', js: 'javascript', jsx: 'javascript',
  mjs: 'javascript', cjs: 'javascript', json: 'json', jsonc: 'json', yml: 'yaml', yaml: 'yaml', toml: 'ini', ini: 'ini', cfg: 'ini', css: 'css',
  html: 'xml', htm: 'xml', xml: 'xml', svg: 'xml', sh: 'bash', bash: 'bash', zsh: 'bash', ps1: 'powershell', psm1: 'powershell', psd1: 'powershell',
  md: 'markdown', markdown: 'markdown', sql: 'sql', rs: 'rust', go: 'go',
}));
export const languageOf = (path: string): string | undefined => endings.get(/\.([^./]+)$/.exec(path)?.[1].toLowerCase() ?? '');

/** Longer files and lines stay plain, as coloring them would hold up the page. */
const [LINES, LENGTH] = [2000, 1000];

/** One of the classes of `style.css`: keyword, string, number, name and comment. */
export type Color = 'k' | 's' | 'n' | 'f' | 'c';
export type Piece = { text: string; color?: Color };
const colorOf: Record<string, Color> = {
  'hljs-keyword': 'k', 'hljs-literal': 'k', 'hljs-selector-tag': 'k', 'hljs-name': 'k', 'hljs-type': 'k',
  'hljs-string': 's', 'hljs-regexp': 's', 'hljs-code': 's', 'hljs-number': 'n', 'hljs-title': 'f', 'hljs-section': 'f', 'hljs-attr': 'f',
  'hljs-attribute': 'f', 'hljs-meta': 'f', 'hljs-selector-class': 'f', 'hljs-selector-id': 'f', 'hljs-comment': 'c', 'hljs-quote': 'c', 'hljs-doctag': 'c',
};
type Node = { type: string; value?: string; properties?: { className?: unknown }; children?: Node[] };

/** The pieces of each line of one block of code. */
function colored(language: string, lines: string[]): Piece[][] {
  const found: Piece[][] = [[]];
  const walk = (node: Node, color?: Color) => {
    if (node.type === 'text') {
      node.value!.split('\n').forEach((text, index) => {
        if (index) found.push([]);
        if (text) found.at(-1)!.push({ text, color });
      });
      return;
    }
    const names = node.properties?.className;
    // A string inside of another color, as `${}` in a template, has its own.
    const own = Array.isArray(names) ? names.includes('hljs-subst') ? undefined : names.map(name => colorOf[String(name)]).find(Boolean) ?? color : color;
    for (const child of node.children ?? []) walk(child, own);
  };
  walk(lowlight.highlight(language, lines.join('\n')) as Node);
  return found;
}

/**
 * The pieces of every line of a patch, by hunk. The old and the new side are colored each as one block, so a string that a hunk
 * starts inside of can get wrong colors, but never a wrong text.
 */
export function pieces(path: string, hunks: Hunk[]): Piece[][][] {
  const plain = () => hunks.map(hunk => hunk.lines.map(({ text }) => [{ text: text.replace(/\r$/, '') }]));
  const language = languageOf(path);
  if (!language || hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0) > LINES
    || hunks.some(hunk => hunk.lines.some(line => line.text.length > LENGTH))) return plain();
  try {
    return hunks.map(({ lines }) => {
      const found: Piece[][] = lines.map(({ text }) => [{ text }]);
      for (const other of ['+', '-']) {
        const side = lines.flatMap((line, index) => line.sign === other || line.sign === '\\' ? [] : [index]);
        const texts = side.map(index => lines[index].text.replace(/\r/g, ''));
        const block = colored(language, texts);
        // The text always wins over its colors.
        side.forEach((index, row) => {
          found[index] = block[row]?.map(piece => piece.text).join('') === texts[row] ? block[row] : [{ text: texts[row] }];
        });
      }
      return found;
    });
  } catch { return plain(); }
}
