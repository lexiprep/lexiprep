import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { and, eq, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { requestoConnections as connections, requestoPending as pending } from "../db/schema.js";
import { env } from "../env.js";

export class PrepError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

const page = z.number().int().positive();
const read = z.object({
  id: page, read_id: page.nullable(), read_number: page,
  title: z.string(), author: z.string().nullable(), translated_by: z.string().nullable(),
  language: z.string().nullable(), status: z.string(), is_audiobook: z.boolean(),
  start_page: page.nullable(), end_page: page.nullable(), current_page: page.nullable(),
  pages_read: z.number().int().nonnegative(), has_gaps: z.boolean(),
  skipped_ranges: z.array(z.object({ start_page: page, end_page: page })),
});
const response = z.object({
  data: z.array(read),
  meta: z.object({
    owner: z.object({ id: page, display_name: z.string().nullable() }),
    timezone: z.string().nullable(),
  }),
});
export type RemoteRead = z.infer<typeof read>;

function key() {
  const value = env.REQUESTO_ENCRYPTION_KEY;
  if (!value || !/^[a-f0-9]{64}$/i.test(value)) {
    throw new PrepError("Requesto linking needs a server encryption key.", 503);
  }
  return Buffer.from(value, "hex");
}

function encrypt(token: string, userId: string, id: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), nonce);
  cipher.setAAD(Buffer.from(JSON.stringify([userId, id])));
  const data = Buffer.concat([cipher.update(token), cipher.final()]);
  return Buffer.concat([Buffer.from([1]), nonce, cipher.getAuthTag(), data]);
}

function decrypt(row: { encrypted: Buffer; userId: string; id: string }) {
  const data = Buffer.from(row.encrypted);
  if (data[0] !== 1) throw new Error("Unsupported key version");
  const cipher = createDecipheriv("aes-256-gcm", key(), data.subarray(1, 13));
  cipher.setAAD(Buffer.from(JSON.stringify([row.userId, row.id])));
  cipher.setAuthTag(data.subarray(13, 29));
  return Buffer.concat([cipher.update(data.subarray(29)), cipher.final()]).toString();
}

async function fetchReads(token: string) {
  if (!/^rkpat_[A-Za-z0-9_-]{43}$/.test(token)) throw new PrepError("Enter a Requesto personal access token.");
  const origin = new URL(env.REQUESTO_ORIGIN);
  const local = env.NODE_ENV !== "production" && ["localhost", "127.0.0.1", "host.docker.internal"].includes(origin.hostname);
  if (origin.protocol !== "https:" && !(local && origin.protocol === "http:")) throw new PrepError("Requesto requires HTTPS.", 503);
  try {
    const res = await fetch(new URL("/api/integration/v1/reading-progress", origin), {
      headers: { Authorization: "Bearer " + token },
      redirect: "error", signal: AbortSignal.timeout(8000), cache: "no-store",
    });
    if (res.status === 401 || res.status === 403) {
      throw new PrepError("Requesto refused access. Check the key and its reading-progress:read scope.", 403);
    }
    if (!res.ok) throw new Error();
    const result = response.parse(await res.json());
    const timezone = result.meta.timezone || "UTC";
    new Intl.DateTimeFormat("en", { timeZone: timezone });
    return { ownerId: result.meta.owner.id, displayName: result.meta.owner.display_name, timezone, reads: result.data };
  } catch (error) {
    if (error instanceof PrepError) throw error;
    throw new PrepError("Requesto is unavailable. Try again or set a manual position.", 502);
  }
}

export async function connection(userId: string) {
  const [row] = await db.select().from(connections).where(eq(connections.userId, userId));
  return row;
}

export async function preview(userId: string, sessionId: string, token: string) {
  const id = randomUUID();
  const encrypted = encrypt(token, userId, id);
  const previous = await connection(userId);
  const { ownerId, displayName, timezone } = await fetchReads(token);
  await db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${userId}, 0))`);
    const [active] = await tx.select({ revision: connections.revision }).from(connections).where(eq(connections.userId, userId));
    if (active?.revision !== previous?.revision) throw new PrepError("Connection changed. Connect again.", 409);
    await tx.delete(pending).where(lt(pending.expiresAt, new Date()));
    await tx.delete(pending).where(eq(pending.sessionId, sessionId));
    await tx.insert(pending).values({
      id, userId, sessionId, previous: previous?.revision, ownerId, displayName, timezone, encrypted,
      expiresAt: new Date(Date.now() + 300_000),
    });
  });
  return { id, ownerId, displayName, timezone, replacing: !!previous && previous.ownerId !== ownerId };
}

export async function confirm(userId: string, sessionId: string, id: string) {
  await db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${userId}, 0))`);
    const [candidate] = await tx.delete(pending).where(and(
      eq(pending.userId, userId), eq(pending.sessionId, sessionId), eq(pending.id, id),
    )).returning();
    const [current] = await tx.select().from(connections).where(eq(connections.userId, userId));
    if (!candidate || candidate.expiresAt < new Date() || candidate.previous !== (current?.revision ?? null)) {
      throw new PrepError("Connection expired or changed. Connect again.", 409);
    }
    const { ownerId, displayName, timezone } = candidate;
    const same = current?.ownerId === ownerId;
    const connectionId = same ? current.id : randomUUID();
    const values = {
      ownerId, displayName, timezone, encrypted: encrypt(decrypt(candidate), userId, connectionId),
      revision: randomUUID(), checkedAt: new Date(),
    };
    if (same) {
      await tx.update(connections).set(values).where(eq(connections.userId, userId));
    } else {
      await tx.delete(connections).where(eq(connections.userId, userId));
      const [created] = await tx.insert(connections).values({ ...values, userId, id: connectionId })
        .onConflictDoNothing().returning({ id: connections.id });
      if (!created) throw new PrepError("This account cannot be linked.", 409);
    }
    await tx.delete(pending).where(eq(pending.userId, userId));
  });
}

export async function disconnect(userId: string) {
  await db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${userId}, 0))`);
    await tx.delete(pending).where(eq(pending.userId, userId));
    await tx.delete(connections).where(eq(connections.userId, userId));
  });
}

export async function shelf(userId: string) {
  const row = await connection(userId);
  if (!row) return null;
  let token: string;
  try {
    token = decrypt(row);
  } catch {
    throw new PrepError("The saved Requesto key is unavailable. Reconnect in Settings.", 409);
  }
  const result = await fetchReads(token);
  if (row.ownerId !== result.ownerId) throw new PrepError("Requesto account changed. Reconnect.", 409);
  const [checked] = await db.update(connections).set({ checkedAt: new Date() })
    .where(and(eq(connections.userId, userId), eq(connections.revision, row.revision)))
    .returning({ checkedAt: connections.checkedAt });
  if (!checked) throw new PrepError("Connection changed. Refresh.", 409);
  return { id: row.id, revision: row.revision, reads: result.reads, checkedAt: checked.checkedAt };
}
