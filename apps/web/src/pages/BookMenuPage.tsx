import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { bookCoverUrl, getBook, request } from "../lib/api";

const actionIcons = {
  vocabulary: "M4 5h2m4 0h10M4 12h2m4 0h10M4 19h2m4 0h10",
  cards: "M3 8h15v13H3zM6 4h15v13m-14-4h7m-7 4h4",
  dictionary: "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14M5 9h4m-4 4h4",
  prepare: "M3 6h9M3 12h6M3 18h9m1-6h8m-4-4 4 4-4 4",
  recaps: "M4 11a8 8 0 1 1 2 7M4 5v6h6m2-4v5l3 2",
  reading: "M3 6h18M3 11h18M3 16h10M3 21h7",
  settings: "M3 6h4m4 0h10M3 18h10m4 0h4M7 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0M13 18a2 2 0 1 0 4 0 2 2 0 1 0-4 0",
};

function ActionIcon({ name }: { name: keyof typeof actionIcons }) {
  return (
    <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={actionIcons[name]} />
    </svg>
  );
}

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
                <Link to="vocabulary"><ActionIcon name="vocabulary" />Vocabulary</Link>
                <Link to="cards"><ActionIcon name="cards" />Card mode</Link>
                <Link to="dictionary"><ActionIcon name="dictionary" />Dictionary</Link>
                <Link to={linked ? preparePath : preparePath + "?link=1"}>
                  <ActionIcon name="prepare" />
                  {linked ? "Upcoming vocabulary" : "Link Requesto"}
                </Link>
                <Link to="recaps"><ActionIcon name="recaps" />Recaps</Link>
                {["en", "es", "ro"].includes(book.language.slice(0, 2).toLowerCase()) && (
                  <Link to="reading"><ActionIcon name="reading" />Adapted</Link>
                )}
              </>
            )}
            <Link to="settings"><ActionIcon name="settings" />Settings</Link>
          </nav>
        </>
      )}
    </section>
  );
}
