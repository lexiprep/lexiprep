import { readEpub, tokenize } from "@lexiprep/core";
import { and, asc, eq } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  adaptationChunks,
  adaptationSections,
  adaptationWords,
  bookAdaptations,
  bookWords,
  books,
  userWords,
  type AdaptationTarget,
  type BookAdaptation,
} from "../db/schema.js";
import { env } from "../env.js";
import { loadBookFile } from "../storage/bookFiles.js";
import { isPdf, baseLanguage, stopwordsFor } from "../queue/processBook.js";
import { getBoss, ADAPTATION_QUEUE } from "../queue/boss.js";
import { type AdaptationJob } from "../queue/processAdaptation.js";
import { consume, refund } from "../usage/service.js";
import { retryAfterSeconds } from "../usage/guard.js";
import { BOOK_ADAPTATION_SLUG } from "../usage/features.js";
import { sourceOutside, strengthFor, type LemmaStatus } from "./plan.js";
import { adaptationFilename, buildAdaptationEpub } from "./epub.js";

const ADAPTATION_LANGUAGES = new Set(["en", "es", "ro"]);
const INSERT_CHUNK = 1000;

export class AdaptationRejected extends Error {
  readonly slug?: string;
  readonly retryAfter?: number;

  constructor(
    readonly statusCode: number,
    message: string,
    extra: { slug?: string; retryAfter?: number } = {},
  ) {
    super(message);
    this.name = "AdaptationRejected";
    this.slug = extra.slug;
    this.retryAfter = extra.retryAfter;
  }
}

export interface AdaptationWordView {
  lemma: string;
  count: number;
  status: LemmaStatus;
}

export interface AdaptationView {
  status: BookAdaptation["status"] | null;
  target: AdaptationTarget | null;
  error: string | null;
  /** Share of adapted content words whose lemma is not `known`. Null until done. */
  outsideKnownRatio: number | null;
  sections: { order: number; title: string | null; text: string }[];
  /** Content lemmas that are not `known`, most frequent first. */
  words: AdaptationWordView[];
}

const EMPTY_VIEW: AdaptationView = {
  status: null,
  target: null,
  error: null,
  outsideKnownRatio: null,
  sections: [],
  words: [],
};

function isTarget(v: unknown): v is AdaptationTarget {
  return v === "approximate" || v === "lower" || v === "higher" || v === "lowest";
}

async function ownedBook(userId: string, bookId: string) {
  const [book] = await db
    .select()
    .from(books)
    .where(and(eq(books.id, bookId), eq(books.userId, userId)))
    .limit(1);
  return book ?? null;
}

/** Live share, from the current `user_words`, of adapted content words outside `known`. */
export async function adaptationView(userId: string, bookId: string): Promise<AdaptationView | null> {
  const book = await ownedBook(userId, bookId);
  if (!book) return null;
  const [adaptation] = await db
    .select()
    .from(bookAdaptations)
    .where(eq(bookAdaptations.bookId, bookId))
    .limit(1);
  if (!adaptation) return EMPTY_VIEW;

  const view: AdaptationView = {
    status: adaptation.status as AdaptationView["status"],
    target: adaptation.target as AdaptationTarget,
    error: adaptation.error,
    outsideKnownRatio: null,
    sections: [],
    words: [],
  };
  if (adaptation.status !== "done") return view;

  const sections = await db
    .select({
      order: adaptationSections.order,
      title: adaptationSections.title,
      text: adaptationSections.text,
    })
    .from(adaptationSections)
    .where(eq(adaptationSections.adaptationId, adaptation.id))
    .orderBy(asc(adaptationSections.order));
  view.sections = sections;

  const rows = await db
    .select({
      lemma: adaptationWords.lemma,
      word: adaptationWords.word,
      count: adaptationWords.count,
      isStopword: adaptationWords.isStopword,
      properNoun: adaptationWords.properNoun,
    })
    .from(adaptationWords)
    .where(eq(adaptationWords.adaptationId, adaptation.id));
  const statuses = await statusMap(userId, book.language);
  let content = 0;
  let outside = 0;
  const grouped = new Map<string, { count: number; status: LemmaStatus }>();
  for (const row of rows) {
    if (row.isStopword || row.properNoun) continue;
    const lemma = row.lemma ?? row.word;
    const status = statuses.get(lemma) ?? null;
    if (status === "ignored") continue;
    content += row.count;
    if (status !== "known") {
      outside += row.count;
      const cur = grouped.get(lemma) ?? { count: 0, status };
      cur.count += row.count;
      grouped.set(lemma, cur);
    }
  }
  view.outsideKnownRatio = content === 0 ? 0 : outside / content;
  view.words = [...grouped.entries()]
    .map(([lemma, v]) => ({ lemma, count: v.count, status: v.status }))
    .sort((a, b) => b.count - a.count || (a.lemma < b.lemma ? -1 : 1));
  return view;
}

