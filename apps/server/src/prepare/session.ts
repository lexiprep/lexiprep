import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, inArray, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import {
  aiDefinitions, books, readingBlocks, readingIndexes, readingSelections, requestoConnections, userWords,
  type ReadingManifest, type ReadingPosition,
} from "../db/schema.js";
import { env } from "../env.js";
import { blockText, occurrences, indexVersion } from "./indexBook.js";
import { PrepError, shelf, type RemoteRead } from "./requesto.js";

export const positionInput = z.object({
  revision: z.string(),
  remote: z.object({ bookId: z.number().int(), readId: z.number().int() }),
  connectionRevision: z.uuid(),
});

export async function source(userId: string, bookId: string) {
  const [book] = await db.select({
    id: books.id, title: books.title, author: books.author, language: books.language,
    translator: books.translator, status: books.status,
    index: readingIndexes, selection: readingSelections,
  }).from(books).leftJoin(readingIndexes, eq(books.id, readingIndexes.bookId))
    .leftJoin(readingSelections, eq(books.id, readingSelections.bookId))
    .where(and(eq(books.id, bookId), eq(books.userId, userId)));
  if (!book) throw new PrepError("Book not found.", 404);
  if (book.status !== "ready") throw new PrepError("Wait until book processing finishes.", 409);
  return { ...book, index: book.index?.revision.startsWith(indexVersion + ":") ? book.index : null };
}

export type Source = Awaited<ReturnType<typeof source>>;

function bounds(read: RemoteRead, total: number) {
  const startPage = read.start_page ?? 1;
  const endPage = read.end_page ?? total;
  if (read.current_page == null && read.pages_read > 0) {
    throw new PrepError("Requesto has no next page for this book.");
  }
  const page = read.current_page ?? startPage;
  if (startPage > endPage || endPage > total || page < startPage || page > endPage + 1) {
    throw new PrepError("The Requesto page range exceeds this edition. Check the linked book.");
  }
  if (read.skipped_ranges.some(s => s.start_page > s.end_page || s.end_page > total)) {
    throw new PrepError("A skipped range falls outside this edition.");
  }
  return { startPage, endPage, page };
}

function positionFor(read: RemoteRead, pages: number[]): ReadingPosition {
  const range = bounds(read, pages.length - 1);
  return {
    ...range, start: pages[range.startPage - 1]!, end: pages[range.endPage]!,
    confirmed: null, skip: read.skipped_ranges, pagesRead: read.pages_read, gaps: read.has_gaps,
    remote: { bookId: read.id, readId: read.read_id!, title: read.title },
  };
}

function findRead(reads: RemoteRead[], remote: NonNullable<ReadingPosition["remote"]>) {
  const read = reads.find(r => !r.is_audiobook && r.id === remote.bookId && r.read_id === remote.readId);
  if (!read) throw new PrepError("The reading pass changed. Choose the current pass.", 409);
  return read;
}

