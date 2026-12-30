import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { bookCoverUrl, getBook, request } from "../lib/api";

export function BookMenuPage() {
  const { id = "" } = useParams();
  const bookQ = useQuery({
    queryKey: ["book", id],
    queryFn: () => getBook(id),
    refetchInterval: (q) => {
      const s = q.state.data?.status;
      return s === "uploaded" || s === "processing" ? 1500 : false;
    },
  });
  const book = bookQ.data;
  // A cover that fails to load falls back to the plain text header.
  const [coverFailed, setCoverFailed] = useState(false);
  const cover = book && !coverFailed ? bookCoverUrl(book) : null;
  const ready = book?.status === "ready";
  const preparePath = "/books/" + id + "/prepare";
  const link = useQuery({
    queryKey: ["prepare", preparePath, "link"],
    queryFn: () => request<{ linked: boolean }>("/api" + preparePath + "/link"),
    enabled: ready,
    retry: false,
    gcTime: 0,
  });

  const linked = link.data?.linked && !link.isError;

  return (
    <section className="book-menu">
      <div className="page-head">
        <Link to="/" className="linkbtn">← Books</Link>
      </div>
      {bookQ.isLoading ? (
        <p className="muted">Loading…</p>
      ) : !book ? (
        <p className="error">Book not found.</p>
      ) : (
        <>
          <div className={`book-header${cover ? " has-cover" : ""}`}>
            {cover && (
              <img
                className="book-cover"
                src={cover}
                alt=""
                onError={() => setCoverFailed(true)}
              />
            )}
            <h2>{book.title}</h2>
            {book.author && <p className="muted">{book.author}</p>}
            <p className="muted small book-sub">
              {book.status !== "ready" ? (
                <span className="pill amber">{book.status}</span>
              ) : (
                <>
                  <span>{book.chapterCount ?? "—"} chapters</span>
                  {book.wordsToReview != null && (
                    <>
                      <span>
                        <strong>{book.wordsToReview.toLocaleString()}</strong> to review
                      </span>
                      <span>{(book.uniqueWords ?? 0).toLocaleString()} words in book</span>
                      {book.reviewedAt && <span className="pill green">reviewed</span>}
                    </>
                  )}
                </>
              )}
            </p>
          </div>

          {book.status === "failed" && (
            <p className="error">Processing failed: {book.error}</p>
          )}
          {(book.status === "uploaded" || book.status === "processing") && (
            <p className="muted">Analyzing the book… this updates automatically.</p>
          )}

          <nav aria-label="Book actions">
            {ready && (
              <>
                <Link to="vocabulary">Vocabulary</Link>
                <Link to="cards">Card mode</Link>
                <Link to="dictionary">Dictionary</Link>
                <Link to={linked ? preparePath : preparePath + "?link=1"}>
                  {linked ? "Upcoming vocabulary" : "Link Requesto"}
                </Link>
                <Link to="recaps">Recaps</Link>
                {["en", "es", "ro"].includes(book.language.slice(0, 2).toLowerCase()) && (
                  <Link to="reading">Adapted</Link>
                )}
              </>
            )}
            <Link to="settings">Settings</Link>
          </nav>
        </>
      )}
    </section>
  );
}
