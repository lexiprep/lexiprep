# lexiprep — project guide

Pre-reading vocabulary extractor for ebooks: EPUB → frequency-sorted, level-filtered,
known-words-aware word list to study *before* reading (LingQ-like, but front-loaded).
English first, Spanish later. Open source, self-hostable. Full design in `docs/specs/`.

Cursor CLI is the primary agent for this repository; Claude Code reads the same content through the `CLAUDE.md` stub.

## How to work in this repo

- **Valeriu is the lead developer and directs the work.** Do exactly the task asked —
  no more. Do **not** write unrequested implementation code or widen scope; present a
  plan/options and get an explicit go-ahead first. When in doubt, ask rather than build.
  (Saving specs ≠ building the feature.)
- Confirm before anything outward-facing or hard to reverse.

## Architecture & key decisions

- **Two separate repos.** This repo is the **app**. The extraction engine lives in its
  own reusable, open-source repo — **`lexiprep-core`** (package `@lexiprep/core`, MIT) —
  and is consumed as a dependency. Do not vendor pipeline logic here; contribute it to
  `lexiprep-core`.
- **App layout:** `apps/server` (Fastify 5, Drizzle + Postgres, pg-boss) and `apps/web`
  (React 19 + Vite), both depending on `@lexiprep/core`. Skeleton scaffolded.
- **Postgres + Drizzle** (not SQLite) and **multi-user from day one.** "Self-hostable"
  here means **multi-tenant** — it may serve a family, a group of friends, or paid
  subscriptions. Avoid choices that cap horizontal scale; flag any that do.
- **pg-boss** for background jobs (parsing/enrichment), running on Postgres — no Redis.
- **EPUB and PDF** supported (MOBI deferred). EPUB "filter by pages" maps to chapter/spine
  ranges; PDF maps to real page ranges (`@lexiprep/core` reads one section per page).

## Conventions

- TypeScript, ESM, `NodeNext` (server) / `Bundler` (web), strict. pnpm workspace (`apps/*`).
- Default branch `master` — day-to-day work and production both run off it, and pushing
  to it deploys (see **Deploying**). `develop` is stale (last touched 2026-08-03) and unused.
- **Never commit ebooks** — `*.epub` is gitignored; test books are local-only and often
  copyrighted.
- **Modals must use `<ModalOverlay>`** (`apps/web/src/components/ModalOverlay.tsx`) — never
  hand-roll a `.modal-overlay` backdrop. It owns the backdrop, click-to-close, and the body
  scroll lock (`useBodyScrollLock`), so the page behind an open modal can never scroll. This
  is a hard rule for every current and future modal.
- **Phone word-list filters open in a modal, and the page shows what is on.** At
  ≤640px the book page, vocabulary, and all-books list do not render an inline filter
  toolbar. A **Filters** button opens them through `FilterSheet`
  (`apps/web/src/components/FilterSheet.tsx`), which uses `<ModalOverlay>`. Every filter
  that is not at its default is listed under that button — not beside it — so a
  narrowed list never looks unfiltered. Desktop keeps the inline toolbar. New word
  lists follow the same split — do not add another inline mobile filter bar.
- **Local DB access goes through the `lexiprep-db` MCP server** (`mcp__lexiprep-db__*` —
  `pg_execute_query` for reads, `pg_execute_sql`/`pg_execute_mutation` for writes), never
  `docker exec … psql` or a host `psql`. This is the standard way to inspect or modify the
  dev database; use it for ad-hoc queries, schema checks, and seeding/verification.

## Commands

```
make up      # Docker: Postgres + server + web (migrations run on start)
make down    # stop & remove
make build   # build images
make test    # run all tests; optional: make test filter=<name>
```

`@lexiprep/core` is consumed as a published **npm dependency** (`^0.1.0`), so no sibling
checkout is needed in dev or prod; installs use `--frozen-lockfile` (the lockfile must be
committed). To hack on the engine locally, `pnpm link` a `lexiprep-core` checkout. Host dev
without Docker also works: `pnpm install && pnpm -r dev`. Releasing core: bump its version,
push a `vX.Y.Z` tag → the release workflow publishes to npm via OIDC; then bump the app's
`@lexiprep/core` range.

### Deploying

Production lives at `/srv/lexiprep` on the server and is deployed with `make deploy` there:
`git pull --ff-only`, rebuild the images, recreate `server`/`web`/`backup`, then `make
migrate`. Pushing to `master` runs that same command over SSH
(`.github/workflows/deploy.yml`) — the workflow does nothing else, and production secrets
stay in the `.env` on the box.

