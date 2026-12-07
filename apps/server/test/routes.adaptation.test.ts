import { beforeAll, afterAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { db, schema } from "../src/db/client.js";
import { env } from "../src/env.js";
import { addBookFile, addBookWords, createBook, setUserWord } from "./helpers/db.js";
import { makeEpub } from "./helpers/epub.js";

const sendSpy = vi.fn().mockResolvedValue("job-id");

vi.mock("../src/queue/boss.js", () => ({
  ADAPTATION_QUEUE: "adapt-book",
  PROCESS_BOOK_QUEUE: "process-book",
  AI_DEFINITION_QUEUE: "ai-definition",
  AI_WORD_DEFINITION_QUEUE: "ai-word-definition",
  AI_SYNONYMS_QUEUE: "ai-word-synonyms",
  getBoss: () => ({ send: sendSpy }),
  startQueue: vi.fn(),
  stopQueue: vi.fn(),
}));

let app: FastifyInstance;
const originalKey = env.OPENROUTER_API_KEY;

beforeAll(async () => {
  app = await buildApp({ logger: false });
});
afterAll(async () => {
  await app.close();
});

interface Account {
  cookie: string;
  userId: string;
}

async function signUp(email: string): Promise<Account> {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/sign-up/email",
    headers: { "content-type": "application/json" },
    payload: { email, password: "supersecret123", name: "Test" },
  });
  expect(res.statusCode, res.body).toBe(200);
  const raw = res.headers["set-cookie"];
  const cookie = (Array.isArray(raw) ? raw : [raw])
    .filter((c): c is string => Boolean(c))
    .map((c) => c.split(";")[0])
    .join("; ");
  const me = await app.inject({ method: "GET", url: "/api/me", headers: { cookie } });
  return { cookie, userId: (me.json() as { user: { id: string } }).user.id };
}

let alice: Account;

beforeEach(async () => {
  env.OPENROUTER_API_KEY = "test-key";
  sendSpy.mockClear();
  sendSpy.mockResolvedValue("job-id");
  alice = await signUp("alice@example.com");
});
afterEach(() => {
  env.OPENROUTER_API_KEY = originalKey;
});

async function readyBook(userId: string) {
  const book = await createBook(userId, { title: "Voyage", language: "en", status: "ready" });
  await addBookFile(book.id, await makeEpub("<p>The captain sailed.</p>"));
  return book;
}

