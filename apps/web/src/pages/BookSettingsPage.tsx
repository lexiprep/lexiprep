import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { deleteBook, finishBook, getBook, reprocessBook, updateBook } from "../lib/api";
import { ConfirmDialog } from "../components/ConfirmDialog";

export function BookSettingsPage() {
  const { id = "" } = useParams();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [confirm, setConfirm] = useState<"finish" | "reprocess" | "delete" | null>(null);

  // Shares the ["book", id] cache with BookPage.
  const bookQ = useQuery({ queryKey: ["book", id], queryFn: () => getBook(id) });
  const book = bookQ.data;
  const inFlight = book?.status === "processing" || book?.status === "uploaded";

  // Details edit mode. Fields are seeded when the user clicks "Edit details".
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState("");
  const [author, setAuthor] = useState("");
  const [translator, setTranslator] = useState("");

  function startEditing() {
    if (!book) return;
    setTitle(book.title);
    setAuthor(book.author ?? "");
    setTranslator(book.translator ?? "");
    details.reset();
    setEditing(true);
  }

  const details = useMutation({
    mutationFn: () =>
      updateBook(id, { title: title.trim(), author, translator }),
    onSuccess: (updated) => {
      qc.setQueryData(["book", id], updated);
      qc.invalidateQueries({ queryKey: ["books"] });
      setEditing(false);
    },
  });

  const finish = useMutation({
    mutationFn: () => finishBook(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["book", id] });
      qc.invalidateQueries({ queryKey: ["books"] });
      qc.invalidateQueries({ queryKey: ["words", id] });
      setConfirm(null);
    },
  });

  const reprocess = useMutation({
    mutationFn: () => reprocessBook(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["book", id] });
      qc.invalidateQueries({ queryKey: ["books"] });
      // The book page polls processing status and shows "Analyzing…".
      navigate(`/books/${id}`);
    },
  });

  const remove = useMutation({
    mutationFn: () => deleteBook(id),
    onSuccess: () => {
      qc.removeQueries({ queryKey: ["book", id] });
      qc.invalidateQueries({ queryKey: ["books"] });
      navigate("/", { replace: true });
    },
  });

  return (
    <section>
      <div className="page-head">
        <Link to={`/books/${id}`} className="linkbtn">
          ← Back to book
        </Link>
        <span className="grow" />
      </div>

      {bookQ.isLoading ? (
        <p className="muted">Loading…</p>
      ) : !book ? (
        <p className="error">Book not found.</p>
      ) : (
        <>
          <div className="book-header">
            <h2>{book.title}</h2>
            <p className="muted small">Settings</p>
          </div>

          <div className="card settings-card">
            <h3>Details</h3>
            {editing ? (
              <form
                className="details-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  details.mutate();
                }}
              >
                <label className="field">
                  <span>Title</span>
                  <input
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    required
                    autoFocus
                  />
                </label>
                <label className="field">
                  <span>Author</span>
                  <input value={author} onChange={(e) => setAuthor(e.target.value)} />
                </label>
                <label className="field">
                  <span>Translator</span>
                  <input
                    value={translator}
                    onChange={(e) => setTranslator(e.target.value)}
                  />
                </label>
                {details.isError && (
                  <p className="error small">
                    {details.error instanceof Error
                      ? details.error.message
                      : "Could not save"}
                  </p>
                )}
                <div className="details-actions">
                  <button
                    type="submit"
                    className="btn primary"
                    disabled={details.isPending || !title.trim()}
                  >
                    {details.isPending ? "Saving…" : "Save"}
                  </button>
                  <button
                    type="button"
                    className="btn ghost"
                    disabled={details.isPending}
                    onClick={() => setEditing(false)}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            ) : (
              <>
                <dl className="details-view">
                  <dt>Title</dt>
                  <dd>{book.title}</dd>
                  <dt>Author</dt>
                  <dd className={book.author ? "" : "muted"}>{book.author || "—"}</dd>
                  <dt>Translator</dt>
                  <dd className={book.translator ? "" : "muted"}>
                    {book.translator || "—"}
                  </dd>
                </dl>
                <button className="btn ghost" onClick={startEditing}>
                  Edit details
                </button>
              </>
            )}
          </div>

          {book.status === "ready" && (
            <div className="card settings-card">
              <h3>Finish book</h3>
              <p className="muted">Mark all remaining untriaged words as known.</p>
              <button className="btn danger" onClick={() => setConfirm("finish")}>
                Finish book
              </button>
              {finish.isError && <p className="error small">Could not finish the book.</p>}
            </div>
          )}

          <div className="card settings-card">
            <h3>Reprocess</h3>
            <p className="muted">
              Re-extract this book’s word list with the latest engine — useful after an
              engine update. Your reviewed words (known / learning / ignored) and notes are
              kept; only the extracted word list is rebuilt.
            </p>
            <button
              className="btn primary"
              disabled={reprocess.isPending || inFlight}
              onClick={() => setConfirm("reprocess")}
            >
              {inFlight ? "Processing…" : "Reprocess book"}
            </button>
            {reprocess.isError && (
              <p className="error small">
                {reprocess.error instanceof Error
                  ? reprocess.error.message
                  : "Reprocess failed"}
              </p>
            )}
          </div>

          <div className="card settings-card">
            <h3>Delete</h3>
            <p className="muted">
              Remove this book, its file and its extracted word list for good. Your
              vocabulary (known / learning words) is kept — it’s shared across books.
              Available even while a book is still queued or processing.
            </p>
            <button
              className="btn danger"
              disabled={remove.isPending}
              onClick={() => setConfirm("delete")}
            >
              {remove.isPending ? "Deleting…" : "Delete book"}
            </button>
            {remove.isError && (
              <p className="error small">
                {remove.error instanceof Error ? remove.error.message : "Delete failed"}
              </p>
            )}
          </div>
        </>
      )}

      {confirm === "finish" && (
        <ConfirmDialog
          title="Finish this book?"
          message="Every remaining untriaged word is marked as known. Use this only when you've worked through the words you care about."
          confirmLabel="Finish book"
          danger
          busy={finish.isPending}
          onConfirm={() => finish.mutate()}
          onCancel={() => setConfirm(null)}
        />
      )}

      {confirm === "reprocess" && (
        <ConfirmDialog
          title="Reprocess this book?"
          message="The word list is rebuilt with the latest engine. Your reviewed words and notes are preserved."
          confirmLabel="Reprocess"
          busy={reprocess.isPending}
          onConfirm={() => reprocess.mutate()}
          onCancel={() => setConfirm(null)}
        />
      )}

      {confirm === "delete" && (
        <ConfirmDialog
          title="Delete this book?"
          message="The book, its file and its word list are removed permanently. This can’t be undone."
          confirmLabel="Delete"
          danger
          busy={remove.isPending}
          onConfirm={() => remove.mutate()}
          onCancel={() => setConfirm(null)}
        />
      )}
    </section>
  );
}