export async function savePosition(userId: string, book: Source, input: z.infer<typeof positionInput>) {
  if (!book.index) throw new PrepError("Indexing is incomplete.", 409);
  const current = book.selection;
  if (input.revision !== (current?.revision ?? book.index.revision)) throw new PrepError("Progress changed. Refresh.", 409);
  const remote = await shelf(userId);
  if (!remote || remote.revision !== input.connectionRevision) throw new PrepError("Connection changed. Refresh.", 409);
  const read = findRead(remote.reads, { ...input.remote, title: "" });
  const position = positionFor(read, book.index.manifest.pages);
  await db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${userId}, 0))`);
    const [linked] = await tx.select({ id: requestoConnections.id }).from(requestoConnections)
      .where(and(eq(requestoConnections.userId, userId), eq(requestoConnections.revision, remote.revision)));
    if (!linked) throw new PrepError("Connection changed. Refresh.", 409);
    const values = { position, connectionId: remote.id, updatedAt: new Date(), revision: randomUUID() };
    const saved = current
      ? await tx.update(readingSelections).set(values).where(and(
          eq(readingSelections.bookId, book.id), eq(readingSelections.revision, current.revision),
        )).returning()
      : await tx.insert(readingSelections).values({ bookId: book.id, ...values }).onConflictDoNothing().returning();
    if (!saved.length) throw new PrepError("Position changed. Refresh.", 409);
  });
}

export async function refresh(userId: string, book: Source) {
  const remote = await shelf(userId);
  const selection = book.selection;
  if (selection?.position.remote && book.index) {
    if (!remote || remote.id !== selection.connectionId) throw new PrepError("Connection changed. Refresh.", 409);
    const read = findRead(remote.reads, selection.position.remote);
    const position = positionFor(read, book.index.manifest.pages);
    const previous = selection.position;
    if (previous.startPage !== position.startPage || previous.endPage !== position.endPage) {
      throw new PrepError("The reading range changed. Link the book again.", 409);
    }
    const changed = previous.page !== position.page || previous.pagesRead !== position.pagesRead
      || previous.gaps !== position.gaps || previous.confirmed !== null
      || previous.start !== position.start || previous.end !== position.end
      || previous.skip.length !== position.skip.length
      || previous.skip.some((skip, i) => skip.start_page !== position.skip[i]!.start_page
        || skip.end_page !== position.skip[i]!.end_page || skip.start != null || skip.end != null);
    const [saved] = await db.update(readingSelections)
      .set({ position, updatedAt: new Date(), revision: changed ? randomUUID() : selection.revision })
      .where(and(eq(readingSelections.bookId, book.id), eq(readingSelections.revision, selection.revision),
        sql`exists (select 1 from requesto_connections where id = ${remote.id} and revision = ${remote.revision})`))
      .returning();
    if (!saved) throw new PrepError("Progress changed. Refresh.", 409);
    book.selection = saved;
  }
  return remote;
}

async function blocks(bookId: string, start: number, end: number) {
  return db.select().from(readingBlocks).where(and(
    eq(readingBlocks.bookId, bookId), gt(readingBlocks.end, start), lt(readingBlocks.start, end),
  )).orderBy(asc(readingBlocks.start));
}

export async function passage(bookId: string, start: number, end: number) {
  const rows = await blocks(bookId, start, end);
  return rows.map(block => blockText(block).slice(Math.max(0, start - block.start), end - block.start)).join("");
}

export function windowFor(manifest: ReadingManifest, position: ReadingPosition, length: number) {
  const { pages } = manifest;
  const { start, end, page, endPage, skip } = position;
  const from = Math.min(end, Math.max(start, pages[page - 1]!));
  const last = Math.min(endPage, page + length - 1);
  const to = Math.min(end, pages[last]!);
  const excluded = skip.map(s => [pages[s.start_page - 1]!, pages[s.end_page]!] as const);
  return { from, to, excluded };
}

export const upcomingInput = z.object({
  revision: z.string(), length: z.coerce.number().int().min(1).max(100),
  view: z.enum(["all", "new", "learning"]), cursor: z.coerce.number().int().nonnegative(),
  sort: z.enum(["reading", "word:asc", "word:desc", "level:asc", "level:desc", "count:asc", "count:desc"]).default("reading"),
  minLevel: z.string().optional(), maxLevel: z.string().optional(), search: z.string().trim().max(100).optional(),
  minCount: z.coerce.number().int().nonnegative().optional(), maxCount: z.coerce.number().int().nonnegative().optional(),
});

export async function upcoming(userId: string, book: Source, query: z.infer<typeof upcomingInput>) {
  const { length, view, cursor, sort, minLevel, maxLevel, minCount, maxCount, search } = query;
  const manifest = book.index!.manifest;
  const { from, to, excluded } = windowFor(manifest, book.selection!.position, length);
  const grouped = new Map<string, { word: string; form: string; level: string | null; count: number; offset: number }>();
  for (const block of await blocks(book.id, from, to)) {
    for (const token of occurrences(block)) {
      if (token.start < from || token.end > to || excluded.some(([a, b]) => token.start < b && token.end > a)) continue;
      const form = manifest.forms[token.form]!;
      const existing = grouped.get(form.lemma);
      if (existing) existing.count++;
      else grouped.set(form.lemma, { word: form.lemma, form: form.word, level: form.level, count: 1, offset: token.start });
    }
  }
  const statuses = new Map<string, string>();
  const lemmas = [...grouped.keys()];
  for (let i = 0; i < lemmas.length; i += 1000) {
    const rows = await db.select({ word: userWords.lemma, status: userWords.status }).from(userWords)
      .where(and(eq(userWords.userId, userId), eq(userWords.language, book.language),
        inArray(userWords.lemma, lemmas.slice(i, i + 1000))));
    for (const row of rows) statuses.set(row.word, row.status);
  }
  const filtered = [...grouped.values()].filter(w => {
    const status = statuses.get(w.word);
    if (status ? status !== "learning" || view === "new" : view === "learning") return false;
    if (search && !w.word.includes(search.toLowerCase())) return false;
    if (w.count < (minCount ?? 0) || w.count > (maxCount ?? Infinity)) return false;
    const level = w.level ?? "";
    if (!level && maxLevel && maxLevel !== "none" && minLevel !== "none") return false;
    return (!minLevel || minLevel === "none" || level >= minLevel)
      && (!maxLevel || level <= (maxLevel === "none" ? "" : maxLevel));
  });
  if (sort !== "reading") {
    const [field, direction] = sort.split(":");
    const sign = direction === "asc" ? 1 : -1;
    filtered.sort((a, b) => {
      if (field === "word") return sign * a.word.localeCompare(b.word);
      if (field === "count") return sign * (a.count - b.count) || a.word.localeCompare(b.word);
      if (a.level === b.level) return a.word.localeCompare(b.word);
      if (!a.level) return 1;
      if (!b.level) return -1;
      return sign * a.level.localeCompare(b.level);
    });
  }
  const page = filtered.slice(cursor, cursor + 40);
  const definitions = page.length ? await db.select({ word: aiDefinitions.lemma, status: aiDefinitions.status })
    .from(aiDefinitions).where(and(eq(aiDefinitions.bookId, book.id), inArray(aiDefinitions.lemma, page.map(w => w.word)))) : [];
  const aiStatus = new Map(definitions.map(row => [row.word, row.status]));
  return {
    aiEnabled: Boolean(env.OPENROUTER_API_KEY),
    words: page.map(w => ({
      ...w, learning: statuses.has(w.word), aiStatus: aiStatus.get(w.word) ?? null,
    })),
    total: filtered.length,
    next: cursor + 40 < filtered.length ? cursor + 40 : null,
  };
}
