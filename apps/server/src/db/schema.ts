import {
  pgTable,
  pgEnum,
  uuid,
  text,
  integer,
  real,
  smallint,
  bigserial,
  boolean,
  timestamp,
  unique,
  index,
  customType,
  jsonb,
} from "drizzle-orm/pg-core";
import { session, user } from "./auth-schema.js";

// Re-export Better Auth tables so the whole schema is reachable from one module.
export * from "./auth-schema.js";

/** Postgres bytea <-> Node Buffer. */
const bytea = customType<{ data: Buffer }>({
  dataType() {
    return "bytea";
  },
});

/**
 * A book, owned by the user who uploaded it (per-user model — no cross-user
 * dedup for now). The frequency list lives in {@link bookWords}.
 */
export const books = pgTable("books", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  author: text("author"),
  translator: text("translator"),
  language: text("language").notNull().default("en"),
  /** EPUB dc:identifier, stored for reference (not a dedup key). */
  identifier: text("identifier"),
  sourceFilename: text("source_filename"),
  /** uploading | uploaded | processing | ready | failed (`uploading` = a direct upload
   * to the bucket that hasn't been confirmed yet). */
  status: text("status").notNull().default("uploaded"),
  error: text("error"),
  chapterCount: integer("chapter_count"),
  tokenCount: integer("token_count"),
  /** Set when the user has triaged this book's unique words. */
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  /** Stamped each time the user opens this book; most-recently-opened sorts the list first. */
  lastOpenedAt: timestamp("last_opened_at", { withTimezone: true }),
  /** Short hash of the cover image in {@link bookCovers}; null when the book has none.
   * Goes into the cover URL, so a changed cover is a new URL and the old one can be
   * cached forever. */
  coverVersion: text("cover_version"),
  /** When the file was last searched for a cover; null = never, which is what the
   * backfill (`make books-covers`) picks up. */
  coverCheckedAt: timestamp("cover_checked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** One distinct word per book with its occurrence count. */
export const bookWords = pgTable(
  "book_words",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    bookId: uuid("book_id")
      .notNull()
      .references(() => books.id, { onDelete: "cascade" }),
    word: text("word").notNull(),
    /** Base form once lemmatization runs (phase 2); null until then. */
    lemma: text("lemma"),
    count: integer("count").notNull(),
    /** CEFR level, set during enrichment (phase 3); null until then. */
    level: text("level"),
    /** One context sentence for this surface form (captured in core); null until then. */
    example: text("example"),
    isStopword: boolean("is_stopword").notNull().default(false),
    /**
     * Capitalization-based proper-noun class (spec 06): `confirmed` (name, ≥2 mid-sentence
     * caps) or `likely` (1 mid-sentence cap); null otherwise. Book-scoped, set by core.
     * `confirmed` names without a vetted level are auto-ignored at processing.
     */
    properNoun: text("proper_noun"),
  },
  (t) => [
    unique("book_words_book_word_uniq").on(t.bookId, t.word),
    index("book_words_book_count_idx").on(t.bookId, t.count),
  ],
);

/**
 * The user's vocabulary state, scoped by language. One row per word the user has
 * classified; an untriaged word has no row (that's the review queue). Cross-book —
 * classify a word once and it's resolved in every book. Matched on
 * {@link bookWords.lemma} ?? {@link bookWords.word}. See spec 05.
 *
 * `status` is a degree of familiarity:
 *  - `learning` — flagged to study (study list / Anki export)
 *  - `known`    — mastered → hidden from the queue
 *  - `ignored`  — never want to see (names, proper nouns) → hidden
 */
export const USER_WORD_STATUSES = ["learning", "known", "ignored"] as const;
export type UserWordStatus = (typeof USER_WORD_STATUSES)[number];

/**
 * Spaced-repetition card state (spec 12). The `srs*` columns on {@link userWords} are
 * meaningful only while `status = 'learning'`:
 *  - `new`        — never reviewed; flows into the daily new-card budget
 *  - `learning`   — running the sub-day learning step ladder
 *  - `review`     — graduated to day-level intervals
 *  - `relearning` — lapsed back to the short relearning ladder
 */
export const SRS_STATES = ["new", "learning", "review", "relearning"] as const;
export type SrsState = (typeof SRS_STATES)[number];

export const userWords = pgTable(
  "user_words",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    language: text("language").notNull(),
    lemma: text("lemma").notNull(),
    status: text("status").notNull(),
    // --- SRS card state (spec 12); meaningful only while status = 'learning'. ---
    /** new | learning | review | relearning ({@link SRS_STATES}). */
    srsState: text("srs_state").notNull().default("new"),
    /** Next due time; null until the card is first scheduled. Drives the due index. */
    srsDue: timestamp("srs_due", { withTimezone: true }),
    /** Last scheduled review interval, in days. */
    srsIntervalDays: real("srs_interval_days").notNull().default(0),
    /** Ease multiplier (SM-2 ease factor). */
    srsEase: real("srs_ease").notNull().default(2.5),
    /** Successful review-phase answers. */
    srsReps: integer("srs_reps").notNull().default(0),
    /** Times the card fell back to relearning. */
    srsLapses: integer("srs_lapses").notNull().default(0),
    /** Index into the learning/relearning step ladder. */
    srsStep: integer("srs_step").notNull().default(0),
    /** Consecutive Good/Easy answers (for auto-graduation to known). */
    srsStreak: integer("srs_streak").notNull().default(0),
    /** Interval before the last lapse, in days (relearning graduation input). */
    srsPreLapseInterval: real("srs_pre_lapse_interval").notNull().default(0),
    /** Last review time; null until first reviewed. */
    srsLastReviewed: timestamp("srs_last_reviewed", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("user_words_user_lang_lemma_uniq").on(t.userId, t.language, t.lemma),
    // The daily "what's due" query: due learning cards for a user, oldest-first.
    index("user_words_due_idx").on(t.userId, t.status, t.srsDue),
  ],
);

/**
 * Which UI surface triggered a status change. `user_words.status` is the *current* state
 * and overwrites in place, so the only way to tell a deliberate study action from a
 * book-page triage correction is to record the origin here:
 *  - `learning` — the cross-book Learning page (the deliberate "I've studied it" action)
 *  - `book`     — a book's review page (triage; learning→known here is a correction, not
 *                 a learned word — see {@link userWordEvents} and the "learned" series)
 */
export const WORD_EVENT_SOURCES = ["book", "learning"] as const;
export type WordEventSource = (typeof WORD_EVENT_SOURCES)[number];

/**
 * Append-only audit log of every {@link userWords} status transition. `user_words` keeps
 * only the latest status (last-write-wins), so this table is the history: it lets us tell
 * that a word went learning → known (and *where* it happened), which `user_words` alone
 * cannot. A word is "learned" when it transitions `learning` → `known` with
 * `source = 'learning'`; a learning→known done from a book page is triage, not learning.
 * No backfill exists for pre-existing words, so history starts accumulating from rollout.
 */
export const userWordEvents = pgTable(
  "user_word_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    language: text("language").notNull(),
    lemma: text("lemma").notNull(),
    /** Status before the change; null when the word had no prior `user_words` row. */
    fromStatus: text("from_status"),
    /** Status after the change; null when the word's row was cleared (deleted). */
    toStatus: text("to_status"),
    source: text("source").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("user_word_events_user_lemma_idx").on(t.userId, t.language, t.lemma),
    // Serves the "learned" timeseries (filter on user+to_status, bucket by time).
    index("user_word_events_learned_idx").on(t.userId, t.toStatus, t.at),
  ],
);

