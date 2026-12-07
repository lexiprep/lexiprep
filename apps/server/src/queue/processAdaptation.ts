import { readEpub, countWords } from "@lexiprep/core";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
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
} from "../db/schema.js";
import { env } from "../env.js";
import { loadBookFile } from "../storage/bookFiles.js";
import { baseLanguage, stopwordsFor } from "./processBook.js";
import {
  ADAPTATION_JSON_SCHEMA,
  ADAPTATION_PROVIDER_OPTS,
  adaptationOutputSchema,
  buildAdaptationPrompt,
} from "../adapt/prompt.js";
import {
  KEEP_RATE,
  bookFrequencies,
  classifyChunk,
  packChunks,
  passageReminder,
  planChunk,
  type LemmaStatus,
} from "../adapt/plan.js";
import type { chatJson } from "../ai/openrouter.js";

/** One spine section. `text` is set when rewriting the current adaptation. */
export interface AdaptationJob {
  adaptationId: string;
  bookId: string;
  sectionOrder: number;
  text?: string;
  title?: string;
  deferrals?: number;
}

export interface AdaptationDeps {
  chatJson: typeof chatJson;
  requeue: (job: AdaptationJob, opts: { startAfter: number }) => Promise<unknown>;
}

const MAX_DEFERRALS = 2;
const RETRY_AFTER_SECONDS = 20;
const INSERT_CHUNK = 500;

/**
 * Rewrite one spine section, chunk by chunk. A chunk already stored is skipped,
 * so a retry resumes mid-section. When every section has a row, the adaptation
 * is analyzed and marked done.
 */
export async function processAdaptation(
  job: AdaptationJob,
  logger: FastifyBaseLogger,
  deps: AdaptationDeps,
): Promise<void> {
  const [adaptation] = await db
    .select()
    .from(bookAdaptations)
    .where(eq(bookAdaptations.id, job.adaptationId))
    .limit(1);
  if (!adaptation || adaptation.status === "failed" || adaptation.status === "done") return;
  if (adaptation.bookId !== job.bookId) return;

  await db
    .update(bookAdaptations)
    .set({ status: "running", updatedAt: new Date() })
    .where(
      and(eq(bookAdaptations.id, adaptation.id), eq(bookAdaptations.status, "pending")),
    );

  try {
    const [book] = await db.select().from(books).where(eq(books.id, job.bookId)).limit(1);
    if (!book) {
      await markFailed(adaptation.id, "Book not found");
      return;
    }
    const language = baseLanguage(book.language);
    const section = await sectionText(job);
    const target = adaptation.target as AdaptationTarget;
    const chunks = packChunks(section.text);
    const stored = await db
      .select({ order: adaptationChunks.order, text: adaptationChunks.text })
      .from(adaptationChunks)
      .where(
        and(
          eq(adaptationChunks.adaptationId, adaptation.id),
          eq(adaptationChunks.sectionOrder, job.sectionOrder),
        ),
      )
      .orderBy(asc(adaptationChunks.order));
    const have = new Map(stored.map((row) => [row.order, row.text]));

    const statuses = await loadStatuses(book.userId, language);
    const wordRows = await db
      .select({
        word: bookWords.word,
        lemma: bookWords.lemma,
        count: bookWords.count,
        isStopword: bookWords.isStopword,
        properNoun: bookWords.properNoun,
      })
      .from(bookWords)
      .where(eq(bookWords.bookId, book.id));
    const surfaces = new Map(wordRows.map((row) => [row.word, row]));
    const freq = bookFrequencies(wordRows, statuses);
    const stops = stopwordsFor(language);
    const rate = KEEP_RATE[target];

    for (let i = 0; i < chunks.length; i++) {
      if (have.has(i)) continue;
      const source = chunks[i]!;
      const plan = planChunk(classifyChunk(source, language, surfaces, statuses, stops), freq, rate);
      let text = source;
      let usage: { model: string | null; input: number | null; output: number | null; cost: number | null } =
        { model: null, input: null, output: null, cost: null };
      if (!plan.copyThrough) {
        const previous = i === 0 ? null : (have.get(i - 1) ?? null);
        const prompt = buildAdaptationPrompt({
          language,
          target,
          strength: adaptation.strength === "plain" ? "plain" : "light",
          replace: plan.replace,
          names: plan.names,
          reminder: passageReminder(previous),
          text: source,
        });
        const result = await deps.chatJson({
          model: env.OPENROUTER_DEFINITION_MODEL,
          system: prompt.system,
          user: prompt.user,
          schemaName: "adaptation",
          schema: ADAPTATION_JSON_SCHEMA,
          maxTokens: 8000,
          timeoutMs: 180_000,
          providerOpts: ADAPTATION_PROVIDER_OPTS,
        });
        text = adaptationOutputSchema.parse(result.data).text;
        usage = {
          model: result.model,
          input: result.inputTokens,
          output: result.outputTokens,
          cost: result.costUsd,
        };
      }
      const inserted = await db
        .insert(adaptationChunks)
        .values({
          adaptationId: adaptation.id,
          sectionOrder: job.sectionOrder,
          order: i,
          text,
          model: usage.model,
          inputTokens: usage.input,
          outputTokens: usage.output,
          costUsd: usage.cost,
        })
        .onConflictDoNothing()
        .returning({ id: adaptationChunks.id });
      have.set(i, text);
      if (inserted.length > 0 && usage.model) {
        await db
          .update(bookAdaptations)
          .set({
            model: usage.model,
            inputTokens: sql`coalesce(${bookAdaptations.inputTokens}, 0) + ${usage.input ?? 0}`,
            outputTokens: sql`coalesce(${bookAdaptations.outputTokens}, 0) + ${usage.output ?? 0}`,
            costUsd: sql`coalesce(${bookAdaptations.costUsd}, 0) + ${usage.cost ?? 0}`,
            updatedAt: new Date(),
          })
          .where(eq(bookAdaptations.id, adaptation.id));
      }
    }

    const ordered = [...have.entries()].sort((a, b) => a[0] - b[0]).map(([, text]) => text);
    await db
      .insert(adaptationSections)
      .values({
        adaptationId: adaptation.id,
        order: job.sectionOrder,
        title: section.title,
        text: ordered.join("\n\n"),
      })
      .onConflictDoNothing();

    await finishIfComplete(adaptation.id, book.userId, language, logger);
    logger.info(
      { bookId: job.bookId, sectionOrder: job.sectionOrder, chunks: chunks.length },
      "adaptation: section done",
    );
  } catch (err) {
    const deferrals = job.deferrals ?? 0;
    if (deferrals < MAX_DEFERRALS) {
      await deps.requeue(
        { ...job, deferrals: deferrals + 1 },
        { startAfter: RETRY_AFTER_SECONDS },
      );
      logger.error(
        { err, bookId: job.bookId, sectionOrder: job.sectionOrder, deferrals: deferrals + 1 },
        "adaptation: section failed, retrying",
      );
      return;
    }
    const message = err instanceof Error ? err.message : "Adaptation failed";
    await markFailed(adaptation.id, message.slice(0, 500));
    logger.error(
      { err, bookId: job.bookId, sectionOrder: job.sectionOrder },
      "adaptation: section failed",
    );
  }
}

