import { gzipSync, gunzipSync } from "node:zlib";
import { eq, sql } from "drizzle-orm";
import * as core from "@lexiprep/core";
import { db } from "../db/client.js";
import { books, bookFiles, bookWords, readingBlocks, readingIndexes, type ReadingManifest } from "../db/schema.js";
import { isPdf } from "../queue/processBook.js";
import { loadBookFile, sha256Hex } from "../storage/bookFiles.js";

// The local core build exposes positions before the next npm release. Keep
// normal book processing available on the published version in the meantime.
type PositionedCore = typeof core & {
  readEpubSpine(data: Buffer): Promise<{ book: core.Book; compressedSizes: number[] }>;
  cleanWithOffsets(text: string): { cleaned: string; original(offset: number, end?: boolean): number };
  tokenizeWithSpans(text: string): Generator<core.TokenContext & { start: number; end: number }>;
};
const positioned = core as PositionedCore;
export const supportsPositions = typeof positioned.readEpubSpine === "function" &&
  typeof positioned.cleanWithOffsets === "function" && typeof positioned.tokenizeWithSpans === "function";

export const indexVersion = "1";
const blockSize = 32768;

function pack(bytes: number[], value: number) {
  while (value >= 128) {
    bytes.push((value & 127) | 128);
    value >>>= 7;
  }
  bytes.push(value);
}

export function* occurrences(block: typeof readingBlocks.$inferSelect) {
  const bytes = gunzipSync(block.tokens);
  let cursor = 0;
  let start = block.start;
  function unpack() {
    let value = 0;
    let shift = 0;
    while (cursor < bytes.length && shift < 35) {
      const byte = bytes[cursor++]!;
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
      shift += 7;
    }
    throw new Error("Invalid reading index");
  }
  while (cursor < bytes.length) {
    start += unpack();
    yield { start, end: start + unpack(), form: unpack() };
  }
}

export function blockText(block: typeof readingBlocks.$inferSelect) {
  return gunzipSync(block.content).toString("utf8");
}

type Form = ReadingManifest["forms"][number] & { count: number; isStopword: boolean };

export async function buildIndex(data: Buffer, words: Form[]) {
  if (!supportsPositions) throw new Error("The reading index requires the local core build.");
  const { readEpubSpine, readPdf, cleanWithOffsets, tokenizeWithSpans } = positioned;
  const pdf = isPdf(data);
  const { book, compressedSizes } = pdf
    ? { book: await readPdf(data), compressedSizes: [] }
    : await readEpubSpine(data);
  const manifest: ReadingManifest = { pages: [], sections: [], forms: [], pdf };
  const lookup = new Map<string, { id: number; remaining: number }>();
  for (const { word, lemma, level, count, isStopword } of words) {
    const id = isStopword ? -1 : manifest.forms.push({ word, lemma, level }) - 1;
    lookup.set(word, { id, remaining: count });
  }

  const blocks: Omit<typeof readingBlocks.$inferInsert, "bookId">[] = [];
  let offset = 0;
  for (const [i, section] of book.sections.entries()) {
    const size = compressedSizes[i];
    if (!pdf && (size == null || size < 0)) throw new Error("Missing EPUB spine size");
    const count = pdf ? 1 : Math.max(1, Math.ceil(size! / 1024));
    const text = section.text + "\n\n";
    manifest.sections.push({ title: section.title || "Section " + (i + 1), page: manifest.pages.length + 1, offset });
    const chars = Array.from(section.text);
    const step = Math.ceil(chars.length / count);
    let at = 0;
    for (let page = 0; page < count; page++) {
      manifest.pages.push(offset + at);
      for (let j = page * step; j < (page + 1) * step && j < chars.length; j++) at += chars[j]!.length;
    }

    const { cleaned, original } = cleanWithOffsets(section.text);
    const tokens = tokenizeWithSpans(cleaned);
    let next = tokens.next();
    for (let start = 0; start < text.length;) {
      let end = Math.min(start + blockSize, text.length);
      if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end]!)) end++;
      const bytes: number[] = [];
      let previous = start;
      while (!next.done) {
        const token = next.value;
        const pos = original(token.start);
        if (pos >= end) break;
        const entry = lookup.get(token.word);
        if (!entry || --entry.remaining < 0) throw new Error("Book analysis differs from the original text");
        if (entry.id >= 0) {
          pack(bytes, pos - previous);
          pack(bytes, original(token.end, true) - pos);
          pack(bytes, entry.id);
          previous = pos;
        }
        next = tokens.next();
      }
      blocks.push({
        start: offset + start, end: offset + end,
        content: gzipSync(text.slice(start, end)), tokens: gzipSync(Buffer.from(bytes)),
      });
      start = end;
    }
    offset += text.length;
  }
  if (!manifest.pages.length || [...lookup.values()].some(entry => entry.remaining !== 0)) {
    throw new Error("Reprocess the book before preparing a session.");
  }
  manifest.pages.push(offset);
  return { manifest, blocks, revision: indexVersion + ":" + sha256Hex(data) };
}

export async function indexBook(bookId: string) {
  const file = await loadBookFile(bookId);
  if (!file) throw new Error("Book file missing");
  const words = await db.select({
    word: bookWords.word, lemma: sql<string>`coalesce(${bookWords.lemma}, ${bookWords.word})`,
    count: bookWords.count, level: bookWords.level, isStopword: bookWords.isStopword,
  }).from(bookWords).where(eq(bookWords.bookId, bookId)).orderBy(bookWords.word);
  const { manifest, blocks, revision } = await buildIndex(file.data, words);
  await db.transaction(async tx => {
    const [current] = await tx.select({ status: books.status, hash: bookFiles.sha256 })
      .from(books).innerJoin(bookFiles, eq(books.id, bookFiles.bookId))
      .where(eq(books.id, bookId)).for("update");
    if (current?.status !== "ready" || (current.hash && revision !== indexVersion + ":" + current.hash)) return;
    const [existing] = await tx.select({ revision: readingIndexes.revision })
      .from(readingIndexes).where(eq(readingIndexes.bookId, bookId));
    if (existing?.revision === revision) return;
    await tx.delete(readingIndexes).where(eq(readingIndexes.bookId, bookId));
    await tx.insert(readingIndexes).values({ bookId, revision, manifest });
    for (let i = 0; i < blocks.length; i += 100) {
      await tx.insert(readingBlocks).values(blocks.slice(i, i + 100).map(block => ({ bookId, ...block })));
    }
  });
}
