import { PgBoss } from "pg-boss";
import type { FastifyBaseLogger } from "fastify";
import { sql } from "drizzle-orm";
import { env } from "../env.js";
import { db } from "../db/client.js";
import { indexBook } from "../prepare/indexBook.js";
import { processBook } from "./processBook.js";
import { processAiDefinition, type AiDefinitionJob } from "./processAiDefinition.js";
import {
  processGeneralAiDefinition,
  type GeneralAiDefinitionJob,
} from "./processGeneralAiDefinition.js";
import { processAiSynonyms, type AiSynonymsJob } from "./processAiSynonyms.js";
import { processAdaptation, type AdaptationJob } from "./processAdaptation.js";
import { chatJson } from "../ai/openrouter.js";
import { requestAiSynonyms } from "../ai/synonymService.js";
import type { SynonymsRequest } from "./processAiDefinition.js";

/** On-demand backfill of original text and vocabulary positions. */
export const READING_INDEX_QUEUE = "reading-index";
/** The queue that runs ebook parsing + enrichment off the request path. */
export const PROCESS_BOOK_QUEUE = "process-book";

/** The queue that generates AI contextual definitions via OpenRouter (spec 10/13). */
export const AI_DEFINITION_QUEUE = "ai-definition";

/** The queue that generates context-free AI definitions (no book in context). */
export const AI_WORD_DEFINITION_QUEUE = "ai-word-definition";

/** The queue that generates a word's AI synonyms (spec 15). */
export const AI_SYNONYMS_QUEUE = "ai-word-synonyms";

/** One job per spine section of an adapted book (spec 16). */
export const ADAPTATION_QUEUE = "adapt-book";

/** Daily prune of the usage ledger so `feature_usage_events` stays bounded. */
export const PRUNE_USAGE_QUEUE = "prune-usage-events";

export interface ProcessBookJob {
  bookId: string;
}

export type { AiDefinitionJob, GeneralAiDefinitionJob, AiSynonymsJob, AdaptationJob };

let boss: PgBoss | null = null;

/** A definition waits on this. A failed synonyms attempt is not retried from here. */
const requestSynonyms = (p: SynonymsRequest) =>
  requestAiSynonyms(p.language, p.lemma, p.userId, p.bookId, { retryFailed: false });

/**
 * Start pg-boss against the same Postgres and register the process-book worker.
 * Best-effort: a failure here (e.g. DB not ready in local host dev) is logged,
 * not fatal — the API still serves.
 */
export async function startQueue(logger: FastifyBaseLogger): Promise<void> {
  boss = new PgBoss(env.DATABASE_URL);
  boss.on("error", (err: unknown) => logger.error({ err }, "pg-boss error"));
  await boss.start();
  await boss.createQueue(READING_INDEX_QUEUE, { policy: "exclusive" });
  await boss.work<ProcessBookJob>(READING_INDEX_QUEUE, async jobs => {
    for (const job of jobs) await indexBook(job.data.bookId);
  });
  await boss.createQueue(PROCESS_BOOK_QUEUE);
  await boss.work<ProcessBookJob>(PROCESS_BOOK_QUEUE, async (jobs) => {
    for (const job of jobs) {
      await processBook(job.data.bookId, logger);
    }
  });

  // AI contextual definitions. Deps are injected here (not imported by the worker) so
  // tests can stub the LLM call, and the requeue closure keeps the worker cycle-free.
  await boss.createQueue(AI_DEFINITION_QUEUE);
  await boss.work<AiDefinitionJob>(AI_DEFINITION_QUEUE, async (jobs) => {
    for (const job of jobs) {
      await processAiDefinition(job.data, logger, {
        chatJson,
        requeue: (payload, opts) => getBoss().send(AI_DEFINITION_QUEUE, payload, opts),
        requestSynonyms,
      });
    }
  });

  // Context-free AI definitions (the library-wide word modal). Same injection shape.
  await boss.createQueue(AI_WORD_DEFINITION_QUEUE);
  await boss.work<GeneralAiDefinitionJob>(AI_WORD_DEFINITION_QUEUE, async (jobs) => {
    for (const job of jobs) {
      await processGeneralAiDefinition(job.data, logger, {
        chatJson,
        requeue: (payload, opts) => getBoss().send(AI_WORD_DEFINITION_QUEUE, payload, opts),
        requestSynonyms,
      });
    }
  });

  await boss.createQueue(ADAPTATION_QUEUE);
  await boss.work<AdaptationJob>(ADAPTATION_QUEUE, async (jobs) => {
    for (const job of jobs) {
      await processAdaptation(job.data, logger, {
        chatJson,
        requeue: (payload, opts) => getBoss().send(ADAPTATION_QUEUE, payload, opts),
      });
    }
  });

  await boss.createQueue(AI_SYNONYMS_QUEUE);
  await boss.work<AiSynonymsJob>(AI_SYNONYMS_QUEUE, async (jobs) => {
    for (const job of jobs) {
      await processAiSynonyms(job.data, logger, {
        chatJson,
        requeue: (payload, opts) => getBoss().send(AI_SYNONYMS_QUEUE, payload, opts),
      });
    }
  });

  // Prune usage events older than the largest window (`month`) + margin, daily.
  await boss.createQueue(PRUNE_USAGE_QUEUE);
  await boss.work(PRUNE_USAGE_QUEUE, async () => {
    await db.execute(sql`delete from requesto_pending where expires_at < now()`);
    await db.execute(
      sql`delete from feature_usage_events where created_at < now() - interval '40 days'`,
    );
  });
  await boss.schedule(PRUNE_USAGE_QUEUE, "0 3 * * *");

  logger.info("pg-boss started");
}

export function getBoss(): PgBoss {
  if (!boss) throw new Error("Queue not started");
  return boss;
}

export async function stopQueue(): Promise<void> {
  await boss?.stop();
  boss = null;
}
