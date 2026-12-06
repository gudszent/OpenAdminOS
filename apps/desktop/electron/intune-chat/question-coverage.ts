import { valueMeaning, type CacheSchema } from "./cache-schema.js";

/**
 * Whether an executed count answers the whole question, checked by code
 * before code writes the final answer from it. An exact count only says
 * that SQLite counted the rows the call asked for; a small model that left
 * out a condition ("How many sign-ins succeeded?" counted with no filter)
 * still gets an exact count, of the wrong rows.
 *
 * The check runs in both directions. Every word of the question has to be
 * accounted for: by the question's frame ("how many", "do we have"), by a
 * noun for the counted resource, or by a filter or grouping of the call.
 * And every filter and grouping of the call has to be named in the
 * question, with the operator and the value the wording gives. Anything
 * the check does not recognise (another language, an unknown qualifier, a
 * word for a second resource) leaves the answer to the model: the lists
 * below only decide how often code can answer in one call, never whether a
 * wrong count is stated.
 */
export interface KnownTerm {
  /** The term as the question words it, and where it starts. */
  text: string;
  start: number;
  /**
   * The words of the question the term accounts for, as [start, end)
   * character spans. Only the term's own words: a term that reaches over
   * other words ("which users ... signed in") does not account for them.
   */
  spans: ReadonlyArray<readonly [number, number]>;
  resource: string;
  /** The exact filter the term means, when its value does not depend on the question. */
  where?: Readonly<Record<string, unknown>>;
  /** The fields the term's filter is on, when its value comes from the question. */
  fields: readonly string[];
  /** The field the term groups by. */
  group?: string;
  /** The term and its filter in words, for the note to the model. */
  filter: string;
  /**
   * The term stands for the rows themselves ("managed identities" are
   * service principals), so it can name what is counted. A term for a
   * property of rows cannot: "locked accounts" in the sign-in log are
   * events, and two lockouts of one account are not two accounts.
   */
  rows?: boolean;
  /**
   * Why the term decides nothing here: it is negated with no single
   * complement, or its filter is a search hint and not a definition
   * ("password reset" as activity names containing "password").
   */
  undecided?: string;
}

export interface CoverageInput {
  question: string;
  resource: string;
  /** The call's where map, as the model wrote it. */
  where: unknown;
  groupBy: readonly string[];
  schema?: CacheSchema;
  /** Every known term the question contains, for any resource. */
  terms: readonly KnownTerm[];
  /** The question's day window ("in the last 30 days", "not synced for 90 days"). */
  window?: { kind: "recent" | "idle"; days: number; start: number; end: number; fields: readonly string[]; words: readonly string[] };
}

export type Coverage =
  /**
   * `plain`: the call groups by a field the question does not ask about. The
   * total is the same count either way, so it is the answer and the groups
   * are left out.
   */
  | {
    covered: true;
    rank?: "most" | "fewest";
    plain?: true;
    /**
     * Filters of the call the question has no words for, while every word
     * of the question is accounted for without them: the question's count
     * is the call without these fields. A small model adds such filters on
     * a wide schema ("did not come from Budapest" counted among the failed
     * sign-ins only).
     */
    drop?: string[];
    /**
     * A value the question gives with no field name, and the other text
     * fields that may hold it too ("Budapest" as a city and as a state).
     * The caller counts with each of them and answers only when none holds
     * the value, or the count is the same either way.
     */
    sameAs?: Array<{ field: string; other: string; value: string }>;
  }
  /** `unasked`: filters of the call the question has no words for, known even when other words are not accounted for. */
  | { covered: false; reason: string; note?: string; unasked?: string[] };

interface Token { text: string; start: number; end: number; used: boolean; /** Written in capitals in a question that is not: a code such as "IN" or "US", never a frame word. */ code: boolean }
interface Condition { field: string; op: string; operand: unknown; anchored: boolean }

/**
 * What a question calls the rows of a resource. Whole phrases, so a word
 * that is only part of a name ("settings" in settings catalog policies) is
 * not taken for the rows themselves. A resource with no entry is never
 * answered by code. `needs` is a marker a bare noun must come with: plain
 * "devices" are Intune devices.
 */