**A deploy never installs dependencies.** `node_modules` lives in the persisted `nm_root`,
`nm_server` and `nm_web` volumes, and only `make install` repopulates them. So whenever a
change touches `package.json` or `pnpm-lock.yaml` — adding, removing or bumping anything,
including the `@lexiprep/core` range — say so explicitly and tell Valeriu that `make
install` has to be run manually on the production box, or the deploy will ship the new code
against the old `node_modules`. Never run `make install` against production on your own.

## Status

- Phase 1 (core extraction) done — separate `lexiprep-core` repo (`@lexiprep/core` + CLI,
  tested).
- App **skeleton** scaffolded & verified: Fastify (`/health`, `/api/demo` using core),
  Drizzle + Postgres, pg-boss, Vite/React web. `make up` brings the whole stack up
  healthy in Docker (db + server + web), DB connected, core working in-container.
- **Auth + data model + upload→analyze** done (`docs/specs/04`): Better Auth
  (email+password, no verify) on Fastify; Drizzle schema (`user/session/account/
  verification` + `books`/`book_files`/`book_words`/`known_words`, **per-user**).
  `POST /api/books` (multipart) → pg-boss `process-book` → `@lexiprep/core` →
  `GET /api/books[/:id[/words]]` (stopwords + triaged words hidden). Verified host + Docker.
  Note: do NOT add `@better-auth/cli` (its version lags and breaks `better-call`).
- **Review loop + known/learning words** done (`docs/specs/05`): `known_words`
  unified into **`user_words(status: learning|known|ignored)`**, cross-book. Batched
  triage — `POST /api/books/:id/review` (`{words, learning}` → flagged=learning,
  rest=known; or `{finish:true}`), `GET …/words` excludes all triaged + returns
  level/example/status, `GET …/words/:word` (modal detail; lazy definition slot),
  `GET|POST|DELETE /api/words` (vocabulary mgmt). Verified end-to-end in Docker.
- **Web UI (initial)** done: React 19 + Vite, React Router, TanStack Query +
  **TanStack Table**, Better Auth React client. Pages: login/signup, books
  (upload + status polling), book review table. Table does **server-side
  multi-column sort** (shift-click headers → `?sort=level:desc,count:desc`) and a
  **CEFR `minLevel` filter** (`?minLevel=A2`), batched review (20/50/100, "Mark
  reviewed", "Finish book"), click-a-word **modal** (mark known/learning/ignored;
  lazy-definition slot). Verified end-to-end in a real browser (Playwright).
  Server `GET …/words` gained `sort` + `minLevel` params for this.
- **CEFR levels + lemmatization** done (`docs/specs/03`, `02`): `@lexiprep/core` computes
  a base-form `lemma` per word (`wink-lemmatizer`, opt-in `analyzeBook(b,{lemmatize:true})`).
  Bundled CEFR wordlist (`apps/server/data/cefr/en.csv`, **8,679 lemmas A1–C2** from
  CEFR-J + Octanove; CC BY-SA — see `NOTICE.md`) → `word_levels` table via `pnpm db:seed`
  (wired into Docker startup; also backfills existing books). `process-book` sets
  `book_words.level` by `coalesce(lemma, word)`, so inflected forms level via their base
  (`men`→man→A1, `suitors`→suitor→C1). Activates the level sort/filter. Regenerate the
  wordlist: `pnpm --filter @lexiprep/server exec tsx scripts/build-cefr-csv.ts`.
- **Conjugation grouping + review UX** done: `GET …/words` groups by `coalesce(lemma,word)`
  — one row per base form, counts summed (`say` 396), sorted/filtered/paginated over groups;
  modal lists every surface form; review/known key on the lemma. Response also returns
  `stats {total, remaining, filtered}` (shown in the header; replaced the unclear "tokens").
  Web table: checkbox moved right + accent-colored/larger, **Mark reviewed** moved to a
  bottom bar, mobile-responsive. Verified in browser (desktop + mobile).