async function statusMap(userId: string, language: string): Promise<Map<string, LemmaStatus>> {
  const rows = await db
    .select({ lemma: userWords.lemma, status: userWords.status })
    .from(userWords)
    .where(and(eq(userWords.userId, userId), eq(userWords.language, language)));
  const map = new Map<string, LemmaStatus>();
  for (const row of rows) {
    if (row.status === "known" || row.status === "learning" || row.status === "ignored") {
      map.set(row.lemma, row.status);
    }
  }
  return map;
}

/**
 * Queue one generation. `approximate` starts from the EPUB. The other targets
 * rewrite the current adaptation. The 40% ceiling is always measured on the
 * source book, before any model call.
 */
export async function requestAdaptation(
  userId: string,
  bookId: string,
  target: unknown,
): Promise<{ status: "pending" }> {
  if (!isTarget(target)) {
    throw new AdaptationRejected(400, "target must be approximate, lower, higher, or lowest");
  }
  const book = await ownedBook(userId, bookId);
  if (!book) throw new AdaptationRejected(404, "Book not found");
  if (book.status !== "ready") {
    throw new AdaptationRejected(422, "The book is not ready to adapt");
  }
  const language = baseLanguage(book.language);
  if (!ADAPTATION_LANGUAGES.has(language)) {
    throw new AdaptationRejected(422, "This language has no lemmatizer yet");
  }

  const file = await loadBookFile(bookId);
  if (!file) throw new AdaptationRejected(422, "This book has no file");
  if (isPdf(file.data)) {
    throw new AdaptationRejected(422, "Only an EPUB can be adapted");
  }

  const [existing] = await db
    .select()
    .from(bookAdaptations)
    .where(eq(bookAdaptations.bookId, bookId))
    .limit(1);
  if (existing && (existing.status === "pending" || existing.status === "running")) {
    throw new AdaptationRejected(409, "An adaptation is already running");
  }
  if (target === "approximate") {
    if (existing && existing.status === "done") {
      throw new AdaptationRejected(409, "This book already has an adaptation");
    }
  } else if (!existing || existing.status !== "done") {
    throw new AdaptationRejected(409, "There is no finished adaptation to rewrite");
  } else if (
    existing.target === "lowest" &&
    (target === "lower" || target === "lowest")
  ) {
    throw new AdaptationRejected(409, "This adaptation is already the simplest wording");
  }

  const measured = await measureSource(bookId, userId, language);
  if (measured.above) {
    throw new AdaptationRejected(
      422,
      "This book is too far above what you know to adapt",
    );
  }
  if (!env.OPENROUTER_API_KEY) {
    throw new AdaptationRejected(503, "Adaptation is not configured");
  }

  const sections = await sectionInputs(target, file.data, existing?.id);
  if (sections.length === 0) {
    throw new AdaptationRejected(422, "This book has no text to adapt");
  }

  const usage = await consume(userId, BOOK_ADAPTATION_SLUG);
  if (!usage.allowed) {
    const retryAfter = retryAfterSeconds(usage.windows);
    throw new AdaptationRejected(429, "Usage limit reached", {
      slug: BOOK_ADAPTATION_SLUG,
      retryAfter,
    });
  }

  const adaptationId = await replaceAdaptation({
    existingId: existing?.id ?? null,
    bookId,
    userId,
    target,
    strength: strengthFor(measured.content, measured.outside),
    sectionCount: sections.length,
  });

  const jobs: AdaptationJob[] = sections.map((section) => ({
    adaptationId,
    bookId,
    sectionOrder: section.order,
    ...(target === "approximate" ? {} : { text: section.text, title: section.title ?? undefined }),
  }));
  try {
    for (const job of jobs) {
      await getBoss().send(ADAPTATION_QUEUE, job);
    }
  } catch {
    await db
      .update(bookAdaptations)
      .set({
        status: "failed",
        error: "Could not start the adaptation",
        updatedAt: new Date(),
      })
      .where(eq(bookAdaptations.id, adaptationId));
    if (usage.eventId) await refund(usage.eventId);
    throw new AdaptationRejected(500, "Could not start the adaptation");
  }

  return { status: "pending" };
}

