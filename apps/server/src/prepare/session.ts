import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, inArray, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import {
  books, readingBlocks, readingIndexes, readingSelections, requestoConnections, userWords,
  type ReadingManifest, type ReadingPosition,
} from "../db/schema.js";
import { getDictionarySensesForLemmas } from "../dictionary/service.js";
import { blockText, occurrences, indexVersion } from "./indexBook.js";
import { PrepError, shelf, type RemoteRead } from "./requesto.js";

export const positionInput = z.object({
  revision: z.string(),
  startPage: z.number().int().positive(),
  endPage: z.number().int().positive(),
  page: z.number().int().positive(),
  start: z.number().int().nonnegative().optional(),
  end: z.number().int().positive().optional(),
  confirmed: z.number().int().nonnegative().nullable(),
  confirmedSkips: z.array(z.object({
    start_page: z.number().int().positive(), end_page: z.number().int().positive(),
    start: z.number().int().nonnegative(), end: z.number().int().positive(),
  })).optional(),
  remote: z.object({ bookId: z.number().int(), readId: z.number().int() }).nullable(),
  connectionRevision: z.uuid().optional(),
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
    throw new PrepError("Requesto has no next page. Set a manual position.");
  }
  const page = read.current_page ?? startPage;
  if (startPage > endPage || endPage > total || page < startPage || page > endPage + 1) {
    throw new PrepError("The Requesto range falls outside this edition. Check the numbering or use manual progress.");
  }
  if (read.skipped_ranges.some(s => s.start_page > s.end_page || s.end_page > total)) {
    throw new PrepError("A skipped range falls outside this edition.");
  }
  return { startPage, endPage, page };
}

function withRead(position: ReadingPosition, read: RemoteRead, total: number) {
  const range = bounds(read, total);
  if (position.startPage !== range.startPage || position.endPage !== range.endPage) {
    throw new PrepError("The reading range changed. Confirm the new selection.", 409);
  }
  const changed = position.page !== range.page || position.pagesRead !== read.pages_read
    || position.gaps !== read.has_gaps || position.skip.length !== read.skipped_ranges.length
    || position.skip.some((skip, i) => skip.start_page !== read.skipped_ranges[i]!.start_page
      || skip.end_page !== read.skipped_ranges[i]!.end_page);
  if (!changed) return position;
  return {
    ...position, page: range.page, pagesRead: read.pages_read, gaps: read.has_gaps,
    skip: read.skipped_ranges.map(s => position.skip.find(old =>
      old.start_page === s.start_page && old.end_page === s.end_page) ?? s),
    confirmed: null,
  };
}

function findRead(reads: RemoteRead[], remote: NonNullable<ReadingPosition["remote"]>) {
  const read = reads.find(r => r.id === remote.bookId && r.read_id === remote.readId);
  if (!read) throw new PrepError("The reading pass changed. Choose the current pass.", 409);
  return read;
}

export async function savePosition(userId: string, book: Source, input: z.infer<typeof positionInput>) {
  if (!book.index) throw new PrepError("Indexing is incomplete.", 409);
  const { pages } = book.index.manifest;
  const total = pages.length - 1;
  const current = book.selection;
  if (input.revision !== (current?.revision ?? book.index.revision)) throw new PrepError("Position changed. Refresh.", 409);
  const remote = input.remote ? await shelf(userId) : null;
  let read: RemoteRead | undefined;
  if (input.remote) {
    if (!remote || remote.revision !== input.connectionRevision) throw new PrepError("Connection changed. Refresh.", 409);
    read = findRead(remote.reads, { ...input.remote, title: "" });
  }
  const { startPage, endPage, page } = read ? bounds(read, total) : input;
  if (startPage > endPage || endPage > total || page < startPage || page > endPage + 1) {
    throw new PrepError("Check the selected pages and the next page.");
  }
  const start = input.start ?? pages[startPage - 1]!;
  const end = input.end ?? pages[endPage]!;
  const confirmed = input.confirmed;
  if (start >= end || end > pages[total]! || (confirmed !== null && (confirmed < start || confirmed > end))) {
    throw new PrepError("Check the selected passages.");
  }
  const skip = (read?.skipped_ranges ?? []).map(range => {
    const exact = input.confirmedSkips?.find(s => s.start_page === range.start_page && s.end_page === range.end_page);
    if (!exact) return range;
    if (exact.start >= exact.end || exact.end > pages[total]!) throw new PrepError("Check the skipped passages.");
    return exact;
  });
  const exactSkips = (input.confirmedSkips ?? []).sort((a, b) => a.start_page - b.start_page);
  if (exactSkips.some((s, i) => i > 0 && s.start < exactSkips[i - 1]!.end)) {
    throw new PrepError("Skipped passages must follow reading order.");
  }
  const position: ReadingPosition = {
    startPage, endPage, page, start, end, confirmed,
    skip, pagesRead: read?.pages_read ?? null, gaps: read?.has_gaps ?? false,
    remote: input.remote && read ? { ...input.remote, title: read.title } : null,
  };
  if (read && (page !== input.page || startPage !== input.startPage || endPage !== input.endPage)) {
    throw new PrepError("Progress changed. Refresh before confirming.", 409);
  }
  await db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${userId}, 0))`);
    if (remote) {
      const [linked] = await tx.select({ id: requestoConnections.id }).from(requestoConnections)
        .where(and(eq(requestoConnections.userId, userId), eq(requestoConnections.revision, remote.revision)));
      if (!linked) throw new PrepError("Connection changed. Refresh.", 409);
    }
    const values = { position, connectionId: remote?.id ?? null, updatedAt: new Date(), revision: randomUUID() };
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
    const position = withRead(selection.position, read, book.index.manifest.pages.length - 1);
    const changed = position !== selection.position;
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

export async function locate(book: Source, query: string) {
  const text = await passage(book.id, 0, book.index!.manifest.pages.at(-1)!);
  const matches = [];
  for (let at = text.indexOf(query); at >= 0 && matches.length < 20; at = text.indexOf(query, at + 1)) {
    matches.push({ start: at, end: at + query.length, before: text.slice(Math.max(0, at - 65), at),
      after: text.slice(at + query.length, at + query.length + 65) });
  }
  return matches;
}

export function windowFor(manifest: ReadingManifest, position: ReadingPosition, length: number) {
  const { pages } = manifest;
  const { start, end, page, endPage, confirmed, skip } = position;
  const from = confirmed ?? Math.min(end, Math.max(start, pages[page - 1]!));
  // Carry a reader's correction through the session without moving the story end.
  const correction = confirmed === null || manifest.pdf ? 0 : confirmed - pages[page - 1]!;
  const last = Math.min(endPage, page + length - 1);
  const to = last === endPage ? end : Math.max(from, Math.min(end, pages[last]! + correction));
  const excluded = skip.map(s => [s.start ?? pages[s.start_page - 1] ?? end, s.end ?? pages[s.end_page] ?? end] as const);
  return { from, to, excluded };
}

export async function upcoming(userId: string, book: Source, length: number, view: string, cursor: number) {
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
    return w.offset >= cursor && (!status ? view !== "learning" : status === "learning" && view !== "new");
  });
  const page = filtered.slice(0, 40);
  const senses = await getDictionarySensesForLemmas(book.language, page.map(w => w.word));
  return {
    words: page.map(w => ({
      ...w, learning: statuses.has(w.word),
      meanings: (senses.get(w.word) ?? []).slice(0, 5).map(({ pos, gloss }) => ({ pos, gloss })),
    })),
    next: filtered[40]?.offset ?? null,
  };
}
