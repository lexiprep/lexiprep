import { lemmatize, tokenize } from "@lexiprep/core";
import type { AdaptationTarget } from "../db/schema.js";

/** Refuse the source when more of its content words than this sit outside `known`. */
export const OUTSIDE_KNOWN_CEILING = 0.4;

/** Paragraph-packed chunk size, in words. A chunk already in range is one model call. */
export const CHUNK_MIN_WORDS = 1000;
export const CHUNK_MAX_WORDS = 1500;

/**
 * Share of a chunk's content-word occurrences that may stay new.
 * `lowest` replaces every not-known lemma. `lower` keeps fewer than the first
 * pass; `higher` may keep a few more.
 */
export const KEEP_RATE: Record<AdaptationTarget, number> = {
  approximate: 0.1,
  lower: 0.05,
  higher: 0.15,
  lowest: 0,
};

export type AdaptationStrength = "light" | "plain";

export type LemmaStatus = "known" | "learning" | "ignored" | null;

export interface PreflightWord {
  lemma: string;
  count: number;
  stop: boolean;
  proper: boolean;
  status: LemmaStatus;
}

export interface SourceOutside {
  content: number;
  outside: number;
  /** True when the source is past {@link OUTSIDE_KNOWN_CEILING}. */
  above: boolean;
}

/** Content words whose lemma is not `known`, over all content words. Integer comparison. */
export function sourceOutside(words: PreflightWord[]): SourceOutside {
  let content = 0;
  let outside = 0;
  for (const w of words) {
    if (w.stop || w.proper || w.status === "ignored") continue;
    content += w.count;
    if (w.status !== "known") outside += w.count;
  }
  const above = content > 0 && outside * 100 > content * 40;
  return { content, outside, above };
}

/**
 * High overlap (at least 85% of content words known) uses near-synonyms.
 * Anything lower that still clears the ceiling uses very common substitutes.
 */
export function strengthFor(content: number, outside: number): AdaptationStrength {
  if (content <= 0) return "light";
  const known = content - outside;
  return known * 100 >= content * 85 ? "light" : "plain";
}

/** One token already classified against the book and the user's vocabulary. */
export interface ClassifiedToken {
  word: string;
  lemma: string;
  stop: boolean;
  proper: boolean;
  status: LemmaStatus;
}

export interface ChunkPlan {
  /** Nothing to replace: store the chunk as it is and do not call the model. */
  copyThrough: boolean;
  /** Not-known lemmas the model must change. */
  replace: string[];
  /** Not-known lemmas that fill the keep-budget. */
  keep: string[];
  /** Proper-noun surface forms in the chunk. The model is told to leave them. */
  names: string[];
}

/**
 * Fill about `rate` of the chunk's content-word occurrences with `learning`
 * lemmas first (most frequent in the book first), then the most frequent
 * unmarked lemmas. Every other not-known lemma is replaced. A chunk already
 * inside the budget is copied through.
 */
