// Cuts a Markdown text into parts that can be drawn one by one with the same result as the whole.

/** Shorter parts are left together: fewer to look after, and the last one, drawn again with every bit of text, stays small. */
const MIN = 1500;

/** Meant for the whole text wherever they stand ([name]: address, [^1]: note), or open across blank lines (<pre>, a comment). */
const WHOLE = /^[ \t>*+\-\d.)]*(?:\[(?:[^\]\\]|\\.){0,999}\]:|<(?:!|\?|(?:pre|script|style|textarea)\b))/im;

/**
 * The parts of a Markdown text, which joined are the text itself. A cut is made only after a blank line, outside a code
 * block, before a line that begins something new at the left edge; where that isn't sure, there is no cut. An answer still
 * coming in keeps its earlier parts as they are, so only its end has to be read again.
 */
export function mdParts(text: string): string[] {
  if (text.length < 2 * MIN || WHOLE.test(text) || /^\ufeff|\r(?!\n)/.test(text)) return [text];
  const out: string[] = [];
  let from = 0;
  let blank = false;
  let html = false;
  let fence: { mark: string; indent: number } | undefined;
  for (let at = 0; at < text.length; ) {
    const nl = text.indexOf('\n', at);
    const end = nl < 0 ? text.length : nl + 1;
    const line = text.slice(at, end).replace(/[ \t\r\n]+$/, '');
    if (fence) {
      const close = /^( *)(`{3,}|~{3,})$/.exec(line);
      // One further in may stand in a list item and end with it, or be no code block at all: sure only if all of it is as far in.
      if (fence.indent && line && /^ */.exec(line)![0].length < fence.indent) break;
      if (close?.[2].startsWith(fence.mark) && (fence.indent ? close[1].length === fence.indent : close[1].length < 4)) fence = undefined;
      blank = false;
    } else if (!line) {
      blank = true;
      html = false;
    } else {
      // Not a list item: it may go on with the list above. (Nor a byte order mark, dropped at the start of a text.)
      if (blank && at - from >= MIN && !/^(?:[ \t\ufeff]|(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$))/.test(line)) {
        out.push(text.slice(from, at));
        from = at;
      }
      const open = /^([ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*)(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(line);
      // On the line of a list item, after a tab, or in HTML (which goes on to the next blank line).
      if (open && (html || /[^ ]/.test(open[1]))) break;
      if (open) fence = { mark: open[2] ?? open[3], indent: open[1].length };
      else if (/^(?:[ \t]|(?:[-*+]|\d{1,9}[.)])[ \t])*<[a-z/]/i.test(line)) html = true;
      blank = false;
    }
    at = end;
  }
  out.push(text.slice(from));
  return out;
}
