const TABLE_DIVIDER = /^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*$/u;
const INLINE_LINK = /(!?)\[([^\]\n]{0,512})\]\(([^()\s]{1,2048})\)/gu;
const UNDERSCORE_EMPHASIS = /(?<![\p{L}\p{N}_])(_{1,3})(?![_\s])([^_]+?)(?<!\s)\1(?![\p{L}\p{N}_])/gu;
const STAR_EMPHASIS = /(?<!\*)(\*{1,3})(?![\s*])([^*]+?)(?<!\s)\1(?!\*)/gu;
const STRIKETHROUGH = /(?<!~)~~(?![~\s])([^~]+?)(?<!\s)~~(?!~)/gu;

interface RenderedLine {
  text: string;
  ending: string;
  literal: boolean;
}

function renderInline(source: string): string {
  const literals: string[] = [];
  const reserve = (text: string) => '\0' + (literals.push(text) - 1) + '\0';
  const escape = (text: string) => text.replace(/\\([!()*[\\\]`_~|])|\0/gu, (match, punctuation?: string) =>
    reserve(punctuation ?? match));

  const runs = [...source.matchAll(/`+/gu)];
  const closing: (number | undefined)[] = [];
  const nextRun = new Map<number, number>();
  for (let index = runs.length - 1; index >= 0; index--) {
    const length = runs[index][0].length;
    closing[index] = nextRun.get(length);
    nextRun.set(length, index);
  }

  const inline: string[] = [];
  let consumed = 0;
  for (let index = 0; index < runs.length; index++) {
    const close = closing[index];
    if (close === undefined) continue;
    const opening = runs[index];
    let precedingSlashes = 0;
    while (source[opening.index - precedingSlashes - 1] === '\\') precedingSlashes++;
    if (precedingSlashes % 2 === 1) continue;

    inline.push(
      escape(source.slice(consumed, opening.index)),
      reserve(source.slice(opening.index + opening[0].length, runs[close].index)),
    );
    consumed = runs[close].index + runs[close][0].length;
    index = close;
  }
  inline.push(escape(source.slice(consumed)));

  return inline.join('')
    .replace(INLINE_LINK, (_match, image: string, label: string, target: string) =>
      image ? label || reserve(target) : label ? label + ' (' + reserve(target) + ')' : reserve(target))
    .replace(UNDERSCORE_EMPHASIS, '$2')
    .replace(STAR_EMPHASIS, '$2')
    .replace(STRIKETHROUGH, '$1')
    .replace(/\0(\d+)\0/gu, (_match, index: string) => literals[Number(index)]);
}

function renderProse(text: string, table: boolean): string {
  const unquoted = text.replace(/^(?: {0,3}>[ \t]?)+/u, '');
  if (table) return renderInline(unquoted.trim().replace(/^\||\|$/gu, '').trim());
  const heading = /^ {0,3}#{1,6}(?:[ \t]+|$)(.*)$/u.exec(unquoted);
  if (heading) return renderInline(heading[1].replace(/[ \t]+#+[ \t]*$/u, ''));
  const listItem = /^([ \t]*)([-+*]|\d+\.)(?:[ \t]+)(.*)$/u.exec(unquoted);
  if (listItem) {
    const [, indent, marker, body] = listItem;
    const bullet = marker.endsWith('.') ? marker : '•';
    return indent + bullet + ' ' + renderInline(body);
  }
  return renderInline(unquoted);
}

export function mdToPlain(markdown: string): string {
  const lines = String(markdown ?? '').match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  const rendered: RenderedLine[] = [];
  let fence = '';
  let table = false;
  for (const rawLine of lines) {
    const ending = /\r?\n$/u.exec(rawLine)?.[0] ?? '';
    const text = rawLine.slice(0, rawLine.length - ending.length);
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(text);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) {
        fence = '';
      } else {
        rendered.push({text, ending, literal: true});
      }
      continue;
    }
    if (marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
      fence = marker[1];
      table = false;
      continue;
    }
    const previous = rendered.at(-1);
    if (previous && !previous.literal && previous.text.includes('|') && TABLE_DIVIDER.test(text)) {
      previous.text = previous.text.trim().replace(/^\||\|$/gu, '').trim();
      table = true;
      continue;
    }
    table = table && text.includes('|');
    const plain = renderProse(text, table);
    if (!plain.trim() && (!previous || (!previous.literal && !previous.text.trim()))) continue;
    rendered.push({text: plain, ending, literal: false});
  }

  const lastIndex = rendered.length - 1;
  if (lastIndex >= 0 && !rendered[lastIndex].literal && !rendered[lastIndex].text.trim()) rendered.pop();
  return rendered.map(({text, ending, literal}, index) => {
    let output = text;
    if (!literal && index === 0) output = output.trimStart();
    if (index === rendered.length - 1) return literal ? output : output.trimEnd();
    return output + ending;
  }).join('');
}

export function splitForQQ(text: string, max = 4_000): string[] {
  const capacity = max >= 1 && Number.isFinite(max) ? Math.floor(max) : 4_000;
  const messages: string[] = [];
  let start = 0;
  while (start < text.length) {
    const limit = Math.min(start + capacity, text.length);
    let end = limit;
    if (limit < text.length) {
      const newline = text.slice(start, limit).lastIndexOf('\n');
      const leadingBreak = text.startsWith('\r\n', start) ? 2 : 1;
      if (newline >= leadingBreak) {
        end = start + newline + 1;
      } else if (/^(?:\r\n|[\uD800-\uDBFF][\uDC00-\uDFFF])$/.test(text.slice(limit - 1, limit + 1))) {
        end = limit === start + 1 ? limit + 1 : limit - 1;
      }
    }
    messages.push(text.slice(start, end));
    start = end;
  }
  return messages;
}
