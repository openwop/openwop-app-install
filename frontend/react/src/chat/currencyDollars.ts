/**
 * Keep dollar amounts out of KaTeX (ISS-062).
 *
 * `remark-math` reads a single `$` as an inline-math delimiter, so one reply
 * holding two amounts ("$2,500 … $7,500") rendered everything between them as
 * a formula. An adopter's default assistant hit this on every pricing answer.
 *
 * Rule: a `$` immediately followed by a digit is a currency sign and is escaped
 * (`\$`), so markdown prints it literally. Not touched:
 * - a `$` already escaped, or preceded by another `$` (`$$…$$` display math);
 * - anything inside an inline code span (a backslash there would be shown).
 *
 * Cost, accepted: inline math that STARTS with a digit (`$2x + 1$`) now prints
 * literally. Write it as display math (`$$2x + 1$$`) or start with a letter or
 * a space. Currency in chat replies is far more common than such math.
 */
const CURRENCY_DOLLAR = /(?<![\\$])\$(?=\d)/g;
/** An inline code span: a run of backticks, its content, the same run again. */
const CODE_SPAN = /(`+)[\s\S]*?\1/g;

export function escapeCurrencyDollars(markdown: string): string {
  if (!markdown.includes('$')) return markdown;
  let out = '';
  let last = 0;
  for (const m of markdown.matchAll(CODE_SPAN)) {
    out += markdown.slice(last, m.index).replace(CURRENCY_DOLLAR, '\\$') + m[0];
    last = m.index + m[0].length;
  }
  return out + markdown.slice(last).replace(CURRENCY_DOLLAR, '\\$');
}
