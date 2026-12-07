import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import type { FastifyBaseLogger } from "fastify";
import { and, eq } from "drizzle-orm";
import { db, schema } from "../src/db/client.js";
import { env } from "../src/env.js";
import { addBookFile, addBookWords, createBook, createUser, setUserWord } from "./helpers/db.js";
import { makeEpub } from "./helpers/epub.js";
import { processAdaptation, type AdaptationDeps } from "../src/queue/processAdaptation.js";
import type { chatJson } from "../src/ai/openrouter.js";

const { bookAdaptations, adaptationSections, adaptationWords, adaptationChunks } = schema;

const logger = {
  info() {},
  warn() {},
  error() {},
} as unknown as FastifyBaseLogger;

function deps(text = "The leader sailed the vessel today."): {
  chat: ReturnType<typeof vi.fn>;
  requeue: ReturnType<typeof vi.fn>;
  deps: AdaptationDeps;
} {
  const chat = vi.fn().mockResolvedValue({
    data: { text },
    inputTokens: 20,
    outputTokens: 10,
    costUsd: 0.001,
    model: "test-model",
  });
  const requeue = vi.fn().mockResolvedValue(undefined);
  return {
    chat,
    requeue,
    deps: { chatJson: chat as unknown as typeof chatJson, requeue },
  };
}

let userId: string;
let bookId: string;
const originalKey = env.OPENROUTER_API_KEY;

beforeEach(async () => {
  env.OPENROUTER_API_KEY = "test-key";
  userId = await createUser();
  const book = await createBook(userId, { title: "A Voyage", language: "en", status: "ready" });
  bookId = book.id;
  await addBookFile(
    bookId,
    await makeEpub("<p>The captain sailed the ship today.</p>", "A Voyage"),
  );
  await addBookWords(bookId, [
    { word: "captain", lemma: "captain", count: 1 },
    { word: "sailed", lemma: "sail", count: 1 },
    { word: "ship", lemma: "ship", count: 1 },
    { word: "today", lemma: "today", count: 1 },
    { word: "the", lemma: "the", count: 2, isStopword: true },
  ]);
});

afterEach(() => {
  env.OPENROUTER_API_KEY = originalKey;
});

async function seedAdaptation() {
  const [row] = await db
    .insert(bookAdaptations)
    .values({
      bookId,
      userId,
      status: "pending",
      target: "approximate",
      strength: "plain",
      sectionCount: 1,
    })
    .returning();
  return row!;
}

describe("processAdaptation", () => {
  it("sends the chunk's replace list, stores the rewrite, and does not call again for a finished section", async () => {
    const adaptation = await seedAdaptation();
    const { chat, deps: d } = deps();
    await processAdaptation(
      {
        adaptationId: adaptation.id,
        bookId,
        sectionOrder: 0,
        title: "One",
        text: "The captain sailed the ship today.",
      },
      logger,
      d,
    );

    expect(chat).toHaveBeenCalledOnce();
    const user = chat.mock.calls[0]![0].user as string;
    const instruction = user.split("\nPassage:\n")[0]!;
    expect(instruction).toContain("captain");
    expect(instruction).toContain("sail");
    expect(instruction).toContain("today");
    expect(instruction.toLowerCase()).not.toContain("known");

    const [done] = await db
      .select()
      .from(bookAdaptations)
      .where(eq(bookAdaptations.id, adaptation.id));
    expect(done!.status).toBe("done");
    expect(done!.model).toBe("test-model");
    expect(done!.inputTokens).toBe(20);

    const [section] = await db
      .select()
      .from(adaptationSections)
      .where(eq(adaptationSections.adaptationId, adaptation.id));
    expect(section!.text).toBe("The leader sailed the vessel today.");

    const words = await db
      .select()
      .from(adaptationWords)
      .where(eq(adaptationWords.adaptationId, adaptation.id));
    expect(words.map((w) => w.lemma).sort()).toEqual(
      expect.arrayContaining(["leader", "sail", "vessel", "today"]),
    );

    await processAdaptation(
      { adaptationId: adaptation.id, bookId, sectionOrder: 0 },
      logger,
      d,
    );
    expect(chat).toHaveBeenCalledOnce();
  });

  it("copies a chunk through when every content lemma is known", async () => {
    await setUserWord(userId, "en", "captain", "known");
    await setUserWord(userId, "en", "sail", "known");
    await setUserWord(userId, "en", "ship", "known");
    await setUserWord(userId, "en", "today", "known");
    const adaptation = await seedAdaptation();
    const { chat, deps: d } = deps();
    await processAdaptation(
      {
        adaptationId: adaptation.id,
        bookId,
        sectionOrder: 0,
        text: "The captain sailed the ship today.",
      },
      logger,
      d,
    );
    expect(chat).not.toHaveBeenCalled();
    const [section] = await db
      .select()
      .from(adaptationSections)
      .where(eq(adaptationSections.adaptationId, adaptation.id));
    expect(section!.text.toLowerCase()).toContain("captain");
    const [chunk] = await db
      .select()
      .from(adaptationChunks)
      .where(
        and(
          eq(adaptationChunks.adaptationId, adaptation.id),
          eq(adaptationChunks.sectionOrder, 0),
        ),
      );
    expect(chunk!.model).toBeNull();
  });

  it("reads the section from the stored EPUB when the job carries no text", async () => {
    const adaptation = await seedAdaptation();
    const { deps: d } = deps();
    await processAdaptation(
      { adaptationId: adaptation.id, bookId, sectionOrder: 0 },
      logger,
      d,
    );
    const [done] = await db
      .select()
      .from(bookAdaptations)
      .where(eq(bookAdaptations.id, adaptation.id));
    expect(done!.status).toBe("done");
    const [section] = await db
      .select()
      .from(adaptationSections)
      .where(eq(adaptationSections.adaptationId, adaptation.id));
    expect(section!.text).toBe("The leader sailed the vessel today.");
  });

  it("retries a failed chunk without marking the adaptation failed on the first miss", async () => {
    const adaptation = await seedAdaptation();
    const failing = deps();
    failing.chat.mockRejectedValue(new Error("upstream down"));
    await processAdaptation(
      { adaptationId: adaptation.id, bookId, sectionOrder: 0 },
      logger,
      failing.deps,
    );
    expect(failing.requeue).toHaveBeenCalledOnce();
    const [still] = await db
      .select()
      .from(bookAdaptations)
      .where(eq(bookAdaptations.id, adaptation.id));
    expect(still!.status).not.toBe("failed");

    await processAdaptation(
      { adaptationId: adaptation.id, bookId, sectionOrder: 0, deferrals: 2 },
      logger,
      failing.deps,
    );
    const [failed] = await db
      .select()
      .from(bookAdaptations)
      .where(eq(bookAdaptations.id, adaptation.id));
    expect(failed!.status).toBe("failed");
    expect(failed!.error).toContain("upstream down");
  });
});
