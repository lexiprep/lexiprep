import { useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { FilterSheet } from "../components/FilterSheet";
import { ModalOverlay } from "../components/ModalOverlay";
import { request, setWordStatus, type UserWordStatus } from "../lib/api";

interface Skip {
  start_page: number;
  end_page: number;
  start?: number;
  end?: number;
}

interface Read {
  skipped_ranges: Skip[];
  id: number;
  read_id: number | null;
  status: string;
  read_number: number;
  title: string;
  author: string | null;
  translated_by: string | null;
  language: string | null;
  start_page: number | null;
  end_page: number | null;
  current_page: number | null;
  suggested: boolean;
}

interface Position {
  startPage: number;
  endPage: number;
  page: number;
  start?: number;
  end?: number;
  confirmed: number | null;
  skip?: Skip[];
  pagesRead?: number | null;
  gaps?: boolean;
  remote: { bookId: number; readId: number; title: string } | null;
}

interface Prep {
  indexing?: boolean;
  title: string;
  language: string;
  revision: string;
  pdf: boolean;
  pages: number;
  sections: { title: string; page: number; offset: number }[];
  position: Position | null;
  checkedAt?: string;
  reads?: Read[];
  connectionRevision?: string;
  warning: string | null;
  stale: boolean;
  canRecap: boolean;
  before: string;
  offset: number;
  quota: { max: number; remaining: number; reset: string; timezone: string };
}

interface Word {
  word: string;
  form: string;
  level: string | null;
  count: number;
  learning: boolean;
  meanings: { pos: string; gloss: string }[];
}

interface Match {
  start: number;
  end: number;
  before: string;
  after: string;
}

type Boundary = "start" | "end" | "confirmed";

function PassageSearch({ path, field, onPick, skipped = false }: {
  skipped?: boolean;
  path: string;
  field: Boundary;
  onPick: (offset: number) => void;
}) {
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<Match[]>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  return (
    <div className="prep-search">
      <label className="field">{field === "confirmed" ? "Last words you read" : (field === "start" ? "First words of the " : "Last words of the ") + (skipped ? "skipped passage" : "story")}
        <input value={query} onChange={event => {
          setQuery(event.target.value);
          setMatches(undefined);
        }} disabled={pending} placeholder="Paste an exact phrase" />
      </label>
      <button className="btn" disabled={pending || query.trim().length < 3} onClick={async () => {
        setError("");
        setPending(true);
        try {
          setMatches(await request<Match[]>(path + "/locate", {
            method: "POST", body: JSON.stringify({ query: query.trim() }),
          }));
        } catch (err) {
          setError((err as Error).message);
        } finally {
          setPending(false);
        }
      }}>Find passage</button>
      {error && <p className="error">{error}</p>}
      {matches?.length === 0 && <p>Try a shorter phrase with the same punctuation.</p>}
      {matches?.map(match => (
        <button className="prep-match" key={match.start} onClick={() => onPick(field === "start" ? match.start : match.end)}>
          …{match.before}<strong>{query.trim()}</strong>{match.after}…
        </button>
      ))}
    </div>
  );
}

export function RequestoPicker({ reads, selected, choose }: {
  reads: Read[];
  selected: number | undefined;
  choose: (value: number) => void;
}) {
  const [query, setQuery] = useState("");
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const matches = reads.filter(read => {
    if (!terms.length) return read.status === "reading";
    const details = [read.title, read.author, read.translated_by, read.language, read.status]
      .join(" ").toLowerCase().replaceAll("_", " ");
    return terms.every(term => details.includes(term));
  });
  return <div className="prep-search">
    <label className="field">Link Requesto
      <input type="search" placeholder="Search all books by title or author"
        value={query} onChange={event => setQuery(event.target.value)} />
    </label>
    <p className="muted small" role="status">
      {terms.length ? "All statuses" : "Currently reading"} · {matches.length} {matches.length === 1 ? "book" : "books"}
    </p>
    <div className="prep-reads" role="group" aria-label="Requesto books">
      {matches.map(read => <button key={read.id} type="button" className="prep-read"
        disabled={read.read_id == null} aria-pressed={read.read_id === selected}
        onClick={() => choose(read.read_id!)}>
        <strong>{read.title}</strong>
        <span className="small">{[read.author, read.translated_by, read.language].filter(Boolean).join(" · ")}</span>
        <span className="muted small">
          {read.suggested && "Suggested · "}{read.status.replaceAll("_", " ")} · {
            read.read_id == null ? "No reading pass" : "Read " + read.read_number
          }{read.start_page != null && read.end_page != null && " · Pages " + read.start_page + "–" + read.end_page}
        </span>
      </button>)}
    </div>
    {!matches.length && <p>{terms.length ? "No matching books." : "Search to find books on hold or in other statuses."}</p>}
    {selected && <button className="linkbtn" onClick={() => choose(0)}>Use manual position</button>}
  </div>;
}

function PositionEditor({ path, data, onSave, onCancel }: {
  path: string;
  data: Prep;
  onSave: () => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState<Position>(data.position && !data.stale ? data.position : {
    startPage: 1, endPage: data.pages, page: 1, confirmed: null, remote: null,
  });
  const [boundary, setBoundary] = useState<Boundary>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const payload = {
    ...draft, revision: data.revision, connectionRevision: data.connectionRevision,
    confirmedSkips: draft.skip?.filter(s => s.start != null && s.end != null),
  };
  const preview = useQuery({
    queryKey: ["prepare", path, "passages", payload],
    queryFn: () => request<{ start: string; end: string; before: string; offset: number }>(path + "/passages", {
      method: "POST", body: JSON.stringify(payload),
    }),
    retry: false,
  });
  const selected = draft.remote?.readId;
  function choose(value: number) {
    const read = data.reads?.find(item => item.read_id === value);
    setBoundary(undefined);
    if (!read?.read_id) {
      setDraft({ ...draft, remote: null, confirmed: null, skip: [] });
      return;
    }
    setDraft({
      startPage: read.start_page ?? 1, endPage: read.end_page ?? data.pages,
      page: read.current_page ?? read.start_page ?? 1, confirmed: null, skip: read.skipped_ranges,
      remote: { bookId: read.id, readId: read.read_id, title: read.title },
    });
  }

  return (
    <section className="card prep-panel">
      <h2>Reading position</h2>
      {data.connectionRevision ? <RequestoPicker reads={data.reads ?? []} selected={selected} choose={choose} />
        : <Link to="/settings">Connect Requesto in Settings</Link>}
      {draft.remote && <p>Selected: {draft.remote.title}</p>}
      <p className="muted small">{data.pdf ? "PDF" : "Estimated PocketBook Built-in"} · {data.pages} pages</p>
      <div className="prep-pages">
        {(["startPage", "endPage", "page"] as const).map((field, i) => <label className="field" key={field}>
          {["First page", "Last page", "Next page"][i]}
          <input type="number" min={1} max={data.pages + (i === 2 ? 1 : 0)}
            value={draft[field] || ""} disabled={!!draft.remote}
            onChange={event => setDraft({
              ...draft, [field]: Number(event.target.value), confirmed: null,
              ...(field === "startPage" ? { start: undefined } : field === "endPage" ? { end: undefined } : {}),
            })} />
        </label>)}
      </div>
      {data.sections.length > 1 && <label className="field">Jump to section
        <select value="" onChange={event => {
          const section = data.sections[Number(event.target.value)];
          if (section) setDraft({ ...draft, page: section.page, confirmed: null });
        }} disabled={!!draft.remote}>
          <option value="">Choose a section</option>
          {data.sections.map((s, i) => <option value={i} key={i}>{s.page} · {s.title}</option>)}
        </select>
      </label>}
      {preview.data && <>
        {(["start", "end", "confirmed"] as const).map((field, i) => (
          <div className="prep-boundary" key={field}>
            <strong>{["Story begins", "Story ends", "Last passage read"][i]}</strong>
            <p>{field === "confirmed" ? preview.data.before || "At the start" : preview.data[field]}</p>
            <button className="btn ghost slim" onClick={() => setBoundary(boundary === field ? undefined : field)}>
              {boundary === field ? "Close search" : "Find exact passage"}
            </button>
            {boundary === field && <PassageSearch path={path} field={field} onPick={offset => {
              setDraft({ ...draft, [field]: offset, ...(field !== "confirmed" ? { confirmed: null } : {}) });
              setBoundary(undefined);
            }} />}
          </div>
        ))}
        {!data.pdf && draft.skip?.map((skip, i) => <details key={skip.start_page}>
          <summary>Skipped pages {skip.start_page}–{skip.end_page} · {skip.start != null && skip.end != null ? "Confirmed" : "Find boundaries for recaps"}</summary>
          {(["start", "end"] as const).map(field => <PassageSearch skipped key={field} path={path} field={field}
            onPick={offset => setDraft({ ...draft, skip: draft.skip!.map((s, j) => i === j ? { ...s, [field]: offset } : s) })} />)}
        </details>)}
        {preview.data.before.trim() && <label className="prep-confirm">
          <input type="checkbox" checked={draft.confirmed !== null}
            onChange={event => setDraft({ ...draft, confirmed: event.target.checked ? preview.data.offset : null })} />
          I’ve read through the last passage shown above.
        </label>}
      </>}
      {(error || preview.error) && <p className="error" role="alert">{error || preview.error?.message}</p>}
      <div className="prep-actions">
        <button className="btn primary" disabled={!preview.data || busy} onClick={async () => {
          setBusy(true);
          try {
            await request(path + "/position", { method: "PUT", body: JSON.stringify(payload) });
            onSave();
          } catch (err) {
            setError((err as Error).message);
          } finally {
            setBusy(false);
          }
        }}>Save position</button>
        {data.position && !data.stale && <button className="btn ghost" onClick={onCancel}>Cancel</button>}
      </div>
    </section>
  );
}

function Vocabulary({ path, data }: { path: string; data: Prep }) {
  const [length, setLength] = useState(15);
  const [view, setView] = useState("all");
  const [cursor, setCursor] = useState(0);
  const [word, setWord] = useState<Word>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const words = useQuery({
    queryKey: ["prepare", path, data.revision, length, view, cursor],
    queryFn: () => request<{ words: Word[]; next: number | null }>(
      path + "/words?" + new URLSearchParams({ revision: data.revision, length: String(length), view, cursor: String(cursor) }),
    ),
    retry: false,
  });
  const selected = data.position!;
  return (
    <section className="prep-panel">
      <h2>Upcoming vocabulary</h2>
      <p className="muted small">Pages {selected.page}–{Math.min(selected.endPage, selected.page + length - 1)} · In reading order</p>
      <FilterSheet applied={[...(length !== 15 ? [length + " pages"] : []), ...(view !== "all" ? [view === "learning" ? "Learning only" : "New only"] : [])]}>
        <label className="ctl">Session
          <select value={length} onChange={event => {
            setLength(Number(event.target.value));
            setCursor(0);
          }}>
            {[1, 5, 10, 15, 20, 30, 50, 100].map(n => <option value={n} key={n}>{n} {n === 1 ? "page" : "pages"}</option>)}
          </select>
        </label>
        <label className="ctl">Words
          <select value={view} onChange={event => {
            setView(event.target.value);
            setCursor(0);
          }}>
            <option value="all">New and learning</option>
            <option value="new">New only</option>
            <option value="learning">Learning only</option>
          </select>
        </label>
      </FilterSheet>
      {words.isPending && <p>Loading words…</p>}
      {words.error && <p className="error">{words.error.message}</p>}
      {words.data?.words.length === 0 && <p>No matching words in this session.</p>}
      <div className="card">
        {words.data?.words.map(item => (
          <button key={item.word} className="prep-word" onClick={() => {
            setError("");
            setWord(item);
          }}>
            <span className="grow">
              <strong>{item.word}</strong>
              {item.form !== item.word && <span className="muted small"> · {item.form}</span>}
            </span>
            {item.learning && <span className="pill blue">Learning</span>}
            <span className="small muted">{item.level ?? "—"}</span>
            <span className="num">{item.count}×</span>
          </button>
        ))}
      </div>
      <div className="prep-actions">
        {cursor > 0 && <button className="btn" onClick={() => setCursor(0)}>Back to first words</button>}
        {words.data?.next != null && <button className="btn" onClick={() => setCursor(words.data!.next!)}>Next words</button>}
      </div>
      {word && <ModalOverlay onClose={() => setWord(undefined)}>
        <div className="modal-body">
          <h2>{word.word}</h2>
          {word.meanings.length ? word.meanings.map((sense, i) => <p key={i}><em>{sense.pos}</em> {sense.gloss}</p>) : <p>No dictionary entry available.</p>}
          {error && <p className="error">{error}</p>}
        </div>
        <div className="modal-foot prep-actions">
          {(["learning", "known", "ignored"] as UserWordStatus[]).map(status => (
            <button key={status} className="btn" disabled={busy || (status === "learning" && word.learning)}
              onClick={async () => {
                setBusy(true);
                try {
                  await setWordStatus(word.word, status, data.language, "book");
                  setWord(undefined);
                  await words.refetch();
                } catch (err) {
                  setError((err as Error).message);
                } finally {
                  setBusy(false);
                }
              }}>{status === "learning" ? "Learning" : status === "known" ? "Known" : "Ignore"}</button>
          ))}
          <button className="btn ghost" onClick={() => setWord(undefined)}>Close</button>
        </div>
      </ModalOverlay>}
    </section>
  );
}

function Session({ path, data, recaps, onEdit, onRefresh }: {
  recaps: boolean;
  path: string;
  data: Prep;
  onEdit: () => void;
  onRefresh: () => void;
}) {
  const [result, setResult] = useState("");
  const [error, setError] = useState("");
  const [quota, setQuota] = useState(data.quota);
  const [busy, setBusy] = useState(false);
  const position = data.position!;
  const finished = position.page > position.endPage;
  const atStart = (position.page === position.startPage && !position.confirmed)
    || (position.pagesRead === 0 && position.page !== position.startPage);
  const [mode, setMode] = useState<"stop" | "story">("stop");
  const title = mode === "stop" ? "Quick reminder" : "Story so far";
  async function generate(mode: "stop" | "story") {
    setMode(mode);
    setBusy(true);
    setError("");
    setResult("");
    try {
      const response = await request<{ result: string; quota: Prep["quota"] }>(path + "/recaps", {
        method: "POST", body: JSON.stringify({ revision: data.revision, mode }),
      });
      setResult(response.result);
      setQuota(response.quota);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return <>
    <section className="card prep-panel">
      <h2>{finished ? "End of selection" : "Next page " + position.page}</h2>
      <p className="muted small">
        {position.remote ? position.remote.title + " · Requesto" : "Manual"} · Pages {position.startPage}–{position.endPage}
        {" · "}{position.confirmed !== null ? "Confirmed passage" : data.pdf ? "PDF" : "Estimated Built-in position"}
      </p>
      {data.checkedAt && <p className="muted small">Checked {new Date(data.checkedAt).toLocaleString()}</p>}
      <div className="prep-actions">
        <button className="btn" onClick={onEdit}>Change position</button>
        {position.remote && <button className="btn ghost" onClick={onRefresh}>Refresh</button>}
      </div>
    </section>
    {recaps ? <section className="prep-panel">
      <h2>Recaps</h2>
      <p className="muted small">{quota.remaining} of {quota.max} left today · Resets at midnight ({quota.timezone})</p>
      {!data.canRecap && <p>{atStart ? "Start reading to unlock recaps." : position.confirmed === null
        ? "Confirm the last passage you read to unlock recaps." : position.gaps ? "Requesto shows gaps in your reading history." : "Confirm skipped passages under Change position."}</p>}
      <div className="recap-choices">
        <button className="btn primary recap-choice" disabled={busy || !data.canRecap} onClick={() => generate("stop")}>
          <strong>Quick reminder</strong>
          <span>What just happened? Get a few simple sentences about the last scene.</span>
        </button>
        <button className="btn recap-choice" disabled={busy || !data.canRecap} onClick={() => generate("story")}>
          <strong>Story so far</strong>
          <span>Get a short retelling in simple language, from the start of your selection to where you stopped.</span>
        </button>
      </div>
      {busy && <p role="status">Preparing {title.toLowerCase()}…</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {result && <div>
        <h3>{title}</h3>
        <p className="prep-excerpt">{result}</p>
      </div>}
    </section> : !finished && position.remote ? <Vocabulary path={path} data={data} />
      : !finished && <p>Link a Requesto book under Change position to see upcoming vocabulary.</p>}
  </>;
}

export function PreparePage({ recaps = false }: { recaps?: boolean }) {
  const { id } = useParams();
  const path = "/api/books/" + id + "/prepare";
  const [params] = useSearchParams();
  const [editing, setEditing] = useState(params.get("link") === "1");
  const [retry, setRetry] = useState(false);
  const query = useQuery({
    queryKey: ["prepare", path, editing, retry],
    queryFn: async () => {
      const result = await request<Prep>(path + "?link=" + Number(editing) + "&retry=" + Number(retry));
      if (retry) setRetry(false);
      return result;
    },
    refetchInterval: q => q.state.data?.indexing ? 2000 : false,
    refetchOnWindowFocus: false,
    retry: false,
    gcTime: 0,
  });
  const data = query.data;
  return (
    <div className="prep">
      <nav className="prep-actions" aria-label="Reading tools">
        <Link to={"/books/" + id} className="linkbtn">← Book</Link>
        {recaps && data?.position?.remote && data.position.page <= data.position.endPage &&
          <Link to={"/books/" + id + "/prepare"} className="linkbtn">Upcoming vocabulary</Link>}
        {!recaps && <Link to={"/books/" + id + "/recaps"} className="linkbtn">Recaps</Link>}
      </nav>
      <h1>{data?.title ?? "Prepare"}</h1>
      {query.error ? <div>
        <p className="error">{query.error.message}</p>
        <button className="btn" onClick={() => setRetry(true)}>Retry</button>
      </div> :
        query.isFetching || !data ? <p>Checking progress…</p> :
        data.indexing ? <p>Indexing reading order…</p> : <>
          {data.warning && <p className="error">{data.warning}</p>}
          {editing || !data.position || data.stale
            ? <PositionEditor path={path} data={data} key={data.revision}
              onCancel={() => setEditing(false)}
              onSave={() => {
                setEditing(false);
                if (!editing) void query.refetch();
              }} />
            : <Session recaps={recaps} path={path} data={data} key={data.revision} onEdit={() => setEditing(true)}
              onRefresh={() => void query.refetch()} />}
        </>}
    </div>
  );
}
