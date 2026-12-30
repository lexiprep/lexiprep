import { useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FilterSheet } from "../components/FilterSheet";
import { WordModal } from "../components/WordModal";
import { AiDefinitionButton } from "../components/AiDefinitionButton";
import { LevelBadge } from "../components/badges";
import { LevelRange } from "../components/LevelRange";
import { CountRange } from "../components/CountRange";
import { levelRangeLabel } from "../lib/levels";
import { request, setWordStatus, type AiDefinitionStatus, type UserWordStatus } from "../lib/api";

interface Read {
  id: number;
  read_id: number | null;
  status: string;
  read_number: number;
  title: string;
  author: string | null;
  translated_by: string | null;
  language: string | null;
  start_page: number | null;
  current_page: number | null;
}

interface Position {
  endPage: number;
  page: number;
  gaps?: boolean;
  remote: { bookId: number; readId: number; title: string };
}

interface Prep {
  indexing?: boolean;
  title: string;
  language: string;
  revision: string;
  position: Position | null;
  reads?: Read[];
  connectionRevision?: string;
  checkedAt?: string;
  warning: string | null;
  stale: boolean;
  canRecap: boolean;
  latestRecap?: { mode: "stop" | "story"; result: string } | null;
  quota: { max: number; remaining: number; reset: string; timezone: string };
}

interface Word {
  word: string;
  level: string | null;
  count: number;
  learning: boolean;
  aiStatus: AiDefinitionStatus | null;
}

