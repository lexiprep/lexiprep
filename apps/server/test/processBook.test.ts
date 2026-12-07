import { describe, it, expect, beforeEach } from "vitest";
import { eq, and } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { db, schema } from "../src/db/client.js";
import { processBook } from "../src/queue/processBook.js";
import { addBookFile, addWordLevel, createBook, createUser } from "./helpers/db.js";
import { encryptionXml, makeEpub } from "./helpers/epub.js";
import { makePdf } from "./helpers/pdf.js";

const { books, bookWords, userWords } = schema;

// A no-op logger satisfying the bits of FastifyBaseLogger processBook touches.
const logger = {
  info() {},
  warn() {},
  error() {},
} as unknown as FastifyBaseLogger;

let userId: string;

beforeEach(async () => {
  userId = await createUser();
  await addWordLevel("en", "fox", "A1", "cefrj");
  await addWordLevel("en", "dog", "A2", "octanove");
});

async function wordRow(bookId: string, word: string) {
  const [row] = await db
    .select()
    .from(bookWords)
    .where(and(eq(bookWords.bookId, bookId), eq(bookWords.word, word)));
  return row;
}

describe("processBook", () => {
  it("parses the EPUB, persists words, and enriches CEFR levels", async () => {
    const book = await createBook(userId, { status: "uploaded" });
    const epub = await makeEpub(
      "<p>The fox ran. The dog and the fox played together.</p>",
    );
    await addBookFile(book.id, epub);

    await processBook(book.id, logger);

    const [updated] = await db.select().from(books).where(eq(books.id, book.id));
    expect(updated!.status).toBe("ready");
    expect(updated!.chapterCount).toBe(1);
    expect(updated!.tokenCount).toBeGreaterThan(0);

    const fox = await wordRow(book.id, "fox");
    expect(fox).toMatchObject({ count: 2, lemma: "fox", level: "A1" });
    const dog = await wordRow(book.id, "dog");
    expect(dog!.level).toBe("A2");
  });

  it("parses a PDF (one section per page), persists words, and enriches levels", async () => {
    const book = await createBook(userId, { status: "uploaded" });
    await addBookFile(book.id, await makePdf("The fox ran. The dog and the fox played together."));

    await processBook(book.id, logger);

    const [updated] = await db.select().from(books).where(eq(books.id, book.id));
    expect(updated!.status).toBe("ready");
    expect(updated!.chapterCount).toBe(1); // a single-page PDF -> one section
    expect(updated!.tokenCount).toBeGreaterThan(0);

    const fox = await wordRow(book.id, "fox");
    expect(fox).toMatchObject({ count: 2, lemma: "fox", level: "A1" });
  });

  it("auto-ignores a confirmed proper noun that has no vetted CEFR level", async () => {
    const book = await createBook(userId, { status: "uploaded" });
    // "Zeus" capitalized mid-sentence ≥2 times -> core flags it `confirmed`.
    const epub = await makeEpub(
      "<p>The fox ran. I saw Zeus there. The mighty Zeus ruled. Everyone feared Zeus.</p>",
    );
    await addBookFile(book.id, epub);

    await processBook(book.id, logger);

    const zeus = await wordRow(book.id, "zeus");
    expect(zeus!.properNoun).toBe("confirmed");

    const [uw] = await db
      .select({ status: userWords.status })
      .from(userWords)
      .where(and(eq(userWords.userId, userId), eq(userWords.lemma, "zeus")));
    expect(uw?.status).toBe("ignored");

    // The common, leveled word is NOT auto-ignored.
    const [foxIgnore] = await db
      .select()
      .from(userWords)
      .where(and(eq(userWords.userId, userId), eq(userWords.lemma, "fox")));
    expect(foxIgnore).toBeUndefined();
  });

  it("marks the book failed (not crashing) when the file is not a valid EPUB", async () => {
    const book = await createBook(userId, { status: "uploaded" });
    await addBookFile(book.id, Buffer.from("this is not a zip"));

    await processBook(book.id, logger);

    const [updated] = await db.select().from(books).where(eq(books.id, book.id));
    expect(updated!.status).toBe("failed");
    expect(updated!.error).toBeTruthy();
  });

  it("fails a DRM-protected EPUB by name instead of storing ciphertext words", async () => {
    const book = await createBook(userId, { status: "uploaded" });
    // Readium LCP (as ebooks.com issues): AES-256-CBC over the content + an .lcpl sidecar.
    const epub = await makeEpub("<p>The fox ran.</p>", "Locked Book", {
      "META-INF/encryption.xml": encryptionXml("http://www.w3.org/2001/04/xmlenc#aes256-cbc"),
      "META-INF/license.lcpl": '{"id":"x","encryption":{"profile":"http://readium.org/lcp/profile-2.9"}}',
    });
    await addBookFile(book.id, epub);

    await processBook(book.id, logger);

    const [updated] = await db.select().from(books).where(eq(books.id, book.id));
    expect(updated!.status).toBe("failed");
    expect(updated!.error).toContain("Readium LCP");
    // The junk never reaches the word list.
    expect(await db.select().from(bookWords).where(eq(bookWords.bookId, book.id))).toHaveLength(0);
  });

  it("still processes an EPUB whose encryption.xml is only font obfuscation", async () => {
    const book = await createBook(userId, { status: "uploaded" });
    // Obfuscated embedded fonts are common in DRM-free EPUBs — not a lock on the text.
    const epub = await makeEpub("<p>The fox ran.</p>", "Fine Book", {
      "META-INF/encryption.xml": encryptionXml(
        "http://www.idpf.org/2008/embedding",
        "OEBPS/fonts/x.otf",
      ),
    });
    await addBookFile(book.id, epub);

    await processBook(book.id, logger);

    const [updated] = await db.select().from(books).where(eq(books.id, book.id));
    expect(updated!.status).toBe("ready");
    expect((await wordRow(book.id, "fox"))?.count).toBe(1);
  });

  it("marks the book failed (not stuck on processing) when no file is stored", async () => {
    const book = await createBook(userId, { status: "processing" });

    await processBook(book.id, logger);

    const [updated] = await db.select().from(books).where(eq(books.id, book.id));
    expect(updated!.status).toBe("failed");
    expect(updated!.error).toBeTruthy();
  });

  it("never persists single-character words", async () => {
    const book = await createBook(userId, { status: "uploaded" });
    // "I" and "a" are single-character tokens — not words worth tracking.
    await addBookFile(book.id, await makeEpub("<p>I saw a fox. A fox ran.</p>"));
    await processBook(book.id, logger);

    expect(await wordRow(book.id, "i")).toBeUndefined();
    expect(await wordRow(book.id, "a")).toBeUndefined();
    expect((await wordRow(book.id, "fox"))!.count).toBe(2);
  });

  it("flags Spanish function words and leaves content words", async () => {
    const book = await createBook(userId, { status: "uploaded" });
    await addBookFile(
      book.id,
      await makeEpub(
        "<p>El perro de la casa que corre en el parque por un amigo con hambre.</p>",
        "Casa",
        {},
        "es",
      ),
    );
    await processBook(book.id, logger);

    const [updated] = await db.select().from(books).where(eq(books.id, book.id));
    expect(updated!.language).toBe("es");
    for (const word of ["el", "de", "la", "que", "en", "por", "con", "un"]) {
      expect((await wordRow(book.id, word))?.isStopword, word).toBe(true);
    }
    for (const word of ["perro", "casa", "corre", "parque", "amigo", "hambre"]) {
      expect((await wordRow(book.id, word))?.isStopword, word).toBe(false);
    }
  });

  it("flags Romanian function words and leaves content words", async () => {
    const book = await createBook(userId, { status: "uploaded" });
    await addBookFile(
      book.id,
      await makeEpub(
        "<p>Omul și cartea de pe masă cu oameni din casă în oraș.</p>",
        "Casa",
        {},
        "ro",
      ),
    );
    await processBook(book.id, logger);

    const [updated] = await db.select().from(books).where(eq(books.id, book.id));
    expect(updated!.language).toBe("ro");
    for (const word of ["și", "de", "pe", "cu", "din", "în"]) {
      expect((await wordRow(book.id, word))?.isStopword, word).toBe(true);
    }
    for (const word of ["omul", "cartea", "masă", "oameni", "casă", "oraș"]) {
      expect((await wordRow(book.id, word))?.isStopword, word).toBe(false);
    }
  });

  it("is idempotent — re-running replaces prior words", async () => {
    const book = await createBook(userId, { status: "uploaded" });
    await addBookFile(book.id, await makeEpub("<p>The fox ran fast.</p>"));
    await processBook(book.id, logger);
    await processBook(book.id, logger);

    const foxes = await db
      .select()
      .from(bookWords)
      .where(and(eq(bookWords.bookId, book.id), eq(bookWords.word, "fox")));
    expect(foxes).toHaveLength(1); // not duplicated
  });
});
