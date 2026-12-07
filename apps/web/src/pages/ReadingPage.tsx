import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ApiError,
  clearWordStatus,
  getAdaptation,
  getBook,
  requestAdaptation,
  setWordStatus,
  type AdaptationTarget,
  type UserWordStatus,
} from "../lib/api";
import { ConfirmDialog } from "../components/ConfirmDialog";

const PAGE = 40;

function percent(ratio: number): string {
  return `${Math.round(ratio * 1000) / 10}%`;
}

/**
 * The adapted book: the share of it that sits outside the reader's known
 * vocabulary, the lemmas still to mark, and the text itself. Marking a lemma
 * updates the share without generating again.
 */
export function ReadingPage() {
  const { id = "" } = useParams();
  const qc = useQueryClient();
  const [shown, setShown] = useState(PAGE);
  const [error, setError] = useState<string | null>(null);
  const [pendingTarget, setPendingTarget] = useState<AdaptationTarget | null>(null);

  const adaptation = useQuery({
    queryKey: ["adaptation", id],
    queryFn: () => getAdaptation(id),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === "pending" || status === "running" ? 2000 : false;
    },
  });

  const book = useQuery({
    queryKey: ["book", id],
    queryFn: () => getBook(id),
  });
  const language = book.data?.language.slice(0, 2).toLowerCase() ?? "en";

  const start = useMutation({
    mutationFn: (target: AdaptationTarget) => requestAdaptation(id, target),
    onSuccess: () => {
      setError(null);
      setPendingTarget(null);
      qc.invalidateQueries({ queryKey: ["adaptation", id] });
    },
    onError: (err) => {
      setPendingTarget(null);
      setError(err instanceof ApiError ? err.message : "Could not start the adaptation");
    },
  });

  const view = adaptation.data;
  const busy = view?.status === "pending" || view?.status === "running" || start.isPending;
  const done = view?.status === "done";
  const simplest = view?.target === "lowest";
  const words = view?.words.slice(0, shown) ?? [];

  const setStatus = (lemma: string, status: UserWordStatus | null) =>
    (status
      ? setWordStatus(lemma, status, language, "book", id)
      : clearWordStatus(lemma, language, "book")
    ).then(() => qc.invalidateQueries({ queryKey: ["adaptation", id] }));

  return (
    <section>
      <div className="page-head">
        <Link to={`/books/${id}`} className="linkbtn">
          ← Book
        </Link>
        <span className="grow" />
        {done && (
          <a className="btn ghost slim" href={`/api/books/${id}/adaptation.epub`}>
            Download EPUB
          </a>
        )}
      </div>

      <h2>Adapted reading</h2>
      {adaptation.isLoading ? (
        <p className="muted">Loading…</p>
      ) : adaptation.isError ? (
        <p className="error">
          {adaptation.error instanceof ApiError ? adaptation.error.message : "Could not load the adaptation"}
        </p>
      ) : (
        <>
          {done && view?.outsideKnownRatio != null && (
            <>
              <p className="reading-ratio">{percent(view.outsideKnownRatio)}</p>
              <p className="muted small">
                of this version sits outside your known vocabulary. Marking a word updates the number.
              </p>
            </>
          )}
          {busy && <p className="muted">Adapting the book. This can take a while.</p>}
          {view?.status === "failed" && (
            <p className="error">{view.error ?? "The adaptation failed."}</p>
          )}
          {error && <p className="error">{error}</p>}

          <div className="reading-actions">
            {!view?.status || view.status === "failed" ? (
              <button
                className="btn primary"
                disabled={busy}
                onClick={() => start.mutate("approximate")}
              >
                Adapt this book
              </button>
            ) : (
              <>
                <button
                  className="btn ghost"
                  disabled={!done || simplest || busy}
                  onClick={() => setPendingTarget("lower")}
                >
                  Simpler
                </button>
                <button
                  className="btn ghost"
                  disabled={!done || busy}
                  onClick={() => setPendingTarget("higher")}
                >
                  A bit harder
                </button>
                <button
                  className="btn ghost"
                  disabled={!done || simplest || busy}
                  onClick={() => setPendingTarget("lowest")}
                >
                  Simplest
                </button>
              </>
            )}
          </div>

          {done && view && view.words.length > 0 && (
            <>
              <h3>Words still new</h3>
              <ul className="reading-words">
                {words.map((word) => (
                  <li key={word.lemma}>
                    <span className="grow">
                      {word.lemma}{" "}
                      <span className="muted small">{word.count}</span>
                    </span>
                    <button
                      className={`btn slim ${word.status === "learning" ? "primary" : "ghost"}`}
                      onClick={() =>
                        setStatus(word.lemma, word.status === "learning" ? null : "learning")
                      }
                    >
                      Learning
                    </button>
                    <button
                      className={`btn slim ${word.status === "known" ? "primary" : "ghost"}`}
                      onClick={() =>
                        setStatus(word.lemma, word.status === "known" ? null : "known")
                      }
                    >
                      Known
                    </button>
                  </li>
                ))}
              </ul>
              {shown < view.words.length && (
                <button className="btn ghost" onClick={() => setShown((n) => n + PAGE)}>
                  Show more
                </button>
              )}
            </>
          )}

          {done &&
            view?.sections.map((section) => (
              <article key={section.order} className="reading-chapter">
                {section.title && <h3>{section.title}</h3>}
                <div className="reading-prose">{section.text}</div>
              </article>
            ))}
        </>
      )}

      {pendingTarget && (
        <ConfirmDialog
          title="Replace this adaptation?"
          message="The current wording is replaced. The original book stays as it is."
          confirmLabel={
            pendingTarget === "lower" ? "Simpler" : pendingTarget === "higher" ? "A bit harder" : "Simplest"
          }
          busy={start.isPending}
          onCancel={() => setPendingTarget(null)}
          onConfirm={() => start.mutate(pendingTarget)}
        />
      )}
    </section>
  );
}
