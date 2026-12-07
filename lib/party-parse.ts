// Pure, client-safe party parser: "3 kids and 1 father" -> { adults: 1, children: 3 }.
// No imports. Spec: chat-skip-known-fields task 9.

export interface Party { adults: number; children: number }

const CAP = 20;

const NUM_WORDS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};

const ADULT_SINGULAR = [
  "adult", "father", "dad", "daddy", "mother", "mom", "mum", "mummy", "parent",
  "husband", "wife", "partner", "spouse", "man", "woman", "lady", "guy",
  "grandfather", "grandmother", "grandpa", "grandma", "grandparent", "uncle",
  "aunt", "aunty", "brother", "sister", "friend", "colleague", "person",
  "traveller", "traveler", "senior", "pax",
];
const ADULT_PLURAL = [
  "adults", "fathers", "dads", "mothers", "moms", "mums", "parents", "husbands",
  "wives", "partners", "spouses", "men", "women", "ladies", "guys",
  "grandparents", "uncles", "aunts", "brothers", "sisters", "friends",
  "colleagues", "people", "persons", "travellers", "travelers", "seniors",
];
const CHILD_SINGULAR = ["child", "kid", "son", "daughter", "baby", "infant", "toddler", "boy", "girl"];
const CHILD_PLURAL = ["children", "kids", "sons", "daughters", "babies", "infants", "toddlers", "boys", "girls"];

const KIND = new Map<string, { child: boolean; plural: boolean }>();
for (const w of ADULT_SINGULAR) KIND.set(w, { child: false, plural: false });
for (const w of ADULT_PLURAL) KIND.set(w, { child: false, plural: true });
for (const w of CHILD_SINGULAR) KIND.set(w, { child: true, plural: false });
for (const w of CHILD_PLURAL) KIND.set(w, { child: true, plural: true });
// "pax" is used both ways; unnumbered it is a vague group.
KIND.set("pax", { child: false, plural: true });

const NUM = "\\d{1,2}|" + Object.keys(NUM_WORDS).join("|");
const WORDS = Array.from(KIND.keys()).sort((x, y) => y.length - x.length).join("|");
const ADJ = "(?:little|young|small|elder|older|younger|old|adult|grown[- ]up)";
const GROUP = new RegExp("\\b(?:(" + NUM + ")\\s+(?:" + ADJ + "\\s+)?)?(" + WORDS + ")\\b", "g");
const OF_US = new RegExp("\\b(" + NUM + ")\\s+of\\s+us\\b", "g");

function numberOf(tok: string): number {
  return /^\d+$/.test(tok) ? Number(tok) : NUM_WORDS[tok] ?? 0;
}

function cap(n: number): number {
  return Math.min(CAP, Math.max(0, Math.trunc(n)));
}

/** Parse who is travelling. Needs at least 1 adult, else null. Never counts durations, money or ages. */
export function parseParty(text: string): Party | null {
  if (typeof text !== "string") return null;
  let lower = text.toLowerCase().trim();
  if (lower === "") return null;

  let adults = 0;
  let children = 0;
  let numberedChildren = false;
  let impliedChildren = 0;
  let vague = false;
  let groups = 0;
  let selfCounted = false;

  lower = lower.replace(OF_US, (_m, n: string) => {
    adults += numberOf(n);
    selfCounted = true;
    groups += 1;
    return " ";
  });

  for (const m of lower.matchAll(GROUP)) {
    const kind = KIND.get(m[2]);
    if (!kind) continue;
    groups += 1;
    if (m[1] !== undefined) {
      const n = numberOf(m[1]);
      if (kind.child) { children += n; numberedChildren = true; } else adults += n;
    } else if (!kind.plural) {
      if (kind.child) { children += 1; numberedChildren = true; } else adults += 1;
    } else if (m[2] === "parents" || m[2] === "grandparents") {
      adults += 2;
    } else if (kind.child) {
      impliedChildren = 2;
    } else {
      vague = true;
    }
  }
  if (!numberedChildren) children += impliedChildren;

  // Self: only alongside a counted party word, and not when the group is vague.
  const selfWord = /\b(?:me|myself|i|us)\b/.test(lower)
    || /\b(?:my|our)\s+(?:husband|wife|partner|spouse)\b/.test(lower);
  if (selfWord && !selfCounted && groups > 0 && !(vague && adults === 0)) adults += 1;

  if (adults < 1) {
    // Bare number: "3", "4 people only" is covered by the group rule above.
    const bare = lower.match(/^\s*(\d{1,2})\s*(?:only)?\s*$/);
    if (bare) return build(Number(bare[1]), 0);
    const fam = lower.match(/\bfamily of (\d{1,2})\b/);
    let base = 0;
    if (/\b(?:solo|just me|myself|by myself|alone)\b/.test(lower)) base = 1;
    else if (/\b(?:couple|two of us|honeymoon)\b/.test(lower)) base = 2;
    else if (fam) base = Number(fam[1]);
    else if (/\bfamily\b/.test(lower)) base = 4;
    return build(base, children);
  }
  return build(adults, children);
}

function build(adults: number, children: number): Party | null {
  if (!Number.isFinite(adults) || adults < 1) return null;
  return { adults: cap(adults), children: cap(children) };
}