/**
 * Append-only audit of every spaced-repetition grade (spec 12). One row per graded card.
 * `userWords` keeps only the card's *current* SRS state (last-write-wins), so this table
 * is the history: `(rating, elapsedDays, reviewedAt)` per card is exactly what an FSRS
 * optimizer consumes — logging it keeps the FSRS swap a real future option — and it is the
 * source for the review stats (day streak, reviewed today/all-time, avg time between).
 */
export const reviewLog = pgTable(
  "review_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    userWordId: uuid("user_word_id")
      .notNull()
      .references(() => userWords.id, { onDelete: "cascade" }),
    /** 1 Again, 2 Hard, 3 Good, 4 Easy. */
    rating: smallint("rating").notNull(),
    /** SRS state before this grade was applied. */
    stateBefore: text("state_before"),
    /** Days since the card's previous review (FSRS input; also "avg time between"). */
    elapsedDays: real("elapsed_days"),
    /** The interval that had been due (lateness analysis). */
    scheduledDays: real("scheduled_days"),
    /** Interval after applying this grade, in days. */
    intervalAfter: real("interval_after"),
    /** Ease after applying this grade. */
    easeAfter: real("ease_after"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("review_log_user_reviewed_idx").on(t.userId, t.reviewedAt)],
);

/**
 * Per-user settings (spec 12 — the first settings table in the app). One row per user,
 * created lazily on first write; reads fall back to the column defaults when absent.
 */