const RESOURCE_NOUNS: Readonly<Record<string, { noun: RegExp; needs?: RegExp; words?: RegExp }>> = {
  managedDevices: { noun: /\b(?:intune[- ])?(?:managed[- ]|enrolled[- ])?devices?\b/gi, words: /\b(?:intune|managed|enrolled)\b/gi },
  entraDevices: { noun: /\b(?:entra(?: id)?[- ]|azure ad[- ]|directory[- ])?devices?\b/gi, needs: /\b(?:entra|azure ad|aad)\b/i, words: /\b(?:entra(?: id)?|azure ad|aad)\b/gi },
  users: { noun: /\b(?:user accounts?|users?|accounts?|people)\b/gi },
  groups: { noun: /\bgroups?\b/gi },
  signIns: { noun: /\b(?:sign[- ]?ins?|log[- ]?ins?|log[- ]?ons?)(?: logs?| events?| attempts?)?\b/gi },
  directoryAudits: { noun: /\b(?:directory )?audit(?: log)?(?: events?| entries| records| logs?)\b/gi },
  conditionalAccessPolicies: { noun: /\bconditional access polic(?:y|ies)\b/gi },
  deviceCompliancePolicies: { noun: /\bcompliance polic(?:y|ies)\b/gi },
  configurationPolicies: { noun: /\b(?:settings catalog|configuration) (?:polic(?:y|ies)|profiles?)\b/gi },
  detectedApps: { noun: /\b(?:detected|discovered) (?:apps?|applications?)\b/gi },
  applications: { noun: /\bapp(?:lication)? registrations?\b/gi },
  servicePrincipals: { noun: /\bservice principals?\b/gi },
  securityAlerts: { noun: /\b(?:security |defender )?alerts?\b/gi },
  securityIncidents: { noun: /\b(?:security |defender )?incidents?\b/gi },
  secureScoreControlProfiles: { noun: /\bsecure score (?:improvement )?(?:actions?|controls?)\b/gi },
  directoryRoles: { noun: /\bdirectory roles?\b/gi },
};

/**
 * The frame of a count question: function words and the verbs that only
 * link ("came from", "are there"). Closed classes, so the list does not
 * grow with the tenant's vocabulary. Negations, quantifiers and numbers
 * are not here: a filter has to account for them.
 */
const FRAME = new Set([
  "how", "many", "what", "what's", "whats", "is", "are", "was", "were", "be", "been", "the", "a", "an", "of", "do", "does", "did",
  // "We" and "our" are the tenant. "My", "them", "those" point at a person or an earlier answer, and "us" is also a
  // country: none of them is frame.
  // "By" is not here either: it asks for a split ("sign-ins by tenant") unless it follows a participle ("owned by").
  "we", "our", "have", "has", "had", "there", "in", "on", "at", "to", "for", "from", "with", "as",
  "that", "which", "who", "show", "give", "tell", "count", "counts", "number", "total",
  "tenant", "organization", "organisation", "currently", "now", "right", "cached", "come", "came", "coming", "exist", "exists",
  "happened", "occurred", "recorded", "made", "saw", "because", "still", "got", "get", "please", "can", "could",
]);

const NEGATIONS = new Set(["not", "no", "never", "without", "non", "none", "except", "excluding"]);
const MOST = new Set(["most", "highest", "largest", "biggest", "top"]);
const FEWEST = new Set(["fewest", "least", "lowest", "smallest"]);
const GROUP_CUES = new Set(["per", "each", "every", "breakdown", "break", "broken", "down", "split", "across", "by"]);
/** How many other fields a value with no field name is looked up in before the check gives up. */
const SAME_VALUE_FIELDS = 30;
const VAGUE_VALUES = new Set(["other", "others", "none", "unknown", "default", "all", "any", "general", "normal", "standard"]);
const ANTONYMS: Readonly<Record<string, string>> = { disabled: "enabled", inactive: "active" };
/** Words of a field path that name no property of their own. */
const GENERIC_PATH_WORDS = new Set(["is", "has", "display", "name", "type", "date", "time", "detail", "details", "used", "id"]);