describe("POST /api/books/:id/adaptation", () => {
  it("404s another user's book", async () => {
    const book = await readyBook(alice.userId);
    const bob = await signUp("bob@example.com");
    const res = await app.inject({
      method: "POST",
      url: `/api/books/${book.id}/adaptation`,
      headers: { cookie: bob.cookie, "content-type": "application/json" },
      payload: { target: "approximate" },
    });
    expect(res.statusCode).toBe(404);
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("refuses a source more than 40% outside known, before queueing", async () => {
    const book = await readyBook(alice.userId);
    await addBookWords(book.id, [
      { word: "known", lemma: "known", count: 50 },
      { word: "new", lemma: "new", count: 50 },
    ]);
    await setUserWord(alice.userId, "en", "known", "known");
    const res = await app.inject({
      method: "POST",
      url: `/api/books/${book.id}/adaptation`,
      headers: { cookie: alice.cookie, "content-type": "application/json" },
      payload: { target: "approximate" },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({
      error: "This book is too far above what you know to adapt",
    });
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("refuses a PDF", async () => {
    const book = await createBook(alice.userId, { status: "ready", language: "en" });
    await addBookFile(book.id, Buffer.from("%PDF-1.4"));
    const res = await app.inject({
      method: "POST",
      url: `/api/books/${book.id}/adaptation`,
      headers: { cookie: alice.cookie, "content-type": "application/json" },
      payload: { target: "approximate" },
    });
    expect(res.statusCode).toBe(422);
    expect((res.json() as { error: string }).error).toMatch(/EPUB/);
  });

  it("queues one job per section when the source is close enough", async () => {
    const book = await readyBook(alice.userId);
    await addBookWords(book.id, [
      { word: "known", lemma: "known", count: 90 },
      { word: "captain", lemma: "captain", count: 10 },
    ]);
    await setUserWord(alice.userId, "en", "known", "known");
    const res = await app.inject({
      method: "POST",
      url: `/api/books/${book.id}/adaptation`,
      headers: { cookie: alice.cookie, "content-type": "application/json" },
      payload: { target: "approximate" },
    });
    expect(res.statusCode).toBe(202);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0]![0]).toBe("adapt-book");
    expect(sendSpy.mock.calls[0]![1]).toMatchObject({ bookId: book.id, sectionOrder: 0 });
    expect(sendSpy.mock.calls[0]![1]).not.toHaveProperty("text");
  });

  it("409s when an adaptation is already running", async () => {
    const book = await readyBook(alice.userId);
    await db.insert(schema.bookAdaptations).values({
      bookId: book.id,
      userId: alice.userId,
      status: "running",
      target: "approximate",
      strength: "plain",
      sectionCount: 1,
    });
    const res = await app.inject({
      method: "POST",
      url: `/api/books/${book.id}/adaptation`,
      headers: { cookie: alice.cookie, "content-type": "application/json" },
      payload: { target: "approximate" },
    });
    expect(res.statusCode).toBe(409);
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("409s a simpler request when the current adaptation is already the simplest", async () => {
    const book = await readyBook(alice.userId);
    await db.insert(schema.bookAdaptations).values({
      bookId: book.id,
      userId: alice.userId,
      status: "done",
      target: "lowest",
      strength: "plain",
      sectionCount: 1,
    });
    const res = await app.inject({
      method: "POST",
      url: `/api/books/${book.id}/adaptation`,
      headers: { cookie: alice.cookie, "content-type": "application/json" },
      payload: { target: "lower" },
    });
    expect(res.statusCode).toBe(409);
  });

  it("503s when OpenRouter is not configured", async () => {
    env.OPENROUTER_API_KEY = "";
    const book = await readyBook(alice.userId);
    await addBookWords(book.id, [{ word: "known", lemma: "known", count: 10 }]);
    await setUserWord(alice.userId, "en", "known", "known");
    const res = await app.inject({
      method: "POST",
      url: `/api/books/${book.id}/adaptation`,
      headers: { cookie: alice.cookie, "content-type": "application/json" },
      payload: { target: "approximate" },
    });
    expect(res.statusCode).toBe(503);
    expect(sendSpy).not.toHaveBeenCalled();
  });
});

describe("GET /api/books/:id/adaptation", () => {
  it("computes the outside-known share from the current vocabulary", async () => {
    const book = await readyBook(alice.userId);
    const [adaptation] = await db
      .insert(schema.bookAdaptations)
      .values({
        bookId: book.id,
        userId: alice.userId,
        status: "done",
        target: "approximate",
        strength: "light",
        sectionCount: 1,
      })
      .returning();
    await db.insert(schema.adaptationSections).values({
      adaptationId: adaptation!.id,
      order: 0,
      title: "One",
      text: "The captain sailed.",
    });
    await db.insert(schema.adaptationWords).values([
      { adaptationId: adaptation!.id, word: "captain", lemma: "captain", count: 1 },
      { adaptationId: adaptation!.id, word: "sail", lemma: "sail", count: 1 },
      { adaptationId: adaptation!.id, word: "the", lemma: "the", count: 1, isStopword: true },
    ]);
    await setUserWord(alice.userId, "en", "sail", "known");

    const res = await app.inject({
      method: "GET",
      url: `/api/books/${book.id}/adaptation`,
      headers: { cookie: alice.cookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      outsideKnownRatio: number;
      words: { lemma: string }[];
      sections: { text: string }[];
    };
    expect(body.outsideKnownRatio).toBe(0.5);
    expect(body.words.map((w) => w.lemma)).toEqual(["captain"]);
    expect(body.sections[0]!.text).toBe("The captain sailed.");
  });

  it("returns an empty view when the book has never been adapted", async () => {
    const book = await readyBook(alice.userId);
    const res = await app.inject({
      method: "GET",
      url: `/api/books/${book.id}/adaptation`,
      headers: { cookie: alice.cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: null, sections: [], words: [] });
  });
});