export const userSettings = pgTable("user_settings", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  /** New cards introduced per daily session. */
  newPerDay: integer("new_per_day").notNull().default(20),
  /** Total cards (new + due) per daily session. */
  maxPerDay: integer("max_per_day").notNull().default(200),
  /** Opt-in: retire a card to `known` once it clears the high recall bar. */
  autoGraduateKnown: boolean("auto_graduate_known").notNull().default(false),
  /** IANA timezone for the day boundary + streak; null → UTC fallback. */
  timezone: text("timezone"),
});

/**
 * The original uploaded file, kept so any worker can (re)process it. The bytes live in
 * object storage when `objectKey` is set, or in `data` otherwise (spec 14); a row always
 * has at least one, and may briefly have both while files are being moved to the bucket.
 * Read and written only through `storage/bookFiles.ts`.
 */
export const bookFiles = pgTable("book_files", {
  bookId: uuid("book_id")
    .primaryKey()
    .references(() => books.id, { onDelete: "cascade" }),
  filename: text("filename").notNull(),
  mimeType: text("mime_type"),
  sizeBytes: integer("size_bytes").notNull(),
  data: bytea("data"),
  /** Key of the object in the bucket; null while the bytes are only in `data`. */
  objectKey: text("object_key"),
  /** Hex SHA-256 of the file; null until the server has first seen the bytes. */
  sha256: text("sha256"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A book's cover image, pulled out of the uploaded file. Stored like the file itself
 * ({@link bookFiles}): in the bucket when one is configured (`objectKey`), else in `data`.
 */
export const bookCovers = pgTable("book_covers", {
  bookId: uuid("book_id")
    .primaryKey()
    .references(() => books.id, { onDelete: "cascade" }),
  /** Sniffed from the image bytes, never taken from the EPUB manifest. */
  mimeType: text("mime_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  /** Pixel width of the stored thumbnail; null while it is still the original image as
   * found in the file (the image library wasn't installed yet) — the backfill shrinks those. */
  width: integer("width"),
  data: bytea("data"),
  objectKey: text("object_key"),
  sha256: text("sha256").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Bundled open CEFR wordlist (spec 03). One row per (language, lemma): the level at
 * which that lemma is first introduced (MIN across POS rows in the source). Loaded once
 * via `db:seed` from data/cefr/en.csv; `book_words.level` is populated by looking words
 * up here. Matched against coalesce(book_words.lemma, book_words.word), so coverage
 * jumps automatically once lemmatization fills `book_words.lemma`.
 */
export const wordLevels = pgTable(
  "word_levels",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    language: text("language").notNull(),
    lemma: text("lemma").notNull(),
    level: text("level").notNull(),
    source: text("source").notNull(),
  },
  (t) => [unique("word_levels_lang_lemma_uniq").on(t.language, t.lemma)],
);

/** One short dictionary sense. Glosses are kept concise; a word has a few. */
export interface WordSense {
  pos: string;
  gloss: string;
  example?: string;
}

/**
 * DEPRECATED — replaced by {@link wordSenses} (one row per sense). Kept in the schema
 * for one release so `db:push` (which runs *before* `db:migrate` at startup) doesn't
 * drop the data before the copy migration (`drizzle/0003_normalize_definitions.sql`)
 * has run. No code reads or writes it anymore; drop it in a follow-up release.
 */
export const definitions = pgTable(
  "definitions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    language: text("language").notNull(),
    lemma: text("lemma").notNull(),
    senses: jsonb("senses").notNull().$type<WordSense[]>(),
    source: text("source").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("definitions_lang_lemma_uniq").on(t.language, t.lemma)],
);

/**
 * Normalized dictionary: **one row per sense** (spec 03, normalized for the AI-definition
 * feature). Two kinds of rows share the table:
 *  - `bookId IS NULL` — shared dictionary senses (Open English WordNet via
 *    `make dict-update`, or the Free Dictionary fallback), global per (language, lemma).
 *  - `bookId` set + `ai = true` — an AI-generated contextual sense for that lemma *in
 *    that book* (source `ai`; the job state lives in {@link aiDefinitions}).
 * `idx` preserves sense order within its (language, lemma, bookId) group.
 */
export const wordSenses = pgTable(
  "word_senses",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    language: text("language").notNull(),
    lemma: text("lemma").notNull(),
    bookId: uuid("book_id").references(() => books.id, { onDelete: "cascade" }),
    idx: integer("idx").notNull().default(0),
    pos: text("pos").notNull(),
    gloss: text("gloss").notNull(),
    example: text("example"),
    /** 'oewn-2025' | 'freedict' | 'ai' — provenance. */
    source: text("source").notNull(),
    ai: boolean("ai").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("word_senses_lang_lemma_idx").on(t.language, t.lemma),
    index("word_senses_book_lemma_idx").on(t.bookId, t.lemma),
  ],
);

/**
 * Free Dictionary fallback bookkeeping: a row = "we asked the API about this lemma and
 * got a definitive answer" (found, or definitively absent). Replaces the old
 * `definitions` row-with-empty-senses negative cache — in the normalized table an
 * absent word has zero {@link wordSenses} rows, which alone can't be told apart from
 * "never fetched". Transient API errors record nothing, so they retry later. The unique
 * key also serializes concurrent fetches (first insert wins → only it writes senses).
 */
export const definitionFetches = pgTable(
  "definition_fetches",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    language: text("language").notNull(),
    lemma: text("lemma").notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("definition_fetches_lang_lemma_uniq").on(t.language, t.lemma)],
);

export type Book = typeof books.$inferSelect;
export type NewBook = typeof books.$inferInsert;
export type BookWord = typeof bookWords.$inferSelect;
export type NewBookWord = typeof bookWords.$inferInsert;
export type UserWord = typeof userWords.$inferSelect;
export type NewUserWord = typeof userWords.$inferInsert;
export type UserWordEvent = typeof userWordEvents.$inferSelect;
export type NewUserWordEvent = typeof userWordEvents.$inferInsert;
/**
 * A user's own definitions/notes on a word, scoped to one book — the word may carry a
 * specific meaning in that book's context. A word may have **several** rows per
 * (user, book, lemma) — the user can add multiple definitions; in a book-scoped view
 * they replace the AI/dictionary definition. Keyed by the base form (lemma), addressed
 * individually by `id` for edit/delete.
 */
export const wordNotes = pgTable(
  "word_notes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    bookId: uuid("book_id")
      .notNull()
      .references(() => books.id, { onDelete: "cascade" }),
    lemma: text("lemma").notNull(),
    note: text("note").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("word_notes_user_book_lemma_idx").on(t.userId, t.bookId, t.lemma)],
);

/**
 * Append-only log of dictionary lookups: one row each time the user opens a word from a
 * book's dictionary page while reading. Opening the same word from a triage surface (the
 * book page, vocabulary) is not a lookup and writes nothing. Keyed by the base form, like
 * {@link userWords}, so "how often did I have to look this up" reads across books.
 * `bookId` goes null when the book is deleted — the history describes the reader, not
 * the book, so it outlives it.
 */
export const wordLookups = pgTable(
  "word_lookups",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    bookId: uuid("book_id").references(() => books.id, { onDelete: "set null" }),
    language: text("language").notNull(),
    lemma: text("lemma").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("word_lookups_user_lemma_idx").on(t.userId, t.language, t.lemma),
    index("word_lookups_user_at_idx").on(t.userId, t.at),
  ],
);

/**
 * AI contextual-definition job state, one row per (book, lemma) — spec 10's
 * "strongest paid hook", generated by the `ai-definition` pg-boss queue via OpenRouter.
 * The unique key is the dedupe + never-regenerate backbone: a `done` row is immutable
 * (its senses live in {@link wordSenses} with `ai = true`); only a `failed` row may be
 * flipped back to `pending` (manual retry). Books are per-user, so bookId implies the
 * owner. Model/token/cost columns are the per-use audit trail for a paid feature.
 */
export const AI_DEFINITION_STATUSES = ["pending", "done", "failed"] as const;
export type AiDefinitionStatus = (typeof AI_DEFINITION_STATUSES)[number];

export const aiDefinitions = pgTable(
  "ai_definitions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    bookId: uuid("book_id")
      .notNull()
      .references(() => books.id, { onDelete: "cascade" }),
    lemma: text("lemma").notNull(),
    status: text("status").notNull().default("pending"),
    error: text("error"),
    model: text("model"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    costUsd: real("cost_usd"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("ai_definitions_book_lemma_uniq").on(t.bookId, t.lemma)],
);

/**
 * Context-free AI definition job state: one row per (language, lemma), independent of
 * any book. The contextual twin ({@link aiDefinitions}) hangs off a book and dies with
 * it; this one describes the word itself, so it has no book FK and outlives every book
 * it was ever requested from. Its senses live in {@link wordSenses} with a null
 * `bookId` and `ai = true`, which is what separates them from the shared dictionary.
 * The row is global on purpose: the word means the same for everyone, so the first
 * user's generation serves the rest (metering still bills whoever triggered it).
 */
export const aiWordDefinitions = pgTable(
  "ai_word_definitions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    language: text("language").notNull(),
    lemma: text("lemma").notNull(),
    /** pending | done | failed ({@link AI_DEFINITION_STATUSES}). */
    status: text("status").notNull().default("pending"),
    error: text("error"),
    model: text("model"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    costUsd: real("cost_usd"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("ai_word_definitions_lang_lemma_uniq").on(t.language, t.lemma)],
);

export type AiWordDefinition = typeof aiWordDefinitions.$inferSelect;
export type NewAiWordDefinition = typeof aiWordDefinitions.$inferInsert;

/**
 * AI synonyms for a word (spec 15): one row per (language, lemma), shared by every book
 * and every user, like {@link aiWordDefinitions}. A book may lend its sentences to the
 * prompt, but the synonyms describe the word in general, so the row has no book FK.
 * Same lifecycle as the definition jobs: `done` is immutable, only `failed` is retried.
 * `synonyms` is set once `done`, best first, and may be empty: a word with no close
 * synonym gets none rather than loose ones.
 */
export const aiWordSynonyms = pgTable(
  "ai_word_synonyms",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    language: text("language").notNull(),
    lemma: text("lemma").notNull(),
    /** pending | done | failed ({@link AI_DEFINITION_STATUSES}). */
    status: text("status").notNull().default("pending"),
    synonyms: text("synonyms").array(),
    error: text("error"),
    model: text("model"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    costUsd: real("cost_usd"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("ai_word_synonyms_lang_lemma_uniq").on(t.language, t.lemma)],
);

export type WordLevel = typeof wordLevels.$inferSelect;
export type NewWordLevel = typeof wordLevels.$inferInsert;
export type Definition = typeof definitions.$inferSelect;
export type NewDefinition = typeof definitions.$inferInsert;
export type WordSenseRow = typeof wordSenses.$inferSelect;
export type NewWordSenseRow = typeof wordSenses.$inferInsert;
export type AiDefinition = typeof aiDefinitions.$inferSelect;
export type NewAiDefinition = typeof aiDefinitions.$inferInsert;
export type WordNote = typeof wordNotes.$inferSelect;
export type NewWordNote = typeof wordNotes.$inferInsert;
export type WordLookup = typeof wordLookups.$inferSelect;
export type NewWordLookup = typeof wordLookups.$inferInsert;
export type ReviewLog = typeof reviewLog.$inferSelect;
export type NewReviewLog = typeof reviewLog.$inferInsert;
export type UserSettings = typeof userSettings.$inferSelect;
export type NewUserSettings = typeof userSettings.$inferInsert;

// ── Usage limits / paid-feature gating (spec 13) ──────────────────────────────

/**
 * The rolling windows a usage limit can be expressed over. A closed, stable set,
 * and `feature_limits` is hand-edited via migration SQL, so it's a DB enum: a typo
 * like `hourly` fails at write time instead of silently dropping a limit.
 */
export const USAGE_WINDOWS = ["minute", "hour", "day", "month"] as const;
export type UsageWindow = (typeof USAGE_WINDOWS)[number];
export const usageWindow = pgEnum("usage_window", USAGE_WINDOWS);

/**
 * Per-feature usage policy. One row per (slug, window); a feature may carry any
 * combination of windows (e.g. 5/min AND 120/hour). Absence of a (slug, window)
 * row = that window isn't enforced; zero rows for a slug = unlimited (fail-open).
 * The slug is a plain text column validated against the code registry
 * (`usage/features.ts`) — adding a feature must not require a DB migration.
 * Policy is adjustable directly in the DB and shipped via journaled migrations.
 */
export const featureLimits = pgTable(
  "feature_limits",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    slug: text("slug").notNull(),
    window: usageWindow("window").notNull(),
    /** Max allowed events within the trailing window. */
    maxCount: integer("max_count").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("feature_limits_slug_window_uniq").on(t.slug, t.window)],
);

/**
 * Append-only usage ledger: one row per consumed use of a metered feature. Windowed
 * counts (`count(*) WHERE created_at >= now() - interval 'X'`) enforce the policy, and
 * the log doubles as the future per-use billing/audit trail. Bounded by a daily prune
 * job (see `queue/boss.ts`). The (user, slug, created_at) index serves every count.
 */
export const featureUsageEvents = pgTable(
  "feature_usage_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("feature_usage_events_user_slug_at_idx").on(t.userId, t.slug, t.createdAt)],
);

export type FeatureLimit = typeof featureLimits.$inferSelect;
export type NewFeatureLimit = typeof featureLimits.$inferInsert;
export type FeatureUsageEvent = typeof featureUsageEvents.$inferSelect;
export type NewFeatureUsageEvent = typeof featureUsageEvents.$inferInsert;

// ── Adapted reading (spec 16) ─────────────────────────────────────────────────

export const ADAPTATION_STATUSES = ["pending", "running", "done", "failed"] as const;
export type AdaptationStatus = (typeof ADAPTATION_STATUSES)[number];

export const ADAPTATION_TARGETS = ["approximate", "lower", "higher", "lowest"] as const;
export type AdaptationTarget = (typeof ADAPTATION_TARGETS)[number];

/**
 * One adaptation of a book. Asking again reuses the row and replaces its sections.
 * `strength` is how plain the replacements are, chosen from the source overlap.
 */
export const bookAdaptations = pgTable(
  "book_adaptations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    bookId: uuid("book_id")
      .notNull()
      .references(() => books.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("pending"),
    target: text("target").notNull(),
    /** `light` (near-synonyms) or `plain` (very common substitutes). */
    strength: text("strength").notNull(),
    /** Spine sections this generation is expected to write. Done when that many exist. */
    sectionCount: integer("section_count").notNull(),
    error: text("error"),
    model: text("model"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    costUsd: real("cost_usd"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("book_adaptations_book_uniq").on(t.bookId)],
);

/** One spine section. `text` is the stitch of that section's chunks. */
export const adaptationSections = pgTable(
  "adaptation_sections",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    adaptationId: uuid("adaptation_id")
      .notNull()
      .references(() => bookAdaptations.id, { onDelete: "cascade" }),
    order: integer("order").notNull(),
    title: text("title"),
    text: text("text").notNull(),
  },
  (t) => [unique("adaptation_sections_order_uniq").on(t.adaptationId, t.order)],
);

/**
 * One model call (or a copy-through) inside a section. A retry skips rows already
 * written. Dropped when the user asks for a new generation.
 */
export const adaptationChunks = pgTable(
  "adaptation_chunks",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    adaptationId: uuid("adaptation_id")
      .notNull()
      .references(() => bookAdaptations.id, { onDelete: "cascade" }),
    sectionOrder: integer("section_order").notNull(),
    order: integer("order").notNull(),
    text: text("text").notNull(),
    model: text("model"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    costUsd: real("cost_usd"),
  },
  (t) => [
    unique("adaptation_chunks_order_uniq").on(t.adaptationId, t.sectionOrder, t.order),
  ],
);

/** Frequency list of the adaptation only. Rebuilt after each generation. */
export const adaptationWords = pgTable(
  "adaptation_words",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    adaptationId: uuid("adaptation_id")
      .notNull()
      .references(() => bookAdaptations.id, { onDelete: "cascade" }),
    word: text("word").notNull(),
    lemma: text("lemma"),
    count: integer("count").notNull(),
    isStopword: boolean("is_stopword").notNull().default(false),
    properNoun: text("proper_noun"),
  },
  (t) => [unique("adaptation_words_word_uniq").on(t.adaptationId, t.word)],
);

export type BookAdaptation = typeof bookAdaptations.$inferSelect;
export type AdaptationSection = typeof adaptationSections.$inferSelect;
export type AdaptationChunk = typeof adaptationChunks.$inferSelect;

export const requestoConnections = pgTable("requesto_connections", {
  userId: text("user_id").primaryKey().references(() => user.id, { onDelete: "cascade" }),
  id: uuid("id").notNull().unique().defaultRandom(),
  revision: uuid("revision").notNull().defaultRandom(),
  ownerId: integer("owner_id").notNull().unique(),
  displayName: text("display_name"),
  timezone: text("timezone").notNull(),
  encrypted: bytea("encrypted").notNull(),
  checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
});

export const requestoPending = pgTable("requesto_pending", {
  id: uuid("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  sessionId: text("session_id").notNull().references(() => session.id, { onDelete: "cascade" }),
  previous: uuid("previous"),
  ownerId: integer("owner_id").notNull(),
  displayName: text("display_name"),
  timezone: text("timezone").notNull(),
  encrypted: bytea("encrypted").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

export interface ReadingManifest {
  pages: number[];
  sections: { title: string; page: number; offset: number }[];
  forms: { word: string; lemma: string; level: string | null }[];
  pdf: boolean;
}

export const readingIndexes = pgTable("reading_indexes", {
  bookId: uuid("book_id").primaryKey().references(() => books.id, { onDelete: "cascade" }),
  revision: text("revision").notNull(),
  manifest: jsonb("manifest").$type<ReadingManifest>().notNull(),
});

export const readingBlocks = pgTable("reading_blocks", {
  bookId: uuid("book_id").notNull().references(() => readingIndexes.bookId, { onDelete: "cascade" }),
  start: integer("start_offset").notNull(),
  end: integer("end_offset").notNull(),
  content: bytea("content").notNull(),
  tokens: bytea("tokens").notNull(),
}, t => [unique().on(t.bookId, t.start)]);

export interface ReadingPosition {
  startPage: number;
  endPage: number;
  page: number;
  start: number;
  end: number;
  confirmed: number | null;
  skip: { start_page: number; end_page: number; start?: number; end?: number }[];
  pagesRead: number | null;
  gaps: boolean;
  remote: { bookId: number; readId: number; title: string } | null;
}

export const readingSelections = pgTable("reading_selections", {
  bookId: uuid("book_id").primaryKey().references(() => readingIndexes.bookId, { onDelete: "cascade" }),
  connectionId: uuid("connection_id").references(() => requestoConnections.id, { onDelete: "cascade" }),
  revision: uuid("revision").notNull().defaultRandom(),
  position: jsonb("position").$type<ReadingPosition>().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const readingRecapBlocks = pgTable("reading_recap_blocks", {
  key: text("key").primaryKey(),
  bookId: uuid("book_id").notNull().references(() => readingSelections.bookId, { onDelete: "cascade" }),
  excerpts: jsonb("excerpts").$type<string[]>().notNull(),
}, t => [index("reading_recap_blocks_book_idx").on(t.bookId)]);

export const readingRecaps = pgTable("reading_recaps", {
  key: text("key").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  bookId: uuid("book_id").notNull().references(() => readingSelections.bookId, { onDelete: "cascade" }),
  eventId: uuid("event_id").notNull(),
  mode: text("mode").notNull(),
  result: text("result"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
