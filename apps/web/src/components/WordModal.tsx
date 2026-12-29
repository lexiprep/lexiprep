import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  clearWordStatus,
  getWordDetail,
  setWordStatus,
  type UserWordStatus,
  type WordDetail,
  type WordEventSource,
} from "../lib/api";
import { formSetOf, highlightForms } from "../lib/highlight";
import { AiDefinitionSection } from "./AiDefinitionSection";
import { AiSynonymsSection } from "./AiSynonymsSection";
import { LevelBadge, StatusBadge } from "./badges";
import { ModalOverlay } from "./ModalOverlay";
import { WordMeaning } from "./WordMeaning";

const ACTIONS: { status: UserWordStatus; label: string; cls: string }[] = [
  { status: "learning", label: "Learning", cls: "blue" },
  { status: "known", label: "Known", cls: "green" },
  { status: "ignored", label: "Ignore", cls: "gray" },
];

/** The bits the calling table already knows — lets the modal paint before the API responds. */
export interface WordModalInitial {
  word: string;
  level: string | null;
  /** Occurrences in the book being opened. Omitted by cross-book callers, which know the
   * library total (below) but not this book's share — the chip then waits for the detail. */
  count?: number;
  status: UserWordStatus | null;
  example: string | null;
  /** Title of the book the context phrase was taken from (shown on the cross-book
   * vocabulary page, where a word may come from any of several books). */
  bookTitle?: string | null;
  /** Occurrences across the whole library, and in how many books — shown until the
   * detail request lands with the per-book breakdown. */
  libraryCount?: number;
  bookCount?: number;
}

const errMessage = (err: unknown, fallback: string) =>
  err instanceof Error && err.message ? err.message : fallback;

/**
 * Synonyms run first, but a definition that hits the wait cap can still finish a moment
 * before their row is visible. Polls to wait for them before offering the button.
 */
const MAX_SYNONYM_FOLLOW_UP_POLLS = 5;

const meaningPending = (d: WordDetail | undefined) =>
  d?.aiDefinition?.status === "pending" || d?.generalAiDefinition?.status === "pending";