async function measureSource(bookId: string, userId: string, language: string) {
  const rows = await db
    .select({
      word: bookWords.word,
      lemma: bookWords.lemma,
      count: bookWords.count,
      isStopword: bookWords.isStopword,
      properNoun: bookWords.properNoun,
    })
    .from(bookWords)
    .where(eq(bookWords.bookId, bookId));
  const statuses = await statusMap(userId, language);
  return sourceOutside(
    rows.map((row) => {
      const lemma = row.lemma ?? row.word;
      return {
        lemma,
        count: row.count,
        stop: row.isStopword,
        proper: row.properNoun === "confirmed" || row.properNoun === "likely",
        status: statuses.get(lemma) ?? null,
      };
    }),
  );
}

interface SectionInput {
  order: number;
  title: string | null;
  text: string;
}

async function sectionInputs(
  target: AdaptationTarget,
  data: Buffer,
  adaptationId: string | undefined,
): Promise<SectionInput[]> {
  if (target !== "approximate") {
    const rows = await db
      .select({
        order: adaptationSections.order,
        title: adaptationSections.title,
        text: adaptationSections.text,
      })
      .from(adaptationSections)
      .where(eq(adaptationSections.adaptationId, adaptationId!))
      .orderBy(asc(adaptationSections.order));
    return rows;
  }
  const parsed = await readEpub(data);
  return parsed.sections
    .filter((section) => tokenize(section.text).length > 0)
    .map((section) => ({
      order: section.order,
      title: section.title ?? null,
      text: section.text,
    }));
}

async function replaceAdaptation(input: {
  existingId: string | null;
  bookId: string;
  userId: string;
  target: AdaptationTarget;
  strength: "light" | "plain";
  sectionCount: number;
}): Promise<string> {
  return db.transaction(async (tx) => {
    const reset = {
      status: "pending" as const,
      target: input.target,
      strength: input.strength,
      sectionCount: input.sectionCount,
      error: null,
      model: null,
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      updatedAt: new Date(),
    };
    let id = input.existingId;
    if (id) {
      await tx.delete(adaptationChunks).where(eq(adaptationChunks.adaptationId, id));
      await tx.delete(adaptationSections).where(eq(adaptationSections.adaptationId, id));
      await tx.delete(adaptationWords).where(eq(adaptationWords.adaptationId, id));
      await tx.update(bookAdaptations).set(reset).where(eq(bookAdaptations.id, id));
    } else {
      const [row] = await tx
        .insert(bookAdaptations)
        .values({ bookId: input.bookId, userId: input.userId, ...reset })
        .returning({ id: bookAdaptations.id });
      id = row!.id;
    }
    return id;
  });
}

/** The adapted EPUB, once the generation is done. */
export async function adaptationEpub(
  userId: string,
  bookId: string,
): Promise<{ filename: string; bytes: Buffer } | null> {
  const book = await ownedBook(userId, bookId);
  if (!book) return null;
  const [adaptation] = await db
    .select()
    .from(bookAdaptations)
    .where(and(eq(bookAdaptations.bookId, bookId), eq(bookAdaptations.status, "done")))
    .limit(1);
  if (!adaptation) return null;
  const sections = await db
    .select({
      title: adaptationSections.title,
      text: adaptationSections.text,
    })
    .from(adaptationSections)
    .where(eq(adaptationSections.adaptationId, adaptation.id))
    .orderBy(asc(adaptationSections.order));
  const bytes = await buildAdaptationEpub({
    id: adaptation.id,
    title: book.title,
    author: book.author,
    language: baseLanguage(book.language),
    sections,
  });
  return { filename: adaptationFilename(book.title), bytes };
}

