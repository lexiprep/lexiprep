import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getSession } from "../auth/session.js";
import { env } from "../env.js";
import { getBoss, READING_INDEX_QUEUE } from "../queue/boss.js";
import { supportsPositions } from "../prepare/indexBook.js";
import { connection, confirm, disconnect, PrepError, preview } from "../prepare/requesto.js";
import { quota } from "../usage/service.js";
import { eligible, latestRecap, recap } from "../prepare/recaps.js";
import { positionInput, refresh, savePosition, source, upcoming, upcomingInput } from "../prepare/session.js";

export async function prepareRoutes(app: FastifyInstance) {
  app.addHook("preHandler", async (req, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (req.method !== "GET" && req.headers.origin !== env.WEB_ORIGIN) {
      return reply.code(403).send({ error: "Invalid origin." });
    }
    const session = await getSession(req);
    if (!session) return reply.code(401).send({ error: "Unauthorized" });
    req.user = session.user;
    req.prepareSessionId = session.session.id;
  });
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof PrepError) return reply.code(error.status).send({ error: error.message });
    if (error instanceof z.ZodError) return reply.code(400).send({ error: "Check the submitted values." });
    return reply.code(500).send({ error: "Unable to prepare this session." });
  });
  app.get("/requesto", async req => {
    const row = await connection(req.user!.id);
    return row ? { ownerId: row.ownerId, displayName: row.displayName, timezone: row.timezone, checkedAt: row.checkedAt } : null;
  });
  app.post("/requesto/preview", async req => {
    const { token } = z.object({ token: z.string().max(64) }).parse(req.body);
    return preview(req.user!.id, req.prepareSessionId, token);
  });
  app.post("/requesto/confirm", async req => {
    const { id } = z.object({ id: z.uuid() }).parse(req.body);
    await confirm(req.user!.id, req.prepareSessionId, id);
    return { ok: true };
  });
  app.delete("/requesto", async req => {
    await disconnect(req.user!.id);
    return { ok: true };
  });

  const base = "/books/:id/prepare";
  const bookId = (params: unknown) => z.object({ id: z.uuid() }).parse(params).id;
  app.get(base + "/link", async req => {
    const userId = req.user!.id;
    const book = await source(userId, bookId(req.params));
    if (!book.selection?.position.remote) return { linked: false };
    await refresh(userId, book);
    return { linked: book.selection.position.page <= book.selection.position.endPage };
  });
  app.get(base, async req => {
    const userId = req.user!.id;
    const book = await source(userId, bookId(req.params));
    if (!book.index) {
      if (!supportsPositions) throw new PrepError("Preparing sessions requires the position-enabled core build.", 503);
      const boss = getBoss();
      const jobs = await boss.findJobs(READING_INDEX_QUEUE, { key: book.id });
      const latest = jobs.sort((a, b) => b.createdOn.getTime() - a.createdOn.getTime())[0];
      if (latest?.state === "failed" && !(req.query as { retry?: string }).retry) {
        throw new PrepError("Indexing failed. Check the original file or reprocess the book before retrying.", 409);
      }
      if (!latest || ["failed", "cancelled", "completed"].includes(latest.state)) {
        await boss.send(READING_INDEX_QUEUE, { bookId: book.id }, { singletonKey: book.id, retryLimit: 1 });
      }
      return { indexing: true };
    }
    let remote = null;
    let warning = null;
    try {
      remote = await refresh(userId, book);
    } catch (error) {
      if (!(error instanceof PrepError)) throw error;
      warning = error.message;
    }
    const position = book.selection?.position.remote ? book.selection.position : null;
    const stale = !!warning && !!position?.remote;

    const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    const language = (s: string) => ({ english: "en", spanish: "es", romanian: "ro" }[s.toLowerCase()] ?? s.toLowerCase());
    const reads = remote?.reads.filter(r => !r.is_audiobook).map(r => ({
      ...r, suggested: normalize(r.title) === normalize(book.title)
        && (!r.language || language(r.language) === book.language)
        && (!r.author || !book.author || normalize(r.author) === normalize(book.author))
        && (!r.translated_by || !book.translator || normalize(r.translated_by) === normalize(book.translator)),
    })).sort((a, b) => Number(b.suggested) - Number(a.suggested));
    const canRecap = !stale && eligible(book);
    const showRecap = (req.query as { recaps?: string }).recaps === "1";
    return {
      title: book.title, language: book.language,
      revision: book.selection?.revision ?? book.index.revision, position, warning, stale,
      reads, connectionRevision: remote?.revision, checkedAt: remote?.checkedAt,
      canRecap,
      latestRecap: showRecap && canRecap ? await latestRecap(userId, book) : null,
      quota: await quota(userId),
    };
  });
  app.put(base + "/position", async req => {
    const book = await source(req.user!.id, bookId(req.params));
    await savePosition(req.user!.id, book, positionInput.parse(req.body));
    return { ok: true };
  });
  app.get(base + "/words", async req => {
    const userId = req.user!.id;
    const book = await source(userId, bookId(req.params));
    const query = upcomingInput.parse(req.query);
    if (!book.index || book.selection?.revision !== query.revision) throw new PrepError("Progress changed. Refresh.", 409);
    if (!book.selection.position.remote) throw new PrepError("Link a Requesto read to see upcoming words.");
    return upcoming(userId, book, query);
  });
  app.post(base + "/recaps", async req => {
    const userId = req.user!.id;
    const { mode, revision } = z.object({ mode: z.enum(["story", "stop"]), revision: z.uuid() }).parse(req.body);
    const book = await source(userId, bookId(req.params));
    if (!book.selection?.position.remote) throw new PrepError("Link a Requesto read to get a recap.");
    await refresh(userId, book);
    if (!book.index || book.selection?.revision !== revision) throw new PrepError("Progress changed. Refresh.", 409);
    const result = await recap(userId, book, mode);
    const latest = await source(userId, book.id);
    if (latest.selection?.position.remote) await refresh(userId, latest);
    if (latest.selection?.revision !== revision) throw new PrepError("Progress changed. Refresh.", 409);
    return { result, quota: await quota(userId) };
  });
}

declare module "fastify" {
  interface FastifyRequest {
    prepareSessionId: string;
  }
}
