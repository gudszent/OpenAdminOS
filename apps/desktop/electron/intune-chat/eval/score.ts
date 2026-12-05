/**
 * Scoring for the chat cache eval, apart from the runner so tests can
 * import it without a model server. A score is a list of misses; none
 * means the answer states what the fixture says.
 */
export interface EvalExpectation {
  /** Every number must appear in the answer as a standalone number. */
  numbers?: number[];
  /** Every text must appear in the answer (case-insensitive); "a|b" accepts either form. */
  texts?: string[];
  /**
   * A split: each label must be stated with its own count ("Windows 14",
   * "14 Windows devices"). The right numbers on the wrong labels fail.
   * "a|b" accepts either form of a label.
   */
  breakdown?: Record<string, number>;
  /** The number is a value read from one row (a score), not a count: no lookup total has to equal it. */
  valueRead?: boolean;
  /** No text may appear: names the answer must not include (precision for "which" questions). */
  absent?: string[];
}

const UNITS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

/** Numbers written as words, up to 999: "twenty-five", "one hundred and two". */
function wordNumbers(answer: string): number[] {
  const found: number[] = [];
  let value: number | undefined;
  let last: "unit" | "ten" | "hundred" | undefined;
  const flush = () => { if (value !== undefined) found.push(value); value = undefined; last = undefined; };
  for (const word of answer.toLowerCase().match(/[a-z]+|[^a-z]+/g) ?? []) {
    if (/^[^a-z]+$/.test(word)) { if (!/^[\s-]+$/.test(word)) flush(); continue; }
    const unit = UNITS.indexOf(word);
    const ten = TENS.indexOf(word);
    if (unit >= 0 && (last === undefined || (last === "ten" && unit < 10) || last === "hundred")) { value = (value ?? 0) + unit; last = "unit"; }
    else if (ten >= 2 && (last === undefined || last === "hundred")) { value = (value ?? 0) + ten * 10; last = "ten"; }
    else if (word === "hundred" && last === "unit" && value !== undefined && value < 10) { value *= 100; last = "hundred"; }
    else if (word === "and" && last === "hundred") continue;
    else { flush(); if (unit >= 0) { value = unit; last = "unit"; } else if (ten >= 2) { value = ten * 10; last = "ten"; } }
  }
  flush();
  return found;
}

/** Numbers stated in an answer, as digits or as words ("Seven devices", "twenty-five sign-ins"). */
export function statedNumbers(answer: string): Set<number> {
  // Digits inside a field name (isMicrosoft365Group) are not a stated number.
  const numbers = new Set((answer.replace(/(\d),(\d{3})/g, "$1$2").match(/(?<![A-Za-z\d])\d+(?:\.\d+)?(?![A-Za-z\d])/g) ?? []).map(Number));
  for (const value of wordNumbers(answer)) numbers.add(value);
  return numbers;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether an answer states this count for this label, in one clause: "Windows 14", "Windows: 14", "14 Windows devices". */
function statesPair(answer: string, label: string, count: number): boolean {
  const text = answer.replace(/(\d),(\d{3})/g, "$1$2").replace(/\*\*/g, "");
  return label.split("|").some(form => {
    const name = escape(form.trim());
    // After the label: no other number, sentence end or list comma before the count.
    const after = new RegExp(`${name}[^\\d.;,\\n]{0,60}?(?<![\\d.])${count}(?!\\d|\\.\\d|\\s*%)`, "i");
    // Before the label: the count, then at most a few words.
    // (on the label's own line: a count at the end of the line above belongs to that line's label)
    // and with no linking word in between: in "3 and Linux" or "14 across Windows" the count is not that label's.
    const before = new RegExp(`(?<![\\d.])${count}[ \\t]+(?:(?!(?:and|or|across|in|on|of|for|from|with|to|by|are|were|is|than)\\b)[A-Za-z-]+[ \\t]+){0,3}?${name}`, "i");
    return after.test(text) || before.test(text);
  });
}

export function score(answer: string, expected: EvalExpectation): string[] {
  const misses: string[] = [];
  // "No failed sign-ins came from Vienna" states zero without the digit, but only when no other count is stated.
  // Dates, times, the "last 7 days" window, the cache size ("40 rows") and error codes are not the count asked for.
  const counts = statedNumbers(answer
    .replace(/\b\d+\s*days?\b/gi, "")
    .replace(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(,\s*\d{4})?/gi, "")
    .replace(/\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}:\d{2}\b|\b20\d{2}\b/g, "")
    // The cache size ("contains 40 entries", "40 rows are cached"), not a claimed match count ("3 rows matched").
    .replace(/\b(contains|covers|holds|of|all|total of)\s+\d+\s+((cached|total)\s+)?(rows|entries|records|groups|users|devices|accounts|sign-ins)\b|\b\d+\s+(cached\s+)?(rows|entries|records)\s+(are cached|in (the|this) cache|total)\b/gi, "")
    .replace(/\b\d{5,}\b/g, "")
    // A product name, not a count.
    .replace(/\b(microsoft|office|m)\s*365\b/gi, ""));
  const statesNone = /\b(no|none)\b/i.test(answer) && [...counts].every(value => value === 0);
  // A day window or a date is not the count asked for: "2 failures in the last 7 days" does not state 7.
  const dated = statedNumbers(answer
    .replace(/\b\d+\s*days?\b/gi, "")
    .replace(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(,\s*\d{4})?/gi, "")
    .replace(/\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}:\d{2}\b|\b20\d{2}\b/g, "")
    // Nor is the size of the cache: "3 users matched. The cache holds 40 rows." does not state 40.
    .replace(/\b(contains|covers|holds)\s+\d+\s+((cached|total)\s+)?(rows|entries|records)\b/gi, ""));
  for (const value of expected.numbers ?? []) if (!dated.has(value) && !(value === 0 && statesNone)) misses.push(`number ${value}`);
  for (const [label, count] of Object.entries(expected.breakdown ?? {})) if (!statesPair(answer, label, count)) misses.push(`pair ${label} ${count}`);
  // Names are compared without diacritics: the fixture's names are unaccented Hungarian ones, and a model that
  // writes "Horváth" for the principal name eva.horvath has named the right user.
  const plain = (text: string) => text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  for (const text of expected.texts ?? []) if (!text.split("|").some(form => plain(answer).includes(plain(form)))) misses.push(`text ${text}`);
  for (const text of expected.absent ?? []) if (plain(answer).includes(plain(text))) misses.push(`extra ${text}`);
  return misses;
}