- **Definitions** done (`docs/specs/03`): bundled offline dictionary in a `definitions`
  (language, lemma, senses jsonb) table — **74,441 lemmas** from **Open English WordNet 2025**
  (CC BY 4.0). Loaded/refreshed by **`make dict-update`** (`apps/server/scripts/build-definitions.ts`):
  downloads the zip, unzips in-Node (jszip), joins entries→synsets, **upserts** (never deletes →
  zero-downtime; re-runnable). Not run on startup (10 MB) — run once after `make up`. The modal
  shows up to 5 concise senses (POS + gloss + example) via `getWordDetail`.
- **Definition fallback + per-book notes** done: words missing from WordNet fall back to the
  **Free Dictionary API** (`dictionaryapi.dev`, Wiktionary) on modal-open, cached into
  `definitions` (source `freedict`, negatives too → fetched at most once). Per-book user notes
  in `word_notes(user, book, lemma)` — `PUT/DELETE /api/books/:id/words/:word/note`, shown/edited
  in the modal as an addition (not override). Modal UX: status buttons **toggle** (click the
  active one to undo), forms inline, action buttons pinned in a scroll-fixed footer.
- **Review stages + mass-ignore** done: `reviewBatch` takes `rest: known|ignored` →
  "Mark reviewed" (rest known) and **"Ignore rest"** (rest ignored, for junk) sit together at
  the bottom. Stats gained `unleveled`; the book opens with a **first-stage gate** — until the
  untriaged unleveled words (level "—": names/rare words, queried via the `none` sentinel) are
  cleared, the leveled review is blocked. **"Finish book"** moved to the top with a danger
  **ConfirmDialog** (high-stakes). NOTE: the FE (BookPage, LevelRange, LearningPage, nav) is
  being actively co-developed by the user — coordinate before large rewrites.
- **Triage view filter** done: `getBookWords`/stats take `status` (`""`/untriaged default →
  "to review"; `all`; `known`/`learning`/`ignored`). Default list shows only untriaged words;
  a toolbar **View** select (To review / All words / Known / Learning / Ignored) shows any
  subset at any time — and is always visible (so "All words" escapes the junk gate). Replaced
  the old `includeTriaged` checkbox; `includeTriaged=true` kept as a server alias for `all`.
- **Single-character words dropped** done: single-char tokens ("a"/"I", OCR/list debris,
  split clitics) aren't words. `@lexiprep/core` **>=0.5.0** filters them in the tokenizer
  (so frequencies/examples/proper-noun stats/token count all skip them); `processBook` and
  `POST /api/words` also guard against them app-side. Introduced a **tracked drizzle data
  migration** (`apps/server/drizzle/0000_cleanup_single_char_words.sql`, journaled via
  `drizzle.__drizzle_migrations` → runs once per env) deleting single-char rows from
  `book_words`/`user_words`/`word_notes`. **`pnpm db:migrate`** now runs on startup after
  `db:push` (docker-compose dev `command` + prod `make migrate`). This is the first use of
  drizzle's migrate journal — schema is still managed by `db:push`; `drizzle/` is for
  data/one-off migrations only.
- **All-books view + cross-book counts** done: `GET /api/words/library` (`getLibraryWords`
  /`getLibraryWordStats`) rolls every book of one language into a single frequency list —
  same grouping, triage views, CEFR range, search, sort and paging as `GET /books/:id/words`,
  plus `bookCount` (sortable as `books:`) and a representative book for the modal. Web: an
  **"All books" card pinned first** in the book grid (its counts are unions, not sums —
  fetched with `limit=0`) opening `/books/all` (`AllBooksPage`), a lean table with per-row
  triage (cross-book already, so a word marked here is resolved everywhere); the per-book
  review machinery (fixed batches, unleveled gate, "Finish book") stays on the book page.
  Vocabulary gained an **"In books"** column and a **total-count filter** (`minCount`/
  `maxCount` in a `CountRange` dropdown) which always reads the **library-wide** total, even
  with a book filter on — `vocabScope` joins a second unscoped rollup only in that case, and
  rows carry `totalCount` beside the in-view `count`. `getWordDetail` returns `library`
  (total, book count, per-book breakdown), shown in the word modal.