async function sectionText(job: AdaptationJob): Promise<{ title: string | null; text: string }> {
  if (job.text !== undefined) return { title: job.title ?? null, text: job.text };
  const file = await loadBookFile(job.bookId);
  if (!file) throw new Error("This book has no file");
  const parsed = await readEpub(file.data);
  const section = parsed.sections.find((s) => s.order === job.sectionOrder);
  if (!section) throw new Error("Section not found in the book");
  // The XML declaration is not prose. node-html-parser leaves it in the text, and
  // the model would otherwise spend the chunk trying to replace "xml" and "utf".
  const text = section.text.replace(/<\?xml[^>]*\?>/gi, "").trim();
  return { title: section.title ?? null, text };
}

async function loadStatuses(userId: string, language: string): Promise<Map<string, LemmaStatus>> {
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

async function markFailed(id: string, error: string): Promise<void> {
  await db
    .update(bookAdaptations)
    .set({ status: "failed", error, updatedAt: new Date() })
    .where(
      and(eq(bookAdaptations.id, id), inArray(bookAdaptations.status, ["pending", "running"])),
    );
}

/** When every section is stored, lemmatize the result and mark the adaptation done. */
async function finishIfComplete(
  adaptationId: string,
  userId: string,
  language: string,
  logger: FastifyBaseLogger,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [adaptation] = await tx
      .select()
      .from(bookAdaptations)
      .where(eq(bookAdaptations.id, adaptationId))
      .limit(1);
    if (!adaptation || adaptation.status === "done" || adaptation.status === "failed") return;
    const sections = await tx
      .select({ text: adaptationSections.text })
      .from(adaptationSections)
      .where(eq(adaptationSections.adaptationId, adaptationId))
      .orderBy(asc(adaptationSections.order));
    if (sections.length < adaptation.sectionCount) return;

    const [locked] = await tx
      .update(bookAdaptations)
      .set({ status: "done", error: null, updatedAt: new Date() })
      .where(
        and(
          eq(bookAdaptations.id, adaptationId),
          inArray(bookAdaptations.status, ["pending", "running"]),
        ),
      )
      .returning({ id: bookAdaptations.id });
    if (!locked) return;

    const stops = stopwordsFor(language);
    const frequencies = countWords(sections.map((s) => s.text).join("\n\n"), {
      lemmatize: true,
      language,
      detectProperNouns: true,
    });
    const rows = frequencies
      .filter((f) => f.word.length > 1)
      .map((f) => ({
        adaptationId,
        word: f.word,
        lemma: f.lemma ?? null,
        count: f.count,
        isStopword: stops.has(f.word),
        properNoun: f.properNoun ?? null,
      }));
    for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
      await tx.insert(adaptationWords).values(rows.slice(i, i + INSERT_CHUNK));
    }
    logger.info({ adaptationId, userId, words: rows.length }, "adaptation: done");
  });
}