/** Number comparisons in words, before the number ("more than 10") or after it ("10 or more"). */
const COMPARATORS_BEFORE: ReadonlyArray<[RegExp, string]> = [
  [/\b(?:more than|over|above|greater than|exceeding)\s*$/i, "gt"],
  [/\b(?:at least|no fewer than|no less than|a minimum of)\s*$/i, "gte"],
  [/\b(?:less than|fewer than|under|below)\s*$/i, "lt"],
  [/\b(?:at most|no more than|up to|a maximum of)\s*$/i, "lte"],
  [/\bexactly\s*$/i, "eq"],
];
const COMPARATORS_AFTER: ReadonlyArray<[RegExp, string]> = [
  [/^\s*(?:or more|or above|or greater)\b/i, "gte"],
  [/^\s*(?:or fewer|or less|or below)\b/i, "lte"],
];

/** Whether a question names a resource's rows by one of its nouns ("sign-ins", "users"); false for a resource with none. */
export function questionNamesResource(question: string, resource: string): boolean {
  const noun = RESOURCE_NOUNS[resource]?.noun;
  return noun ? new RegExp(noun.source, noun.flags.replace("g", "")).test(question) : false;
}

export function questionCoverage(input: CoverageInput): Coverage {
  const { question, resource } = input;
  const decline = (reason: string, note?: string): Coverage => ({ covered: false, reason, ...(note ? { note } : {}) });
  // Two questions, or one with several parts, need more than this one count.
  if (/\?\s*\S/.test(question) || /\b(and|or|versus|vs|compared?|also|plus)\b|[,;]/i.test(question)) return decline("the question has several parts");
  // A comparison or an amount written as a symbol is not read here ("> 10", "10+", "50%").
  if (/[<>=≥≤≠+%*]|(?:^|[^\p{L}\p{N}])[-−]\d/u.test(question)) return decline("the question uses a symbol this check does not read");
  const nouns = RESOURCE_NOUNS[resource];
  if (!nouns) return decline(`no nouns are known for ${resource}`);
  const conditions = readConditions(input.where);
  if (!conditions) return decline("the where map has a form this check does not read");
  if (input.groupBy.length > 1) return decline("several groupBy fields are counted one by one, not in combination");

  const shouted = question === question.toUpperCase();
  // All in capitals, a code ("IN") cannot be told from a word ("in").
  if (shouted && /\p{L}/u.test(question)) return decline("the question is all in capitals");
  const tokens: Token[] = [...question.matchAll(/[\p{L}\p{N}]+(?:['’]\p{L}+)?/gu)].map(match => ({
    text: match[0].toLowerCase().replace("’", "'"), start: match.index, end: match.index + match[0].length, used: false,
    code: !shouted && match[0].length >= 2 && match[0] === match[0].toUpperCase() && /\p{L}/u.test(match[0]),
  }));
  const within = (start: number, end: number) => tokens.filter(token => token.start >= start && token.end <= end);
  const useSpan = (start: number, end: number) => { for (const token of within(start, end)) token.used = true; };
  // Once a filter or grouping is tied to the question, the other words of its field path are its own too ("ownership type").
  const usePathWords = (field: string) => { for (const token of tokens) if (!token.used && pathWords(field, true, true).some(word => alike(token.text, word))) token.used = true; };

  // "List all sign-ins", "Show me all ...": a listing verb at the start asks for the matching rows, which the call's
  // count and table are. Only there: "all" elsewhere may qualify something else.
  const listing = /^\s*(?:please\s+)?(?:list|show(?:\s+me)?|display|give\s+me)(?:\s+all(?:\s+of)?)?\b/i.exec(question);
  if (listing) useSpan(0, listing[0].length);

  // What is counted: a noun for the call's resource has to be in the question.
  let named = false;
  let mentions = 0;
  const nounSpans: Array<[number, number]> = [];
  for (const match of question.matchAll(nouns.noun)) { named = true; mentions += 1; nounSpans.push([match.index, match.index + match[0].length]); useSpan(match.index, match.index + match[0].length); }
  // The noun twice is two roles ("groups that have groups"): the second one is a condition, not the rows counted.
  if (mentions > 1) return decline(`the question names ${resource} twice`);
  // A term can name the rows too, when it stands for rows: "managed identities" are service principals.
  named ||= input.terms.some(term => term.resource === resource && term.rows === true && !term.undecided);
  if (!named) return decline(`the question does not name ${resource}`);
  if (nouns.needs && !nouns.needs.test(question) && !input.terms.some(term => term.resource === resource)) return decline(`a bare noun is not taken for ${resource}`);
  // Words that only describe the resource ("managed", "Intune") do so next to its noun; "managed by Intune" is a
  // condition on who manages the device.
  for (const match of question.matchAll(nouns.words ?? /$^/g)) {
    if (/^\s+by\b/i.test(question.slice(match.index + match[0].length)) || /\bby\s+$/i.test(question.slice(0, match.index))) continue;
    useSpan(match.index, match.index + match[0].length);
  }
  // "Users that have guests" relates two kinds of rows; a count of one kind is not that.
  for (const term of input.terms) {
    if (term.rows && /\b(?:have|has|had|with|without)\s+(?:a\s+|an\s+|any\s+|the\s+|no\s+)?$/i.test(question.slice(0, term.start))) return decline(`"${term.text}" is what the counted rows have, not the rows`);
  }

  // Terms whose filter the host knows: the call has to carry exactly that filter.
  let groupAnchor: number | undefined;
  let groupTerm = false;
  const expected = new Map<string, unknown[]>();
  for (const term of input.terms) {
    if (!term.where && !term.fields.length && !term.group) continue;
    // A negated term with no single complement, or a term whose filter is only a search hint: nothing is decided.
    if (term.undecided) return decline(`"${term.text}" ${term.undecided}`);
    if (term.resource !== resource) return decline(`"${term.text}" is a filter on ${term.resource}`);
    for (const [field, value] of Object.entries(term.where ?? {})) expected.set(field, [...(expected.get(field) ?? []), value]);
    for (const field of term.fields) {
      if (term.where && field in term.where) continue;
      if (!conditions.some(condition => condition.field === field)) return decline(`no filter on ${field}`, `The question says "${term.text}" and this count has no filter for it. ${term.filter}.`);
    }
    if (term.group) {
      if (input.groupBy.length !== 1 || input.groupBy[0] !== term.group) return decline(`not grouped by ${term.group}`, `The question says "${term.text}" and this count is not grouped by ${term.group}. ${term.filter}.`);
      groupAnchor = Math.min(groupAnchor ?? term.start, term.start);
      groupTerm = true;
    }
    for (const [start, end] of term.spans) useSpan(start, end);
  }
  for (const [field, values] of expected) {
    // The narrower reading wins: "failed because of a wrong password" is the one error code, not every failure.
    const exact = values.filter(value => value === null || typeof value !== "object");
    const wanted = exact.length ? exact : values;
    const actual = conditions.filter(condition => condition.field === field);
    const canonical = canonicalConditions(actual);
    if (new Set(wanted.map(value => canonicalConditions(readConditions({ [field]: value }) ?? []))).size !== 1 || canonical !== canonicalConditions(readConditions({ [field]: wanted[0] }) ?? [])) {
      // The term whose filter is wanted: of "failed because of a wrong password", the wrong password.
      const term = input.terms.find(entry => entry.where && field in entry.where && entry.where[field] === wanted[0]) ?? input.terms.find(entry => entry.where && field in entry.where)!;
      // Said to the model only when the filter is missing: a different filter may be the model's reading of wording
      // this check does not know, and a note then talked the 4B out of a right count ("non-guest" as userType Member).
      return decline(`the filter on ${field} is not the one the question's wording means`, actual.length ? undefined : `The question says "${term.text}". ${term.filter}. This count has no filter for it.`);
    }
    for (const condition of actual) condition.anchored = true;
  }

  // The day window: the same kind, the same number of days, on a date field the question's verb means.
  const windows = conditions.filter(condition => condition.op === "withinLastDays" || condition.op === "olderThanDays");
  if (windows.length > 1) return decline("several day windows");
  if (windows.length) {
    const condition = windows[0]!;
    const window = input.window;
    if (!window) return decline(`the question names no period for ${condition.field}`);
    // "Enrolled for the last 7 days" is a duration (at least that long ago), not an event within the period.
    if (window.kind === "recent" && /\bfor(?:\s+the)?\s*$/i.test(question.slice(0, window.start))) return decline("a duration, not a recent period");
    if ((window.kind === "recent") !== (condition.op === "withinLastDays") || window.days !== condition.operand) return decline(`the period on ${condition.field} is not the question's`);
    if (!window.fields.includes(condition.field)) return decline(`${condition.field} is not the date the question's period is about`);
    condition.anchored = true;
    useSpan(window.start, window.end);
    // The verb of the period only, next to it ("signed in within the last 7 days"): the same word elsewhere is a
    // condition of its own ("inactive users signed in ...").
    const first = tokens.findIndex(token => token.start >= window.start);
    tokens.forEach((token, index) => { if (window.words.includes(token.text) && index >= first - 3 && token.end <= window.end) token.used = true; });
    usePathWords(condition.field);
  }

  const fieldOf = (path: string) => input.schema?.fields.find(field => field.path === path);
  // Filters the question has no word for. They are not the question's: if its words are all accounted for
  // without them, the count without them is the answer. A filter the wording contradicts is a decline instead.
  const unasked = new Set<string>();
  const sameAs: Array<{ field: string; other: string; value: string }> = [];
  for (const condition of conditions) {
    if (condition.anchored) continue;
    const { field, op, operand } = condition;
    if (typeof operand === "boolean" && (op === "eq" || op === "neq")) {
      // A yes/no field is named by its state word ("encrypted", "enabled"), and the wording gives the value.
      const state = pathWords(field, false).at(-1);
      const index = state === undefined ? -1 : tokens.findIndex(token => !token.used && (alike(token.text, state) || alike(positive(token.text), state) || ANTONYMS[token.text] === state));
      if (index < 0) { unasked.add(field); continue; }
      const token = tokens[index]!;
      const negators = negatorsBefore(tokens, index);
      // "Unmanaged" and "disabled" carry their own negation.
      const negations = negators.length + (alike(token.text, state!) ? 0 : 1);
      const wanted = negations % 2 === 0;
      if ((op === "eq" ? operand : !operand) !== wanted) return decline(`${field} is filtered to the opposite of what the question says`);
      token.used = true;
      for (const negator of negators) negator.used = true;
      usePathWords(field);
      condition.anchored = true;
      continue;
    }
    if (typeof operand === "string" && (op === "eq" || op === "neq" || op === "contains" || op === "startsWith")) {
      // A value the schema lists for the field is a category: the question may word it its own way ("non-compliant",
      // "at risk", the meaning the schema gives). Any other text is a literal and has to stand in the question as
      // written, since the store compares it exactly: "Agent." is not "Agent", "Pari" is not "Paris".
      const category = (op === "eq" || op === "neq") && (input.schema === undefined || Boolean(fieldOf(field)?.values?.some(value => typeof value === "string" && value.toLowerCase() === operand.toLowerCase())));
      const span = category
        ? findValue(tokens, operand) ?? findValue(tokens, valueMeaning(field, operand) ?? "")
        : findLiteral(question, tokens, operand);
      if (!span) { unasked.add(field); continue; }
      // A value that is a word of ordinary speech ("other alerts", "no devices") is that value only next to its field's name.
      if (VAGUE_VALUES.has(operand.toLowerCase()) && !tokens.some(token => pathWords(field, false).some(word => alike(token.text, word)))) return decline(`${JSON.stringify(operand)} is an ordinary word and the question does not name ${field}`);
      // The store folds the case of ASCII letters only: another letter has to be written as the question writes it.
      if (/[^\x00-\x7f]/.test(operand) && !question.includes(operand)) return decline(`${JSON.stringify(operand)} differs in case from the question outside ASCII`);
      // "From York" is the value York: a part-of-text match also counts New York. Only a known term may ask for one
      // (a publisher has several spellings).
      const termField = input.terms.some(term => term.resource === resource && term.fields.includes(field));
      if ((op === "contains" || op === "startsWith") && !termField) return decline(`${field} matches part of a value where the question gives the value`);
      // The question gives the value and not the field: any other text field may hold it too (the city and the
      // state of one name, the app signed in to and the API it called). The schema lists values only for fields
      // with few of them, so the caller counts: it answers only when no other field holds the value, or the count
      // is the same either way.
      const named = termField || tokens.some(token => pathWords(field, false).some(word => alike(token.text, word)));
      if (!named && input.schema) {
        const others = input.schema.fields.filter(entry => entry.path !== field && entry.filled > 0 && entry.types.includes("text") && !/id$/i.test(entry.path)
          && (entry.values === undefined || entry.values.some(value => typeof value === "string" && value.toLowerCase() === operand.toLowerCase())));
        if (others.length > SAME_VALUE_FIELDS) return decline(`too many fields could hold ${JSON.stringify(operand)} to check`);
        for (const entry of others) sameAs.push({ field, other: entry.path, value: operand });
      }
      const negators = negatorsBefore(tokens, span[0]);
      if ((op === "neq") !== (negators.length % 2 === 1)) return decline(`${field} ${op === "neq" ? "excludes a value the question does not exclude" : "matches a value the question excludes"}`);
      for (let index = span[0]; index <= span[1]; index += 1) tokens[index]!.used = true;
      for (const negator of negators) negator.used = true;
      usePathWords(field);
      condition.anchored = true;
      continue;
    }
    if (typeof operand === "number" && ["eq", "neq", "gt", "gte", "lt", "lte"].includes(op)) {
      // A number is the question's number, compared the way the wording compares it, on a field the question names.
      const index = tokens.findIndex(token => !token.used && token.text === String(operand));
      if (index < 0) { unasked.add(field); continue; }
      if (op === "neq") return decline(`the filter on ${field} is not one this check reads`);
      const token = tokens[index]!;
      const before = COMPARATORS_BEFORE.find(([pattern]) => pattern.test(question.slice(0, token.start)));
      const after = COMPARATORS_AFTER.find(([pattern]) => pattern.test(question.slice(token.end)));
      if ((before?.[1] ?? after?.[1] ?? "eq") !== op) return decline(`${field} is compared differently from the question`);
      if (!tokens.some(entry => pathWords(field, true).some(word => alike(entry.text, word)))) return decline(`the question does not name ${field}`);
      token.used = true;
      const phrase = before ? before[0].exec(question.slice(0, token.start)) : after ? after[0].exec(question.slice(token.end)) : null;
      if (phrase) useSpan(before ? token.start - phrase[0].length : token.end, before ? token.start : token.end + phrase[0].length);
      usePathWords(field);
      condition.anchored = true;
      continue;
    }
    // An empty-text or no-value test the question has no word for is the same kind of addition.
    if ((op === "neq" || op === "null" || op === "eq") && (operand === "" || operand === null)) { unasked.add(field); continue; }
    return decline(`the filter on ${field} is not one this check reads`);
  }
  // A field filtered twice, once as asked and once not, is not taken apart.
  if ([...unasked].some(field => conditions.some(condition => condition.field === field && condition.anchored))) return decline("a field is filtered both as asked and otherwise");

  // A grouped count: the question asks for a split or a ranking, and names the field it is by.
  let rank: "most" | "fewest" | undefined;
  let plain = false;
  // "By" after a participle is not a split ("owned by the company", "blocked by a policy").
  tokens.forEach((token, index) => { if (!token.used && token.text === "by" && /ed$/.test(tokens[index - 1]?.text ?? "")) token.used = true; });
  // Words a filter already took ("at least 30 days") rank nothing.
  const asksSplit = tokens.some(token => !token.used && (MOST.has(token.text) || FEWEST.has(token.text) || (GROUP_CUES.has(token.text) && token.text !== "down")));
  if (input.groupBy.length && groupAnchor === undefined && !asksSplit) {
    // A small model often adds groupBy to a plain count. The question asks for no split, so the total stands alone.
    plain = true;
  } else if (input.groupBy.length) {
    const field = input.groupBy[0]!;
    if (groupAnchor === undefined) {
      // "Users of each type" is userType: a general word ("type", "name") names the field only when no other
      // field of the resource ends in it.
      const last = pathWords(field, false, true).at(-1);
      const only = last !== undefined && GENERIC_PATH_WORDS.has(last) && input.schema !== undefined
        && input.schema.fields.filter(entry => pathWords(entry.path, false, true).at(-1) === last).length === 1;
      const anchor = tokens.find(token => !token.used && pathWords(field, false).some(word => alike(token.text, word)))
        ?? (only ? tokens.find(token => !token.used && alike(token.text, last!)) : undefined);
      if (!anchor) return decline(`the question does not name ${field} to group by`);
      groupAnchor = anchor.start;
      usePathWords(field);
    }
    const most = tokens.filter(token => !token.used && MOST.has(token.text));
    const fewest = tokens.filter(token => !token.used && FEWEST.has(token.text));
    const cues = tokens.filter(token => GROUP_CUES.has(token.text));
    // Two splits ("per app per tenant") are combinations, which one grouped field does not give.
    if (cues.filter(token => !token.used && ["per", "each", "every", "by", "across"].includes(token.text)).length > 1) return decline("the question asks for more than one split");
    // "How many apps had sign-ins?" counts the groups, not the rows in them.
    const counted = tokens.find(token => token.code || !FRAME.has(token.text));
    if (counted && groupAnchor !== undefined && counted.start >= groupAnchor && counted.start < groupAnchor + 1 + counted.text.length && /^\s*(how many|count|what is the (number|count) of|number of)\b/i.test(question)) return decline("the question counts the groups themselves");
    const split = cues.some(token => !token.used || token.text !== "by");
    if (!most.length && !fewest.length && !split && !groupTerm) return decline("the question asks for no split");
    if (most.length && fewest.length) return decline("the question asks for both ends");
    const ranked = most[0] ?? fewest[0];
    if (ranked) {
      // "Most recent" is a sort; the largest group of a number field is its extreme value, not a group size.
      if (/^\s*recent/i.test(question.slice(ranked.end))) return decline("a most recent row is a sort, not a group");
      if (fieldOf(field)?.types.includes("number")) return decline(`${field} is a number: its largest value is not its largest group`);
      if (groupAnchor > ranked.start) return decline("the ranking is not of the grouped field");
      rank = most.length ? "most" : "fewest";
    }
    for (const token of [...most, ...fewest, ...cues]) token.used = true;
  }

  // "In the tenant" is where everything is; "from our tenant" or "by tenant" is a condition or a split.
  tokens.forEach((token, index) => {
    if (["tenant", "organization", "organisation"].includes(token.text) && !(tokens[index - 2]?.text === "in" && ["the", "our", "this"].includes(tokens[index - 1]?.text ?? ""))) token.code = true;
  });
  // "How many groups of users" counts something the rows are part of, whatever the first word was taken for.
  const head = tokens.find(token => token.code || !FRAME.has(token.text));
  if (head && !nounSpans.some(([start, end]) => head.start >= start && head.end <= end) && /^\s+of\b/i.test(question.slice(head.end))) return decline("the question counts what the rows belong to");
  const unexplained = tokens.filter(token => !token.used && (token.code || !FRAME.has(token.text))).map(token => token.text);
  if (unexplained.length) return { covered: false, reason: unasked.size ? `not accounted for: ${unexplained.join(", ")}; no words for the filter on ${[...unasked].join(", ")}` : `not accounted for: ${unexplained.join(", ")}`, ...(unasked.size ? { unasked: [...unasked] } : {}) };
  return { covered: true, ...(rank ? { rank } : {}), ...(plain ? { plain: true as const } : {}), ...(unasked.size ? { drop: [...unasked] } : {}), ...(sameAs.length ? { sameAs } : {}) };
}

/** The where map as single conditions; undefined for a form that is not read (nested maps, lists of values). */
function readConditions(where: unknown): Condition[] | undefined {
  if (where === undefined || where === null) return [];
  if (typeof where !== "object" || Array.isArray(where)) return undefined;
  const conditions: Condition[] = [];
  for (const [field, value] of Object.entries(where)) {
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") { conditions.push({ field, op: value === null ? "null" : "eq", operand: value, anchored: false }); continue; }
    if (typeof value !== "object" || Array.isArray(value)) return undefined;
    const entries = Object.entries(value);
    if (!entries.length) return undefined;
    for (const [op, operand] of entries) {
      if (!["eq", "neq", "contains", "startsWith", "gt", "gte", "lt", "lte", "withinLastDays", "olderThanDays"].includes(op)) return undefined;
      conditions.push({ field, op, operand, anchored: false });
    }
  }
  return conditions;
}

function canonicalConditions(conditions: readonly Condition[]): string {
  return JSON.stringify(conditions.map(({ op, operand }) => [op, typeof operand === "string" ? operand.toLowerCase() : operand]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
}

/**
 * The words of a field path ("deviceDetail.isManaged": device, managed);
 * with `all`, every segment, else the last one. Words that name no
 * property of their own ("type", "name") only count with `generic`.
 */
function pathWords(path: string, all: boolean, generic = false): string[] {
  const segments = all ? path.split(".") : [path.slice(path.lastIndexOf(".") + 1)];
  return segments.flatMap(segment => segment.replace(/^@odata\./, "").split(/(?<=[a-z0-9])(?=[A-Z])|[^A-Za-z0-9]+/).map(word => word.toLowerCase())).filter(word => word.length > 1 && (generic ? word !== "is" && word !== "has" : !GENERIC_PATH_WORDS.has(word)));
}

/** A word without its negative prefix ("unmanaged": managed); the word itself when it has none. */
function positive(word: string): string {
  const match = /^(?:un|non|dis|in)(?=.{4})/.exec(word);
  return match ? word.slice(match[0].length) : word;
}

function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

const ENDINGS = ["ership", "ation", "ment", "ship", "ance", "ence", "ion", "ing", "ant", "ent", "ed", "er", "ly"];

/** A word without one ending ("encrypted", "encryption": encrypt; "owner", "ownership": own). */
function root(word: string): string {
  const base = stem(word);
  const ending = ENDINGS.find(candidate => base.endsWith(candidate) && base.length - candidate.length >= 3);
  return ending ? base.slice(0, -ending.length) : base;
}

/**
 * The same word in another form: a plural, or the same root with another
 * ending ("encrypted", "encryption"). Two words that only look alike
 * ("county", "country") are not the same word.
 */
function alike(a: string, b: string): boolean {
  return stem(a) === stem(b) || root(a) === root(b);
}

/** Negations just before a token ("are not encrypted", "did not come from"), nearest first, unused ones only. */
function negatorsBefore(tokens: readonly Token[], index: number): Token[] {
  // Only across frame words ("did not come from"): past another word the negation belongs to that word ("not in
  // Sales are enabled" does not negate "enabled").
  const found: Token[] = [];
  for (let at = index - 1; at >= Math.max(0, index - 4); at -= 1) {
    const token = tokens[at]!;
    if (!token.used && (NEGATIONS.has(token.text) || token.text.endsWith("n't"))) { found.push(token); continue; }
    if (token.used || token.code || !FRAME.has(token.text)) break;
  }
  return found;
}

/**
 * Where a literal stands in the question exactly as written (case aside),
 * as token indexes. It has to begin and end at a word boundary, and a
 * literal that begins or ends with punctuation is not looked for: at the
 * end of a sentence "Agent." cannot be told from "Agent".
 */
function findLiteral(question: string, tokens: readonly Token[], value: string): [number, number] | undefined {
  if (!value || !/^[\p{L}\p{N}]/u.test(value) || !/[\p{L}\p{N}]$/u.test(value)) return undefined;
  const text = question.toLowerCase();
  const wanted = value.toLowerCase();
  for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + 1)) {
    const end = at + wanted.length;
    if (/[\p{L}\p{N}]/u.test(text[at - 1] ?? "") || /[\p{L}\p{N}]/u.test(text[end] ?? "")) continue;
    const inside = tokens.map((token, index) => ({ token, index })).filter(({ token }) => token.start >= at && token.end <= end);
    // (A frame word is not a value: "are there" does not say the department "There".)
    if (inside.length && inside.every(({ token }) => !token.used) && inside.some(({ token }) => token.code || !FRAME.has(token.text))) return [inside[0]!.index, inside.at(-1)!.index];
  }
  return undefined;
}

/**
 * Where a value stands in the question, as token indexes: its own words in
 * a row ("Microsoft Teams"), allowing a plural, or its letters across
 * hyphenated words ("non-compliant" for noncompliant). A value that is
 * only part of a longer word is not found.
 */
function findValue(tokens: readonly Token[], value: string): [number, number] | undefined {
  const words = value.split(/(?<=[a-z0-9])(?=[A-Z])|[^\p{L}\p{N}]+/u).map(word => word.toLowerCase()).filter(Boolean);
  if (!words.length) return undefined;
  const joined = words.join("");
  for (let start = 0; start < tokens.length; start += 1) {
    if (tokens[start]!.used) continue;
    if (words.every((word, offset) => { const token = tokens[start + offset]; return token && !token.used && stem(token.text) === stem(word); })
      && words.some((_, offset) => { const token = tokens[start + offset]!; return token.code || !FRAME.has(token.text); })) return [start, start + words.length - 1];
    let text = "";
    for (let end = start; end < tokens.length && !tokens[end]!.used && text.length < joined.length; end += 1) {
      text += tokens[end]!.text;
      if ((text === joined || stem(text) === stem(joined)) && tokens.slice(start, end + 1).some(token => token.code || !FRAME.has(token.text))) return [start, end];
    }
  }
  return undefined;
}