export function WordModal({
  bookId,
  word,
  language,
  source,
  bookScoped,
  hideExample = false,
  initial,
  onStatusChange,
  onClose,
}: {
  bookId: string;
  word: string;
  language: string;
  /** Which page opened the modal — drives the "learned" series. The book page is triage
   * (`book`); the Learning page is the deliberate study action (`learning`). */
  source: WordEventSource;
  /** A specific book is in context (the book page; or the vocabulary page filtered to one
   * book) → the user's own note replaces the dictionary definition. */
  bookScoped?: boolean;
  /** Upcoming words may have an example from a later chapter. */
  hideExample?: boolean;
  /** Row data shown instantly; the full detail (definition, note, forms) loads in parallel. */
  initial?: WordModalInitial;
  /** Called after a status change (mark or clear) succeeds. Lets a host with a frozen
   * review batch reconcile its own list — e.g. drop the row — WITHOUT this modal refetching
   * the host's word list, which would pull new words in mid-review. The modal deliberately
   * never invalidates `["words", …]`; the host owns that list and routes every triage
   * button (per-row and this modal) through one shared "freeze the batch" path. */
  onStatusChange?: (word: string, status: UserWordStatus | null) => void;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  // Set once this modal has watched a definition generate, so a synonyms row that lands
  // a moment later is shown as in progress instead of the manual button.
  const [sawMeaningPending, setSawMeaningPending] = useState(false);
  const [followUpPolls, setFollowUpPolls] = useState(0);
  const awaitsSynonyms = (d: WordDetail | undefined) =>
    sawMeaningPending &&
    !!d &&
    !meaningPending(d) &&
    !d.aiSynonyms &&
    followUpPolls < MAX_SYNONYM_FOLLOW_UP_POLLS;

  const detail = useQuery({
    queryKey: ["word", bookId, word],
    queryFn: () => getWordDetail(bookId, word),
    // Poll while an AI generation is running (same pattern as book processing): either
    // definition — which one matters depends on the scope — or the synonyms.
    refetchInterval: (q) =>
      meaningPending(q.state.data) ||
      q.state.data?.aiSynonyms?.status === "pending" ||
      awaitsSynonyms(q.state.data)
        ? 1500
        : false,
  });

  // A status change touches this word's own detail, the book header counts, and the
  // cross-book vocabulary list — but deliberately NOT the host's ["words", …] batch, which
  // stays frozen. The host reconciles its own list via onStatusChange. This mirrors the
  // book page's per-row triage exactly, so no button (now or later) can reset the batch.
  const afterStatusChange = (status: UserWordStatus | null) => {
    qc.invalidateQueries({ queryKey: ["word", bookId, word] });
    qc.invalidateQueries({ queryKey: ["book", bookId] });
    qc.invalidateQueries({ queryKey: ["review"] });
    onStatusChange?.(word, status);
  };
  // Notes never change any word list — only this word's detail. Refresh just that, so saving
  // a note from the book page can't disturb the frozen review batch either.
  const refreshDetail = () => qc.invalidateQueries({ queryKey: ["word", bookId, word] });

  // Escape closes — except from a field being edited, where it belongs to the edit.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement) return;
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const d = detail.data;
  // Inside a book, the contextual definition is the relevant one; outside any book it's
  // the word's own, book-independent meanings.
  const scopedAi = (bookScoped ? d?.aiDefinition : d?.generalAiDefinition) ?? null;

  const awaitingSynonyms = awaitsSynonyms(d);
  useEffect(() => {
    if (meaningPending(d)) setSawMeaningPending(true);
  }, [d]);
  useEffect(() => {
    if (awaitingSynonyms) setFollowUpPolls((n) => n + 1);
    // Counts fetches, not renders: one step per detail that still lacks the synonyms.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail.dataUpdatedAt]);
  // The manual synonyms button waits for a meaning to read (an AI one, or the user's
  // own). A run already in flight — synonyms go first — shows above the meaning anyway.
  const hasMeaning = scopedAi?.status === "done" || (d?.notes.length ?? 0) > 0;
  const synonymsInFlight =
    !d?.aiSynonyms && (awaitingSynonyms || meaningPending(d))
      ? { status: "pending" as const, synonyms: null, error: null }
      : null;
  const synonymStatus = d?.aiSynonyms?.status ?? synonymsInFlight?.status ?? null;
  // Mirrors AiSynonymsSection: a finished or in-flight run always shows; the button
  // needs the feature enabled, and a first request waits until there is a meaning.
  const showSynonyms =
    !!d &&
    (synonymStatus === "done" ||
      synonymStatus === "pending" ||
      (d.aiDefinitionEnabled && (synonymStatus === "failed" || hasMeaning)));

  // Status shown on the buttons. Source of truth is the server (`d.status`), falling back
  // to the row data while the detail loads. `pending` is an optimistic override applied the
  // instant a button is clicked — so the UI never waits on the request. `undefined` = no
  // override; a status (or null) = optimistically applied, pending server confirmation.
  const serverStatus = d?.status ?? initial?.status ?? null;
  const [pending, setPending] = useState<UserWordStatus | null | undefined>(undefined);
  const effectiveStatus = pending !== undefined ? pending : serverStatus;

  // Once the (refetched) server truth matches what we optimistically applied, drop the
  // override so the server is authoritative again.
  useEffect(() => {
    if (pending !== undefined && d && (d.status ?? null) === pending) {
      setPending(undefined);
    }
  }, [d, pending]);

  const mark = useMutation({
    // Send the book context only when one is truly in scope — it lets the server
    // auto-generate the AI definition when the word enters `learning`.
    mutationFn: (status: UserWordStatus) =>
      setWordStatus(word, status, language, source, bookScoped ? bookId : undefined),
    // Reconcile only on success — a failed write must not drop the row from the host batch.
    onSuccess: (_data, status) => afterStatusChange(status),
    onError: (err) => {
      setPending(undefined); // reset the button to the server's actual state
      toast.error(errMessage(err, `Couldn't update “${word}”.`));
    },
  });
  const clear = useMutation({
    mutationFn: () => clearWordStatus(word, language, source),
    onSuccess: () => afterStatusChange(null),
    onError: (err) => {
      setPending(undefined);
      toast.error(errMessage(err, `Couldn't update “${word}”.`));
    },
  });

  // Apply the new status optimistically, then fire the request in parallel.
  const choose = (status: UserWordStatus) => {
    if (effectiveStatus === status) {
      setPending(null);
      clear.mutate();
    } else {
      setPending(status);
      mark.mutate(status);
    }
  };

  // Header fields fall back to the row data so they show before the detail request lands.
  const headWord = d?.word ?? initial?.word ?? word;
  const headLevel = d?.level ?? initial?.level ?? null;
  const headCount = d?.count ?? initial?.count ?? null;
  const headExample = hideExample ? null : d?.example ?? initial?.example ?? null;
  // Cross-book totals: how much this word pays off outside the book in context. Only
  // worth showing once it occurs in more than one book — otherwise it repeats `count`.
  const library = d?.library ?? null;
  const libraryCount = library?.count ?? initial?.libraryCount ?? null;
  const libraryBooks = library?.bookCount ?? initial?.bookCount ?? null;

  // The surface forms to bold in the context line: the lemma plus every form seen in
  // this book. Falls back to just the word until the detail (with forms) loads.
  const formSet = useMemo(
    () => formSetOf(word, headWord, ...(d?.forms.map((f) => f.word) ?? [])),
    [word, headWord, d?.forms],
  );

  return (
    <ModalOverlay onClose={onClose} className="word-modal">
      <button className="modal-close" onClick={onClose} aria-label="Close">
        ×
      </button>

      <div className="modal-body">
        <div className="modal-head">
          <h2>{headWord}</h2>
          {headLevel && <LevelBadge level={headLevel} />}
          {headCount != null && (
            <span
              className="count-chip"
              title={
                initial?.bookTitle
                  ? `occurrences in “${initial.bookTitle}”`
                  : "occurrences in this book"
              }
            >
              {headCount.toLocaleString()}×
            </span>
          )}
          <StatusBadge status={effectiveStatus} />
        </div>

        {libraryCount != null && libraryBooks != null && libraryBooks > 1 && (
          <p className="library-total muted small">
            {libraryCount.toLocaleString()}× across {libraryBooks} of your books
          </p>
        )}

        {headExample && (
          <p className="example">“{highlightForms(headExample, formSet)}”</p>
        )}
        {headExample && initial?.bookTitle && (
          <p className="example-source muted small">
            from <cite>{initial.bookTitle}</cite>
          </p>
        )}

        {d && showSynonyms && (
          <div className="modal-panel">
            <AiSynonymsSection
              bookId={bookId}
              word={word}
              language={language}
              aiSynonyms={d.aiSynonyms ?? synonymsInFlight}
              enabled={d.aiDefinitionEnabled}
            />
          </div>
        )}

        <div className="modal-panel">
          <div className="modal-section">
            <WordMeaning
              bookId={bookId}
              word={word}
              definition={d?.definition ?? null}
              definitionStatus={d?.definitionStatus}
              notes={d?.notes ?? []}
              aiSenses={scopedAi?.status === "done" ? scopedAi.senses : null}
              bookScoped={bookScoped}
              loading={detail.isLoading}
              onNotesChanged={refreshDetail}
            />
          </div>

          {/* AI controls only while the user has no definition of their own — their
              definition outranks the AI one, so offering to generate it is noise. */}
          {d && d.notes.length === 0 && (
            <AiDefinitionSection
              bookId={bookId}
              word={word}
              language={language}
              aiDefinition={scopedAi}
              enabled={d.aiDefinitionEnabled}
              bookScoped={bookScoped}
            />
          )}
        </div>

        {d && d.forms.length > 1 && (
          <div className="modal-section">
            <h4>Forms in this book</h4>
            <p className="forms-inline">
              {d.forms.map((f) => (
                <span key={f.word} className="form-chip">
                  {f.word}
                  <span className="count-chip">{f.count}×</span>
                </span>
              ))}
            </p>
          </div>
        )}

        {library && library.books.length > 1 && (
          <div className="modal-section">
            <h4>Across your books</h4>
            <ul className="library-books">
              {library.books.map((b) => (
                <li key={b.id}>
                  <span className={b.id === bookId ? "here" : undefined}>{b.title}</span>
                  <span className="count-chip">{b.count.toLocaleString()}×</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        <p className="muted modal-attribution">
          Definitions: Open English WordNet (CC BY) · Wiktionary (CC BY-SA)
        </p>
      </div>

      {/* Pinned footer: status actions stay visible while the body scrolls. */}
      <div className="modal-foot">
        <div className="modal-actions">
          {ACTIONS.map((a) => {
            const active = effectiveStatus === a.status;
            return (
              <button
                key={a.status}
                className={`btn ${a.cls}${active ? " active" : ""}`}
                title={active ? `Click to remove “${a.label}”` : undefined}
                onClick={() => choose(a.status)}
              >
                {active ? `✓ ${a.label}` : a.label}
              </button>
            );
          })}
        </div>
        {effectiveStatus && (
          <p className="muted small center action-hint">
            Click the highlighted button again to undo.
          </p>
        )}
        {/* Phones only: the modal fills the screen there, and the X sits out of thumb reach. */}
        <button className="btn modal-close-foot" onClick={onClose}>
          Close
        </button>
      </div>
    </ModalOverlay>
  );
}
