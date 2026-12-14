import { z } from 'zod';

// Characters that show nothing on screen: whitespace, control characters (\p{Cc}), format
// characters such as the zero-width space U+200B, the word joiner U+2060 and direction marks
// (\p{Cf}), combining marks with no letter to sit on (\p{M}), and the Hangul fillers and the
// blank Braille pattern, which are letters and symbols that are drawn empty
const VISIBLE = /[^\s\p{Cc}\p{Cf}\p{M}\u115f\u1160\u3164\uffa0\u2800]/u;

// Control characters other than tab, line feed and carriage return. Nobody types them, and
// Postgres can't store one of them at all: a text value with U+0000 fails the query (a 500)
const CONTROL = /[^\P{Cc}\t\n\r]/u;

// Free text: trimmed, at most `max` characters, no control characters except tab and line breaks.
// `abort` stops at the first failed rule, so a field gets one message, not two or three
export function freeText(what: string, max: number) {
  return z
    .string()
    .trim()
    .max(max, { error: `${what} must be at most ${max} characters`, abort: true })
    .refine((s) => !CONTROL.test(s), {
      error: `${what} contains characters that are not allowed`,
      abort: true,
    });
}

// A required name or title: free text with at least one visible character.
// trim() removes only whitespace, so '\u200b' alone would pass min(1) and show as a blank name.
// Invisible characters inside a visible name ("Ma\u200bma") still pass: the rule is only that
// there is something to see
export function requiredText(what: string, max: number, empty: string) {
  return freeText(what, max).refine((s) => VISIBLE.test(s), empty);
}
