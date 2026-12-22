// Emoji reactions and replies to one message. Agents have no buttons, so a line in an answer does it: "/react m12 👍" or
// "/reply m12". That works for every kind of agent, with tools or without. The lines are taken out of the answer.

/** Offered in the window; agents may use any emoji. */
export const QUICK_EMOJI = ['👍', '👎', '❤️', '😂', '🎉', '🔥', '👀', '🤔', '😮', '😢', '🙏', '✅'];

/** Different emoji one message can carry, and reactions one answer can give. */
export const MAX_REACTIONS = 20;
export const MAX_GIVEN = 5;

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });

/** One emoji in the form everybody uses for it ("❤" and "❤️" are the same), or none when it is anything else. */
export function emojiOf(text: string): string | undefined {
  const list = emojisOf(text);
  return list.length === 1 ? list[0] : undefined;
}

/** The emoji a text consists of; empty when there is anything else in it. */
export function emojisOf(text: string): string[] {
  const { list, rest } = leadingEmoji(text);
  return rest ? [] : list;
}

/** The emoji a text begins with, and what comes after them. */
function leadingEmoji(text: string): { list: string[]; rest: string } {
  const list: string[] = [];
  for (const { segment: g, index } of graphemes.segment(text)) {
    if (!g.trim()) continue;
    if (g.length <= 40 && (/^[0-9#*]\uFE0F?\u20E3$/u.test(g) || /^\p{Regional_Indicator}{2}$/u.test(g))) list.push(g);
    else if (g.length > 40 || !/^\p{Extended_Pictographic}/u.test(g)) return { list, rest: text.slice(index) };
    else list.push(/^\p{Extended_Pictographic}$/u.test(g) && !/\p{Emoji_Presentation}/u.test(g) ? `${g}\uFE0F` : g);
  }
  return { list, rest: '' };
}

export interface Directives {
  /** The answer without the lines. */
  text: string;
  /** `to` is a message's number; none means the message being answered. */
  reacts: { to?: number; emoji: string }[];
  reply?: number;
}

const FENCE = /^\s{0,3}(```+|~~~+)/;

/**
 * Reads the "/react" and "/reply" lines of an answer; words after the emoji or the number stay as text. Lines in code
 * blocks, and ones that say something else, are left alone.
 */
export function directives(answer: string): Directives {
  const out: Directives = { text: answer, reacts: [] };
  if (!/^[ \t]*\/re(act|ply)\b/im.test(answer)) return out;
  const kept: string[] = [];
  let fence = '';
  let took = false;
  for (const line of answer.split(/\r?\n/)) {
    const f = FENCE.exec(line)?.[1];
    if (f && !fence) fence = f;
    else if (f && f[0] === fence[0] && f.length >= fence.length) fence = '';
    else if (!fence) {
      const m = /^\s*\/(react|reply)(?:\s+\[?m?(\d{1,9})\]?(?=\s|$))?\s*(.*)$/i.exec(line);
      if (m) {
        const to = m[2] ? Number(m[2]) : undefined;
        const react = m[1].toLowerCase() === 'react';
        const { list, rest } = react ? leadingEmoji(m[3]) : { list: [], rest: m[3].trim() };
        if (list.length || (!react && to !== undefined)) {
          if (!react) out.reply ??= to;
          for (const emoji of list) out.reacts.push({ to, emoji });
          if (rest) kept.push(rest);
          took = !rest;
          continue;
        }
      }
    }
    // The empty lines around a line that went would leave a hole.
    if (took && !line.trim() && !kept.at(-1)?.trim()) continue;
    if (line.trim()) took = false;
    kept.push(line);
  }
  if (out.reacts.length || out.reply !== undefined) out.text = kept.join('\n').trim();
  return out;
}

/** What to show of an answer still coming in: without its lines, and without one just being written. */
export function shownSoFar(text: string): string {
  const at = text.lastIndexOf('\n') + 1;
  const last = text.slice(at).trimStart().toLowerCase();
  const begun = last.startsWith('/') && (['/react', '/reply'].some((c) => c.startsWith(last)) || /^\/re(act|ply)\s+\[?m?\d*\]?\s*$/.test(last));
  return directives(begun ? text.slice(0, at) : text).text;
}
