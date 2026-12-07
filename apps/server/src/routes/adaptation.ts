import type { FastifyInstance } from "fastify";
import { requireAuth } from "../auth/session.js";
import {
  AdaptationRejected,
  adaptationEpub,
  adaptationView,
  requestAdaptation,
} from "../adapt/service.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function adaptationRoutes(app: FastifyInstance): Promise<void> {
  app.addHook("preHandler", requireAuth);

  app.post("/books/:id/adaptation", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!UUID_RE.test(id)) {
      reply.code(404);
      return { error: "Book not found" };
    }
    const body = (request.body ?? {}) as { target?: unknown };
    try {
      const result = await requestAdaptation(request.user!.id, id, body.target);
      reply.code(202);
      return result;
    } catch (err) {
      if (err instanceof AdaptationRejected) {
        if (err.retryAfter !== undefined) reply.header("Retry-After", String(err.retryAfter));
        reply.code(err.statusCode);
        return {
          error: err.message,
          ...(err.slug ? { slug: err.slug, retryAfter: err.retryAfter } : {}),
        };
      }
      throw err;
    }
  });

  app.get("/books/:id/adaptation", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!UUID_RE.test(id)) {
      reply.code(404);
      return { error: "Book not found" };
    }
    const view = await adaptationView(request.user!.id, id);
    if (!view) {
      reply.code(404);
      return { error: "Book not found" };
    }
    return view;
  });

  app.get("/books/:id/adaptation.epub", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!UUID_RE.test(id)) {
      reply.code(404);
      return { error: "Book not found" };
    }
    const file = await adaptationEpub(request.user!.id, id);
    if (!file) {
      reply.code(404);
      return { error: "No adaptation to download" };
    }
    return reply
      .header("content-type", "application/epub+zip")
      .header("content-disposition", `attachment; filename="${file.filename}"`)
      .send(file.bytes);
  });
}