export function planChunk(
  tokens: ClassifiedToken[],
  bookFreq: ReadonlyMap<string, number>,
  rate: number,
): ChunkPlan {
  const names = [...new Set(tokens.filter((t) => t.proper).map((t) => t.word))].sort();
  const byLemma = new Map<string, { count: number; status: LemmaStatus }>();
  for (const t of tokens) {
    if (t.stop || t.proper || t.status === "ignored") continue;
    const cur = byLemma.get(t.lemma) ?? { count: 0, status: t.status };
    cur.count += 1;
    byLemma.set(t.lemma, cur);
  }
  const occs = [...byLemma.entries()].map(([lemma, v]) => ({ lemma, ...v }));
  const total = occs.reduce((sum, o) => sum + o.count, 0);
  const budget = Math.round(total * rate);
  const notKnown = occs.filter((o) => o.status !== "known");
  const notKnownCount = notKnown.reduce((sum, o) => sum + o.count, 0);
  if (notKnownCount <= budget) {
    return { copyThrough: true, replace: [], keep: notKnown.map((o) => o.lemma), names };
  }

  const sorted = [...notKnown].sort((a, b) => {
    const aLearn = a.status === "learning" ? 0 : 1;
    const bLearn = b.status === "learning" ? 0 : 1;
    if (aLearn !== bLearn) return aLearn - bLearn;
    const aFreq = bookFreq.get(a.lemma) ?? 0;
    const bFreq = bookFreq.get(b.lemma) ?? 0;
    if (aFreq !== bFreq) return bFreq - aFreq;
    return a.lemma < b.lemma ? -1 : a.lemma > b.lemma ? 1 : 0;
  });

  const keep = new Set<string>();
  let kept = 0;
  for (const item of sorted) {
    if (kept + item.count <= budget) {
      keep.add(item.lemma);
      kept += item.count;
      continue;
    }
    // The single most-wanted lemma may itself exceed the budget. Keep that one.
    if (kept === 0 && budget > 0) keep.add(item.lemma);
    break;
  }
  const replace = sorted.filter((o) => !keep.has(o.lemma)).map((o) => o.lemma);
  return { copyThrough: replace.length === 0, replace, keep: [...keep], names };
}

/**
 * Pack a section into paragraph-aligned chunks of about {@link CHUNK_MIN_WORDS}
 * to {@link CHUNK_MAX_WORDS} words. A paragraph longer than the max stays whole.
 */
export function packChunks(text: string): string[] {
  const paragraphs = text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (paragraphs.length === 0) return [];

  const chunks: string[] = [];
  let current: string[] = [];
  let words = 0;
  for (const paragraph of paragraphs) {
    const n = tokenize(paragraph).length;
    if (current.length > 0 && words >= CHUNK_MIN_WORDS && words + n > CHUNK_MAX_WORDS) {
      chunks.push(current.join("\n\n"));
      current = [];
      words = 0;
    }
    current.push(paragraph);
    words += n;
  }
  if (current.length > 0) chunks.push(current.join("\n\n"));
  return chunks;
}

export interface BookSurface {
  lemma: string | null;
  word: string;
  count: number;
  isStopword: boolean;
  properNoun: string | null;
}

/**
 * Classify a chunk's tokens the way the percentage does: stopwords, proper nouns
 * and `ignored` lemmas are not content words. A surface form uses the book's
 * lemma when the book has one, so "known" means the same lemma as triage.
 */
export function classifyChunk(
  text: string,
  language: string,
  book: ReadonlyMap<string, Pick<BookSurface, "lemma" | "isStopword" | "properNoun">>,
  statuses: ReadonlyMap<string, LemmaStatus>,
  stops: ReadonlySet<string>,
): ClassifiedToken[] {
  return tokenize(text).map((word) => {
    const row = book.get(word);
    const lemma = row?.lemma || lemmatize(word, language);
    return {
      word,
      lemma,
      stop: Boolean(row?.isStopword) || stops.has(word),
      proper: row?.properNoun === "confirmed" || row?.properNoun === "likely",
      status: statuses.get(lemma) ?? null,
    };
  });
}

/** Book-wide content-word frequency per lemma, for the keep-budget order. */
export function bookFrequencies(
  rows: BookSurface[],
  statuses: ReadonlyMap<string, LemmaStatus>,
): Map<string, number> {
  const freq = new Map<string, number>();
  for (const row of rows) {
    if (row.isStopword || row.properNoun === "confirmed" || row.properNoun === "likely") continue;
    const lemma = row.lemma ?? row.word;
    if (statuses.get(lemma) === "ignored") continue;
    freq.set(lemma, (freq.get(lemma) ?? 0) + row.count);
  }
  return freq;
}

/** Last paragraph of the previous chunk, capped, so the next call knows what just happened. */
export function passageReminder(previous: string | null): string | null {
  if (!previous) return null;
  const paragraphs = previous
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const last = paragraphs[paragraphs.length - 1] ?? previous.trim();
  if (!last) return null;
  const words = last.split(/\s+/);
  return words.slice(-80).join(" ");
}