- **Context-free AI meanings + word-modal fixes** done: a second AI pipeline for a word
  with **no book in context** — `ai_word_definitions(language, lemma)` (no book FK, so it
  outlives every book), its own queue `ai-word-definition`, its own prompt (ordered by how
  common a meaning is, no book/examples) and its own metered slug
  `ai-word-definition-general` (drizzle `0005`, 10/min + 120/hour). Senses land in
  `word_senses` with a **null `bookId` + `ai = true`**; the two dictionary lookups gained
  `ai = false` so AI senses can never be served as WordNet/Wiktionary. Rows are global —
  the first requester pays, everyone reuses. `POST /api/words/:lemma/ai-definition`;
  `getWordDetail` returns `generalAiDefinition` beside the book's `aiDefinition`, and the
  modal picks by scope (a library-wide modal shows "AI meanings", which replace the
  dictionary as the book one already does; a book modal is unchanged).
  Fixed alongside: the Free Dictionary fallback ran **inline in the word detail with no
  timeout**, so a slow upstream (measured at ~20s per word, answering 522) hung the whole
  modal on every open — a transient failure caches nothing, so it never stopped repeating.
  It now aborts at `FREEDICT_TIMEOUT_MS` (3s), and the detail carries `definitionStatus`
  (`ok`/`absent`/`unavailable`) so a failed lookup no longer renders as "no definition
  found for this word". The AI button also flips to "generating" on click instead of
  waiting for that refetch, which is why it stayed clickable and could be fired twice.
