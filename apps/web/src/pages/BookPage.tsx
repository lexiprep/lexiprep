import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { toast } from "sonner";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
  type SortingState,
} from "@tanstack/react-table";
import {
  finishBook,
  bookCoverUrl,
  getBook,
  getBookWords,
  request,
  reviewBatch,
  setWordStatus,
  type BookWordRow,
  type UserWordStatus,
} from "../lib/api";
import { levelRangeLabel } from "../lib/levels";
import { usePersistentState } from "../lib/usePersistentState";
import { LevelBadge, StatusBadge } from "../components/badges";
import { LevelRange } from "../components/LevelRange";
import { WordModal } from "../components/WordModal";
import { AiDefinitionButton } from "../components/AiDefinitionButton";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { CardMode } from "../components/CardMode";
import { FilterSheet } from "../components/FilterSheet";

const PAGE_SIZES = [10, 20, 50, 100];

// Per-row triage buttons (replaces the old flag-as-new checkbox + batch actions).
const TRIAGE: { status: UserWordStatus; label: string; cls: string }[] = [
  { status: "learning", label: "Learning", cls: "blue" },
  { status: "known", label: "Known", cls: "green" },
  { status: "ignored", label: "Ignore", cls: "gray" },
];

export function BookPage() {
  const { id = "" } = useParams();
  const qc = useQueryClient();

  // Filters/sort/page-size are remembered per book (keyed by id), so reopening a book
  // resumes its last view. pageIndex stays ephemeral — batches shift as words are triaged,
  // so a saved index would often land on a stale batch.
  const k = (name: string) => (id ? `lexiprep.book.${id}.${name}` : null);
  const [pageSize, setPageSize] = usePersistentState(k("pageSize"), 50);
  const [pageIndex, setPageIndex] = useState(0);
  const [sorting, setSorting] = usePersistentState<SortingState>(k("sort"), [
    { id: "count", desc: true },
  ]);
  const [minLevel, setMinLevel] = usePersistentState(k("minLevel"), "");
  const [maxLevel, setMaxLevel] = usePersistentState(k("maxLevel"), "");
  // "" = to review (untriaged, default); "all" / known / learning / ignored otherwise.
  const [view, setView] = usePersistentState(k("view"), "");
  // Search is ephemeral (not persisted): raw input + its debounced, trimmed value.
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  // Words triaged within the current loaded batch — hidden locally so the batch shrinks
  // as you work it, without pulling in new words (the user reviews a fixed batch).
  const [triaged, setTriaged] = useState<Set<string>>(new Set());
  const [openWord, setOpenWord] = useState<BookWordRow | null>(null);
  const [confirmFinish, setConfirmFinish] = useState(false);
  const [confirmComplete, setConfirmComplete] = useState(false);
  const [cardMode, setCardMode] = useState(false);

  function resetView() {
    setPageIndex(0);
    setTriaged(new Set());
  }

  // Debounce the search box so we don't reload the batch on every keystroke.
  useEffect(() => {
    const t = setTimeout(() => {
      setSearch(searchInput.trim());
      resetView();
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchInput]);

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

  const sortParam =
    sorting.map((s) => `${s.id}:${s.desc ? "desc" : "asc"}`).join(",") || undefined;

  const wordsQ = useQuery({
    queryKey: [
      "words",
      id,
      { pageIndex, pageSize, sortParam, minLevel, maxLevel, view, search },
    ],
    queryFn: () =>
      getBookWords(id, {
        limit: pageSize,
        offset: pageIndex * pageSize,
        sort: sortParam,
        minLevel: minLevel || undefined,
        maxLevel: maxLevel || undefined,
        status: view || undefined,
        q: search || undefined,
      }),
    enabled: ready,
    placeholderData: keepPreviousData,
  });
  const rows = useMemo(() => wordsQ.data?.words ?? [], [wordsQ.data]);
  const stats = wordsQ.data?.stats;
  const aiEnabled = wordsQ.data?.aiDefinitionEnabled ?? false;
  const hasMore = rows.length === pageSize;
  const levelLabel = levelRangeLabel(minLevel, maxLevel);
  // The batch minus words triaged this session — what's actually shown.
  const visibleRows = useMemo(
    () => rows.filter((r) => !triaged.has(r.word)),
    [rows, triaged],
  );
  const batchDone = rows.length > 0 && visibleRows.length === 0;
  const toReview = view === ""; // the default untriaged view
  const appliedFilters = [
    !toReview && (view === "all" ? "All words" : view.charAt(0).toUpperCase() + view.slice(1)),
    levelLabel && `Level ${levelLabel}`,
    search && `“${search}”`,
    pageSize !== 50 && `${pageSize} per batch`,
  ].filter((label): label is string => Boolean(label));

  const markStatus = useMutation({
    mutationFn: (v: { word: string; status: UserWordStatus }) =>
      // From the book page, triage is "book"-sourced: a learning→known here is a correction,
      // not a learned word (it won't feed the Learned series).
      setWordStatus(v.word, v.status, book?.language ?? "en", "book"),
    onSuccess: () => {
      // Refresh the header counts and the cross-book vocabulary list — but deliberately
      // NOT ["words", id]: the loaded batch stays frozen so triaged words simply drop out
      // and nothing new slides in mid-review.
      qc.invalidateQueries({ queryKey: ["book", id] });
      qc.invalidateQueries({ queryKey: ["review"] });
    },
    onError: (err, v) => {
      // The row was hidden optimistically — bring it back so the table reflects reality.
      unhideFromBatch(v.word);
      toast.error(
        err instanceof Error && err.message
          ? err.message
          : `Couldn't mark “${v.word}” as ${v.status}.`,
      );
    },
  });
  // Freeze-the-batch primitive: hide a word from the loaded batch locally, with no refetch
  // and no refill, so nothing new slides in mid-review. This is the single place triage
  // touches the batch — every triage button routes through it: the per-row buttons (via
  // markWord) and the word modal (via its onStatusChange), now and in future.
  const hideFromBatch = (word: string) =>
    setTriaged((prev) => new Set(prev).add(word));
  // The inverse: put a word back into the batch. Used when a mark fails, and when card
  // mode undoes one — both cases mean the word's status is (again) what it was.
  const unhideFromBatch = (word: string) =>
    setTriaged((prev) => {
      const next = new Set(prev);
      next.delete(word);
      return next;
    });
  // Mark a word from a per-row button and drop it from the current batch (the modal instead
  // runs its own mutation and calls hideFromBatch on success).
  const markWord = (word: string, status: UserWordStatus) => {
    hideFromBatch(word);
    markStatus.mutate({ word, status });
  };
  const markWordRef = useRef(markWord);
  markWordRef.current = markWord;

  const columns = useMemo<ColumnDef<BookWordRow>[]>(() => {
    const cols: ColumnDef<BookWordRow>[] = [
      {
        accessorKey: "word",
        header: "Word",
        cell: ({ row }) => {
          const w = row.original;
          return (
            <button
              className="word-link"
              title={`${w.count}× · ${w.level ?? "no level"}`}
              onClick={() => setOpenWord(w)}
            >
              {w.word}
            </button>
          );
        },
      },
      {
        accessorKey: "level",
        header: "Level",
        cell: ({ row }) => <LevelBadge level={row.original.level} />,
      },
      {
        accessorKey: "count",
        header: "Count",
        cell: ({ row }) => (
          <span className="num">{row.original.count.toLocaleString()}</span>
        ),
      },
    ];
    if (view !== "") {
      cols.push({
        accessorKey: "status",
        header: "Status",
        enableSorting: false,
        cell: ({ row }) => <StatusBadge status={row.original.status} />,
      });
    }
    // Per-row triage: one button per status, on the right where the eye lands after
    // reading. The word's current status (if any) is shown active and disabled.
    cols.push({
      id: "triage",
      header: "Triage",
      enableSorting: false,
      cell: ({ row }) => {
        const w = row.original;
        return (
          <span className="row-actions">
            {/* Leftmost, so the triage buttons don't shift when it disappears. */}
            <AiDefinitionButton
              bookId={id}
              word={w.word}
              aiStatus={w.aiStatus ?? null}
              enabled={aiEnabled}
            />
            {TRIAGE.map((t) => {
              const active = w.status === t.status;
              return (
                <button
                  key={t.status}
                  className={`btn ${t.cls} slim${active ? " active" : ""}`}
                  disabled={active}
                  onClick={() => markWordRef.current(w.word, t.status)}
                >
                  {t.label}
                </button>
              );
            })}
          </span>
        );
      },
    });
    return cols;
  }, [view, id, aiEnabled]);

  const table = useReactTable({
    data: visibleRows,
    columns,
    state: { sorting },
    manualSorting: true,
    enableMultiSort: true,
    getRowId: (row) => row.word,
    onSortingChange: (updater) => {
      setSorting(updater);
      resetView();
    },
    getCoreRowModel: getCoreRowModel(),
  });

  // Drop the frozen batch and pull a fresh one (used after "Finish book" and to advance
  // to the next batch once the current one is fully triaged).
  const reloadQueue = () => {
    setTriaged(new Set());
    setPageIndex(0);
    qc.invalidateQueries({ queryKey: ["words", id] });
    qc.invalidateQueries({ queryKey: ["book", id] });
    // Land back at the top so the next batch starts from the first row.
    window.scrollTo({ top: 0 });
  };
  const finish = useMutation({
    mutationFn: () => finishBook(id),
    onSuccess: () => {
      reloadQueue();
      setConfirmFinish(false);
    },
  });

  // "Complete batch": mark every word still showing in the current batch as known in one
  // request, then advance to the next batch. Per-row "Learning"/"Ignore" already dropped
  // out of visibleRows, so this only resolves the ones you haven't picked out.
  const completeBatch = useMutation({
    mutationFn: () =>
      reviewBatch(
        id,
        visibleRows.map((r) => r.word),
        [],
        "known",
      ),
    onSuccess: () => {
      reloadQueue();
      setConfirmComplete(false);
    },
  });

  return (
    <section>
      <div className="page-head book-actions">
        <Link to="/" className="linkbtn">
          ← Books
        </Link>
        <span className="grow" />
        {ready && <Link to={linked ? preparePath : preparePath + "?link=1"} className="btn primary slim">
          {linked ? "Upcoming vocabulary" : "Link Requesto"}
        </Link>}
        {ready && <Link to={`/books/${id}/recaps`} className="btn slim">Recaps</Link>}
        {ready && book && ["en", "es", "ro"].includes(book.language.slice(0, 2).toLowerCase()) && (
          <Link to={`/books/${id}/reading`} className="btn ghost slim">
            Adapted
          </Link>
        )}
        {ready && (
          <Link to={`/books/${id}/dictionary`} className="btn ghost slim">
            Dictionary
          </Link>
        )}
        <Link to={`/books/${id}/settings`} className="btn ghost slim">
          Settings
        </Link>
        {ready && (
          <button className="btn ghost slim" onClick={() => setConfirmFinish(true)}>
            Finish book
          </button>
        )}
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
                  {stats && (
                    <>
                      <span>
                        <strong>{stats.remaining.toLocaleString()}</strong> to review
                      </span>
                      <span>{stats.total.toLocaleString()} words in book</span>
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

          {ready && (
            <FilterSheet applied={appliedFilters}>
              <label className="ctl">
                <span className="ctl-name">Show</span>
                <span className="ctl-field">
                  <select
                    value={pageSize}
                    onChange={(e) => {
                      setPageSize(Number(e.target.value));
                      resetView();
                    }}
                  >
                    {PAGE_SIZES.map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </select>
                  <span>per batch</span>
                </span>
              </label>

              <LevelRange
                from={minLevel}
                to={maxLevel}
                onChange={({ from, to }) => {
                  setMinLevel(from);
                  setMaxLevel(to);
                  resetView();
                }}
              />

              <label className="ctl">
                View
                <select
                  value={view}
                  onChange={(e) => {
                    setView(e.target.value);
                    resetView();
                  }}
                >
                  <option value="">To review</option>
                  <option value="all">All words</option>
                  <option value="known">Known</option>
                  <option value="learning">Learning</option>
                  <option value="ignored">Ignored</option>
                </select>
              </label>

              <input
                type="search"
                className="search-input"
                placeholder="Search words…"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                aria-label="Search words"
              />

              <span className="grow" />
              <span className="muted small hint">Shift-click headers to multi-sort</span>
            </FilterSheet>
          )}

          {ready && (
            <>
              {stats && (
                <p className="stats-line muted small">
                  <strong>{visibleRows.length.toLocaleString()}</strong>
                  {" words left in this batch"}
                  {/* The filter itself is named on the pills (or in the toolbar). This
                      count is only here so a short batch isn't mistaken for the whole book. */}
                  {levelLabel || search ? (
                    <>
                      {" · "}
                      <strong>{stats.filtered.toLocaleString()}</strong>
                      {" match your filter"}
                    </>
                  ) : (
                    toReview && ` · ${stats.remaining.toLocaleString()} to review in book`
                  )}
                </p>
              )}

              {/* Filters are set above; this turns whatever they left into a swipe deck. */}
              {visibleRows.length > 0 && (
                <div className="cards-cta">
                  <button className="btn primary" onClick={() => setCardMode(true)}>
                    Card mode →
                  </button>
                  <span className="muted small">
                    Review these one card at a time — swipe or tap.
                  </span>
                </div>
              )}

              <div className="table-wrap">
                <table className="words">
                  <thead>
                    {table.getHeaderGroups().map((hg) => (
                      <tr key={hg.id}>
                        {hg.headers.map((header) => {
                          const sorted = header.column.getIsSorted();
                          const canSort = header.column.getCanSort();
                          const multi = sorting.length > 1;
                          const align =
                            header.column.id === "count"
                              ? "right"
                              : header.column.id === "triage"
                                ? "right"
                                : "";
                          return (
                            <th
                              key={header.id}
                              className={[
                                `col-${header.column.id}`,
                                align,
                                canSort ? "sortable" : "",
                              ]
                                .filter(Boolean)
                                .join(" ")}
                              onClick={
                                canSort ? header.column.getToggleSortingHandler() : undefined
                              }
                            >
                              {flexRender(
                                header.column.columnDef.header,
                                header.getContext(),
                              )}
                              {sorted && (
                                <span className="sort-ind">
                                  {sorted === "asc" ? " ▲" : " ▼"}
                                  {multi && <sup>{header.column.getSortIndex() + 1}</sup>}
                                </span>
                              )}
                            </th>
                          );
                        })}
                      </tr>
                    ))}
                  </thead>
                  <tbody>
                    {table.getRowModel().rows.map((row) => (
                      <tr key={row.id}>
                        {row.getVisibleCells().map((cell) => {
                          const align =
                            cell.column.id === "count"
                              ? "right"
                              : cell.column.id === "triage"
                                ? "right"
                                : "";
                          return (
                            <td
                              key={cell.id}
                              className={[`col-${cell.column.id}`, align]
                                .filter(Boolean)
                                .join(" ")}
                            >
                              {flexRender(cell.column.columnDef.cell, cell.getContext())}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>

                {visibleRows.length === 0 &&
                  (batchDone ? (
                    <div className="empty batch-done">
                      <p className="muted">Batch triaged — nice work.</p>
                      <button className="btn primary" onClick={reloadQueue}>
                        Load next batch →
                      </button>
                    </div>
                  ) : (
                    <p className="muted empty">
                      {!toReview
                        ? "No words match this view."
                        : levelLabel
                          ? `No untriaged ${levelLabel} words.`
                          : "No words left in the queue — this book is fully triaged."}
                    </p>
                  ))}
              </div>

              {/* Browse other batches; triaging happens per-row, in place. */}
              <div className="review-bar">
                <div className="pager">
                  <button
                    className="btn ghost"
                    disabled={pageIndex === 0}
                    onClick={() => {
                      setPageIndex((p) => Math.max(0, p - 1));
                      setTriaged(new Set());
                    }}
                  >
                    ← Prev
                  </button>
                  <span className="muted small">Batch {pageIndex + 1}</span>
                  <button
                    className="btn ghost"
                    disabled={!hasMore}
                    onClick={() => {
                      setPageIndex((p) => p + 1);
                      setTriaged(new Set());
                    }}
                  >
                    Next →
                  </button>
                </div>
                {toReview && visibleRows.length > 0 && (
                  <div className="review-actions">
                    <button
                      className="btn primary"
                      onClick={() => setConfirmComplete(true)}
                    >
                      Complete batch
                    </button>
                  </div>
                )}
              </div>
            </>
          )}
        </>
      )}

      {confirmFinish && (
        <ConfirmDialog
          title="Finish this book?"
          message="Every remaining untriaged word is marked as known. Use this only when you've worked through the words you care about."
          confirmLabel="Finish book"
          danger
          busy={finish.isPending}
          onConfirm={() => finish.mutate()}
          onCancel={() => setConfirmFinish(false)}
        />
      )}

      {confirmComplete && (
        <ConfirmDialog
          title="Complete this batch?"
          message={`All ${visibleRows.length.toLocaleString()} word${
            visibleRows.length === 1 ? "" : "s"
          } still showing in this batch will be marked as known.`}
          confirmLabel="Mark all known"
          busy={completeBatch.isPending}
          onConfirm={() => completeBatch.mutate()}
          onCancel={() => setConfirmComplete(false)}
        />
      )}

      {cardMode && book && (
        <CardMode
          bookId={id}
          language={book.language}
          rows={visibleRows}
          // Same triage path as the per-row buttons: mark, and drop from the frozen batch.
          onDecide={markWord}
          onRestore={unhideFromBatch}
          onClose={() => setCardMode(false)}
        />
      )}

      {openWord && book && (
        <WordModal
          bookId={id}
          word={openWord.word}
          language={book.language}
          source="book"
          bookScoped
          initial={openWord}
          // Same freeze-the-batch path as the per-row buttons: a status change in the modal
          // drops the word from the current batch without pulling new words in.
          onStatusChange={(word) => hideFromBatch(word)}
          onClose={() => setOpenWord(null)}
        />
      )}
    </section>
  );
}
