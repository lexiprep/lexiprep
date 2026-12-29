import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { request } from "../lib/api";

interface Account {
  ownerId: number;
  displayName: string | null;
  timezone: string;
}

export function SettingsPage() {
  const client = useQueryClient();
  const account = useQuery({
    queryKey: ["requesto"],
    queryFn: () => request<(Account & { checkedAt: string }) | null>("/api/requesto"),
    retry: false,
  });
  const [candidate, setCandidate] = useState<(Account & { id: string }) | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [disconnect, setDisconnect] = useState(false);

  function cancel() {
    setCandidate(null);
    setDisconnect(false);
    setError("");
  }

  async function submit(action: "preview" | "confirm" | "disconnect", token?: string) {
    setBusy(true);
    setError("");
    try {
      if (action === "preview") {
        setCandidate(await request("/api/requesto/preview", {
          method: "POST", body: JSON.stringify({ token }),
        }));
      } else {
        await request(action === "confirm" ? "/api/requesto/confirm" : "/api/requesto", {
          method: action === "confirm" ? "POST" : "DELETE",
          body: action === "confirm" ? JSON.stringify({ id: candidate?.id }) : undefined,
        });
        cancel();
        client.removeQueries({ queryKey: ["prepare"] });
        await account.refetch();
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="prep">
      <h1>Settings</h1>
      <section className="card settings-card requesto-settings">
        <h2>Requesto</h2>
        {account.isPending ? <p>Loading…</p> : account.error ? <p className="error">{account.error.message}</p> : <>
          {account.data ? <div>
            <p><strong className="requesto-status">✓ Connected</strong> as <strong>{account.data.displayName || "Account " + account.data.ownerId}</strong></p>
            <p className="muted small">Last checked {new Date(account.data.checkedAt).toLocaleString()}</p>
          </div> : <p className="muted">Not connected</p>}
          {candidate ? <>
            <p>Link <strong>{candidate.displayName || "Account " + candidate.ownerId}</strong> ({candidate.timezone})?</p>
            <div className="prep-actions">
              <button className="btn primary" disabled={busy} onClick={() => submit("confirm")}>Confirm link</button>
              <button className="btn ghost" disabled={busy} onClick={cancel}>Cancel</button>
            </div>
          </> : disconnect ? <>
            <p>Disconnect Requesto? Lexiprep will delete the saved key, linked reading positions and their recaps.</p>
            <div className="prep-actions">
              <button className="btn danger" disabled={busy} onClick={() => submit("disconnect")}>Disconnect</button>
              <button className="btn ghost" disabled={busy} onClick={cancel}>Cancel</button>
            </div>
          </> : account.data ? (
            <button className="btn" onClick={() => setDisconnect(true)}>Disconnect</button>
          ) : <form className="details-form" onSubmit={event => {
            event.preventDefault();
            const form = event.currentTarget;
            const token = String(new FormData(form).get("token")).trim();
            form.reset();
            void submit("preview", token);
          }}>
            <p>In Requesto Settings, create a personal access token with <code>reading-progress:read</code>.</p>
            <label className="field">Personal access token
              <input name="token" type="password" autoComplete="off" required maxLength={64} />
            </label>
            <div className="prep-actions">
              <button className="btn primary" disabled={busy}>{busy ? "Checking…" : "Connect"}</button>
            </div>
          </form>}
          {error && <p className="error" role="alert">{error}</p>}
        </>}
      </section>
    </div>
  );
}