- **Mobile vocabulary fixes** done: the words table's header cells carried their own
  horizontal padding while the body row carried it on the row, so every header label sat
  14px right of its column (and the last was clipped) — the row owns it now, on both.
  A long book title also widened the toolbar past the viewport and scrolled the page (a
  native select sizes to its widest option and a flex item won't shrink below that);
  `.toolbar .ctl` now shrinks instead.
- **Book dictionary + lookup log** done: `/books/:id/dictionary` (`DictionaryPage`, opened
  from the book page) is the while-reading view — rendered **outside `Layout`** (no nav),
  one search box, matches as a plain list, the book page's `WordModal` for the meaning.
  `GET /api/books/:id/dictionary?q=` (`searchBookDictionary`) searches every non-stopword
  of the book whatever its triage status and matches the base form **or any surface form**
  (`strode` → `stride`); exact match first, then frequency. Opening a word there posts to
  `POST /api/books/:id/words/:word/lookups` → append-only `word_lookups` (`bookId` set null
  on book delete, so the history survives). Opens from triage surfaces are not lookups.
  The log is read by one page only (below); nothing else shows lookup counts.
  Tuned for a **phone lying beside the book**: the screen is kept awake (`useWakeLock`),
  the open word lives in **router location state**, so the back gesture closes it instead
  of leaving the page, Enter pressed before the matches land is honoured when they do, the
  keyboard is dropped while a word is open, and in the dark theme the page goes true black
  (`.dict-mode` on `<html>`) with larger type for the word and its meaning.
- **Word modal closing**: backdrop click and Escape close it again (Escape is ignored
  inside a note field); on phones, where it fills the screen, a **Close** button sits in
  the pinned footer within thumb reach.
- **Lookups page** done: `/lookups` (`LookupsPage`, in the nav) rolls `word_lookups` up per
  word — `GET /api/words/lookups` (`listLookups`/`countLookups`): times looked up, last
  looked up, level, status, and occurrences in the books in scope (library-wide, or one
  book with `bookId`). Sortable by `lookups|last|count|word|level`, filterable by book,
  status (`new` = never triaged) and search. It is its own page, not a Vocabulary tab,
  because Vocabulary lists `user_words` and a looked-up word may never have been triaged.
  Opening a word here is **not** a lookup. A word whose every book was deleted keeps its
  row with no book to open. Phone layout shows word / looked up / last only.
- **Book files in object storage — phase 1** done (`docs/specs/14`): with an S3-compatible
  bucket configured (`R2_*`; prod maps the backup's `BACKUP_R2_*` onto them, prefix
  `books/`), uploaded files live there and `book_files` holds only `object_key` + `sha256`
  — `data` is nullable now. Unconfigured (dev, tests) they stay in Postgres as before.
  **Every read/write of a book file goes through `apps/server/src/storage/bookFiles.ts`**
  (`storeBookFile` / `loadBookFile` / `deleteBookObject`); never select `book_files.data`
  directly. `loadBookFile` falls back to the Postgres bytes if a bucket read fails.
  Files ≤ 50 MB still go through `POST /api/books`; larger ones (cap
  `BOOK_UPLOAD_MAX_BYTES`, 500 MB) go **browser → bucket** on a signed URL:
  `POST /api/books/uploads` (book in status `uploading`) → PUT → `POST
  /api/books/:id/uploads/complete` (server HEADs the object, never trusts the browser).
  That path needs a CORS rule on the bucket allowing PUT from `WEB_ORIGIN`. The S3 client
  is `aws4fetch` behind `storage/s3.ts`, **imported lazily** so a deploy that lacks the
  dependency still boots. A book's object is deleted with the book; nothing else in the
  bucket is ever cleaned up by the app.
- **Book files in object storage — phase 2** done: **`make books-to-r2`** (prod;
  `apps/server/scripts/books-to-r2.ts` → `storage/migrateBookFiles.ts`) copies every file
  still only in Postgres to the bucket. Each one is uploaded, **read back and compared**
  (size + SHA-256) before `object_key` is recorded; `data` is left in place, so it is
  re-runnable and a failed file changes nothing. `args="--dry-run"` lists, `args="--book
  <id>"` does one book. It ends with a manifest (one JSON line per object) to check
  against the bucket listing, and exits non-zero on any failure.
- **Book files in object storage — phase 3** done: **`make books-prune-db`** (prod;
  `scripts/prune-book-files.ts` → `pruneBookFileBytes`) sets `book_files.data` to NULL
  for files in the bucket, then runs `VACUUM FULL book_files` to give the disk back. It
  is a **dry run unless `args="--yes"`**. Every row is re-verified first — the object is
  downloaded again and compared (size + SHA-256) with the Postgres bytes — and anything
  not proven identical is kept, with a non-zero exit. Run `make backup` beforehand and
  keep that dump: it is the last one containing the files. After this the bucket holds
  the only copy of each book.
- **AI synonyms** done (`docs/specs/15`): the word modal's **Synonyms** section, after the
  meaning and only once there is one to read (an AI definition in scope, or the user's own).
  Up to five, best first, one flat list per word, shared by every book and user in
  `ai_word_synonyms(language, lemma)`; an empty list is a valid answer. Never harder than
  the word: the prompt carries its CEFR level and `keepNoHarder` drops one-word synonyms
  above it (A1-A2 always pass) or missing from the CEFR list. Own prompt
  (`ai/synonymPrompt.ts`, no count in the prose), own queue `ai-word-synonyms`, own
  metered slug (drizzle `0006`, 10/min + 120/hour). Both definition workers request the
  synonyms when they finish (`requestSynonyms` is injected; a failure there never fails the
  definition); `POST /api/words/:lemma/ai-synonyms` (`{bookId?}` lends that book's
  sentences) backs the modal's button for older words, the user's own definitions and
  failures. `getWordDetail` returns `aiSynonyms`.
- **Adapted reading** implemented (`docs/specs/16`): an analyzed EPUB in
  English, Spanish or Romanian can be rewritten in the same language.
  `POST /api/books/:id/adaptation` refuses a source whose content words are
  more than 40% outside `known`, then queues one pg-boss job per spine
  section. Each chunk of about 1,000–1,500 words is told which lemmas to
  replace (about 10% stay new; `learning` fills that budget first) and is
  never given the known vocabulary. Finished chunks are kept, so a retry
  resumes. The reader is `/books/:id/reading`: the live outside-known share,
  mark known/learning, simpler / a bit harder / simplest, then an EPUB built
  with JSZip. The `book-adaptation` slug records a use and has no cap until
  one real book is costed. Not checked on a real book yet.
- **Spanish lemmatizer** shipped (`docs/specs/17`), book check still open:
  `@lexiprep/core` 0.9.0 maps Spanish forms with a snapshotted simplemma 2.0.0
  dictionary (English stays on wink). `processBook` flags a Spanish
  closed-class stopword list when the book language is `es`. The spec is not
  accepted until one Spanish book is checked by hand.
- **Romanian lemmatizer** shipped (`docs/specs/18`): `@lexiprep/core` 0.10.0
  maps Romanian forms with a snapshotted simplemma 2.0.0 dictionary
  (345,456 forms). `processBook` flags a Romanian closed-class stopword
  list when the book language is `ro`. The spec is not accepted until one
  Romanian book is checked by hand. Production needs `make install` after
  this deploy, because the core range changed.
- Roadmap in `docs/specs/00-overview.md`: (2) lemmatization, (3) enrichment
  (CEFR levels eager / context examples in core / definitions lazy+pluggable —
  Cambridge isn't open-cacheable, default is Free Dictionary API/Wiktionary),
  (5) review loop *(done)*, (6) web UI *(initial done)*, (7) Spanish.