export function RequestoPicker({ reads, selected, choose, busy }: {
  reads: Read[];
  selected: number | undefined;
  choose: (read: Read) => void;
  busy: boolean;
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
    <label className="field">Search Requesto
      <input type="search" placeholder="Search all books by title or author"
        value={query} onChange={event => setQuery(event.target.value)} />
    </label>
    {!terms.length && <p className="muted small">Currently reading</p>}
    <div className="prep-reads" role="group" aria-label="Requesto books">
      {matches.map(read => <button key={read.id} type="button" className="prep-read"
        disabled={busy || read.read_id == null} aria-pressed={read.read_id === selected}
        onClick={() => choose(read)}>
        <strong>{read.title}</strong>
        <span className="muted small">
          {[read.author, read.translated_by, read.language, read.status !== "reading" && read.status.replaceAll("_", " "),
            read.read_number > 1 && "Read " + read.read_number, read.read_id == null ? "No reading pass"
              : "Next page " + (read.current_page ?? read.start_page ?? 1)].filter(Boolean).join(" · ")}
        </span>
      </button>)}
    </div>
    {!matches.length && <p>{terms.length ? "No matching books." : "Search to find books on hold or in other statuses."}</p>}
  </div>;
}

function BookPicker({ path, data, onSave, onCancel }: {
  path: string;
  data: Prep;
  onSave: () => void;
  onCancel: () => void;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function choose(read: Read) {
    setBusy(true);
    setError("");
    try {
      await request(path + "/position", {
        method: "PUT",
        body: JSON.stringify({
          revision: data.revision, connectionRevision: data.connectionRevision,
          remote: { bookId: read.id, readId: read.read_id },
        }),
      });
      onSave();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="prep-panel">
      <h2>{data.position ? "Change Requesto book" : "Link Requesto book"}</h2>
      {data.connectionRevision
        ? <RequestoPicker reads={data.reads ?? []} selected={data.position?.remote.readId} choose={choose} busy={busy} />
        : data.warning ? <button className="btn" onClick={onSave}>Retry</button>
        : <Link to="/settings">Connect Requesto in Settings</Link>}
      {busy && <p role="status">Linking book…</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {data.position && !data.stale && <button className="btn ghost" disabled={busy} onClick={onCancel}>Cancel</button>}
    </section>
  );
}

const sorts = [
  ["reading", "Reading order"], ["word:asc", "A → Z"], ["word:desc", "Z → A"],
  ["level:asc", "Level ↑"], ["level:desc", "Level ↓"],
  ["count:desc", "Most frequent"], ["count:asc", "Least frequent"],
];

const actions = [
  { status: "learning", label: "Learning", color: "blue" },
  { status: "known", label: "Known", color: "green" },
  { status: "ignored", label: "Ignore", color: "gray" },
] as const;

function Vocabulary({ path, data }: { path: string; data: Prep }) {
  const { id: bookId } = useParams();
  const client = useQueryClient();
  const [filters, setFilters] = useState({
    length: "15", view: "all", sort: "reading", search: "", minLevel: "", maxLevel: "", minCount: "", maxCount: "",
  });
  const { length, view, sort, search, minLevel, maxLevel, minCount, maxCount } = filters;
  const [cursor, setCursor] = useState(0);
  const [word, setWord] = useState<Word>();
  function update(next: Partial<typeof filters>) {
    setFilters(current => ({ ...current, ...next }));
    setCursor(0);
  }
  const words = useQuery({
    queryKey: ["prepare", path, data.revision, filters, cursor],
    queryFn: () => request<{ words: Word[]; next: number | null; total: number; aiEnabled: boolean }>(
      path + "/words?" + new URLSearchParams(Object.entries({ ...filters, revision: data.revision, cursor: String(cursor) }).filter(([, value]) => value !== "")),
    ),
    retry: false,
  });
  function refreshWords() {
    void client.invalidateQueries({ queryKey: ["prepare", path, data.revision] });
    if (cursor && words.data?.words.length === 1) setCursor(Math.max(0, cursor - 40));
  }
  const mark = useMutation({
    mutationFn: ({ word, status }: { word: string; status: UserWordStatus }) =>
      setWordStatus(word, status, data.language, "book", bookId),
    onSuccess: (_, { word }) => {
      refreshWords();
      void client.invalidateQueries({ queryKey: ["word", bookId, word] });
      void client.invalidateQueries({ queryKey: ["book", bookId] });
      void client.invalidateQueries({ queryKey: ["review"] });
    },
  });
  const selected = data.position!;
  const [field, direction] = sort.split(":");
  function header(key: "word" | "level" | "count", label: string) {
    const active = field === key;
    const next = active ? (direction === "asc" ? "desc" : "asc") : key === "count" ? "desc" : "asc";
    return <th className={`col-${key} sortable${key === "count" ? " right" : ""}`}
      aria-sort={active ? direction === "asc" ? "ascending" : "descending" : "none"}>
      <button className="prep-sort" onClick={() => update({ sort: key + ":" + next })}>
        {label}{active && <span className="sort-ind">{direction === "asc" ? " ▲" : " ▼"}</span>}
      </button>
    </th>;
  }
  const level = levelRangeLabel(minLevel, maxLevel);
  const applied = [
    length !== "15" && length + " pages", view !== "all" && (view === "learning" ? "Learning only" : "New only"),
    sort !== "reading" && sorts.find(item => item[0] === sort)?.[1], level && "Level " + level,
    (minCount || maxCount) && "Count " + (minCount || "0") + "–" + (maxCount || "∞"), search && "“" + search + "”",
  ].filter((label): label is string => !!label);
  return (
    <section className="prep-panel">
      <p className="muted small">Pages {selected.page}–{Math.min(selected.endPage, selected.page + Number(length) - 1)}
        {words.data && <> · {words.data.total} words</>}</p>
      <FilterSheet applied={applied}>
        <label className="ctl">Session
          <select value={length} onChange={event => update({ length: event.target.value })}>
            {[1, 5, 10, 15, 20, 30, 50, 100].map(n => <option value={n} key={n}>{n} {n === 1 ? "page" : "pages"}</option>)}
          </select>
        </label>
        <label className="ctl">Words
          <select value={view} onChange={event => update({ view: event.target.value })}>
            <option value="all">New and learning</option>
            <option value="new">New only</option>
            <option value="learning">Learning only</option>
          </select>
        </label>
        <LevelRange from={minLevel} to={maxLevel} onChange={({ from, to }) => update({ minLevel: from, maxLevel: to })} />
        <CountRange session min={minCount} max={maxCount} onChange={({ min, max }) => update({ minCount: min, maxCount: max })} />
        <label className="ctl">Sort
          <select value={sort} onChange={event => update({ sort: event.target.value })}>
            {sorts.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <input type="search" className="search-input" aria-label="Search words" placeholder="Search words…"
          value={search} maxLength={100} onChange={event => update({ search: event.target.value })} />
      </FilterSheet>
      {words.isPending && <p>Loading words…</p>}
      {(words.error || mark.error) && <p className="error">{(words.error || mark.error)?.message}</p>}
      {words.data?.words.length === 0 && <p>No matching words in this session.</p>}
      <div className="table-wrap">
        <table className="words">
          <thead><tr>
            {header("word", "Word")}{header("level", "Level")}{header("count", "Count")}
            <th className="col-triage right">Triage</th>
          </tr></thead>
          <tbody>{words.data?.words.map(item => (
            <tr key={item.word}>
              <td className="col-word"><button className="word-link" onClick={() => setWord(item)}>{item.word}</button></td>
              <td className="col-level"><LevelBadge level={item.level} /></td>
              <td className="col-count right"><span className="num">{item.count}</span></td>
              <td className="col-triage right">
                <span className="row-actions">
                  <AiDefinitionButton bookId={bookId!} word={item.word} aiStatus={item.aiStatus} enabled={words.data!.aiEnabled} />
                  {actions.map(action => {
                    const active = action.status === "learning" && item.learning;
                    return <button key={action.status} className={`btn ${action.color} slim${active ? " active" : ""}`}
                      disabled={active || mark.isPending}
                      onClick={() => mark.mutate({ word: item.word, status: action.status })}>
                      {action.label}
                    </button>;
                  })}
                </span>
              </td>
            </tr>
          ))}</tbody>
        </table>
      </div>
      <div className="pager">
        {cursor > 0 && <button className="btn ghost" onClick={() => setCursor(cursor - 40)}>Previous</button>}
        {words.data?.next != null && <button className="btn ghost" onClick={() => setCursor(words.data!.next!)}>Next</button>}
      </div>
      {word && <WordModal bookId={bookId!} word={word.word} language={data.language} source="book" bookScoped
        initial={{ word: word.word, level: word.level, status: word.learning ? "learning" : null, example: null }}
        onStatusChange={refreshWords} onClose={() => setWord(undefined)} />}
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
  const [result, setResult] = useState(data.latestRecap?.result ?? "");
  const [error, setError] = useState("");
  const [quota, setQuota] = useState(data.quota);
  const [busy, setBusy] = useState(false);
  const position = data.position!;
  const finished = position.page > position.endPage;
  const [mode, setMode] = useState<"stop" | "story">(data.latestRecap?.mode ?? "stop");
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
    <div className="prep-actions prep-progress">
      <strong>{finished ? "Finished" : "Next page " + position.page}</strong>
      <span className="muted small prep-source">Requesto</span>
      <span className="grow" />
      <button className="btn ghost slim" title={data.checkedAt && "Last checked " + new Date(data.checkedAt).toLocaleString()} onClick={onRefresh}>Refresh</button>
      <button className="btn ghost slim" onClick={onEdit}>Change book</button>
    </div>
    {position.remote.title !== data.title && <p className="muted small">Requesto · {position.remote.title}</p>}
    {recaps ? <section className="prep-panel">
      <p className="muted small">{quota.remaining} of {quota.max} recaps left today</p>
      {!data.canRecap && <p>{position.gaps ? "Requesto shows gaps in your reading history." : "Start reading to unlock recaps."}</p>}
      <div className="recap-choices">
        <button className="btn primary recap-choice" disabled={busy || !data.canRecap} onClick={() => generate("stop")}>
          <strong>Quick reminder</strong>
          <span>What just happened? Get a few simple sentences about the last scene.</span>
        </button>
        <button className="btn recap-choice" disabled={busy || !data.canRecap} onClick={() => generate("story")}>
          <strong>Story so far</strong>
          <span>The main events from the beginning to where you stopped, in simple language.</span>
        </button>
      </div>
      {busy && <p role="status">Preparing {title.toLowerCase()}…</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {result && <div>
        <h3>{title}</h3>
        <p className="prep-excerpt">{result}</p>
      </div>}
    </section> : !finished && <Vocabulary path={path} data={data} />}
  </>;
}

export function PreparePage({ recaps = false }: { recaps?: boolean }) {
  const { id } = useParams();
  const path = "/api/books/" + id + "/prepare";
  const [params] = useSearchParams();
  const [editing, setEditing] = useState(params.get("link") === "1");
  const [retry, setRetry] = useState(false);
  const query = useQuery({
    queryKey: ["prepare", path, retry, recaps],
    queryFn: async () => {
      const result = await request<Prep>(path + "?retry=" + Number(retry) + "&recaps=" + Number(recaps));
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
            ? <BookPicker path={path} data={data} key={data.revision + ":" + recaps}
              onCancel={() => setEditing(false)}
              onSave={() => {
                setEditing(false);
                void query.refetch();
              }} />
            : <Session recaps={recaps} path={path} data={data} key={data.revision + ":" + recaps} onEdit={() => setEditing(true)}
              onRefresh={() => void query.refetch()} />}
        </>}
    </div>
  );
}
