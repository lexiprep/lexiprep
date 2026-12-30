import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { gzipSync } from "node:zlib";
import { randomBytes } from "node:crypto";
import { buildApp } from "../src/app.js";
import { db, schema } from "../src/db/client.js";
import { env } from "../src/env.js";
import { blockText, indexBook } from "../src/prepare/indexBook.js";
import { processBook } from "../src/queue/processBook.js";
import { addBookFile, createBook, setUserWord } from "./helpers/db.js";
import { makeEpub } from "./helpers/epub.js";

const token = "rkpat_" + randomBytes(32).toString("base64url");
const remote = {
  id: 8, read_id: 91, read_number: 2, title: "Test Book", author: "Author",
  translated_by: null, language: "English", status: "reading", is_audiobook: false,
  start_page: 1, end_page: 1, current_page: 1, pages_read: 0, has_gaps: false, skipped_ranges: [] as { start_page: number; end_page: number }[],
};
let progress: typeof remote;
let calls: string[];
let fail = false;

beforeEach(() => {
  env.REQUESTO_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  env.REQUESTO_ORIGIN = "http://localhost:9000";
  env.OPENROUTER_API_KEY = "local-test";
  calls = [];
  fail = false;
  progress = { ...remote };
  vi.stubGlobal("fetch", async (input: URL | string, init: RequestInit) => {
    if (String(input).startsWith("http://localhost:9000/")) {
      const owner = new Headers(init.headers).get("authorization") === "Bearer " + token ? 1 : 2;
      return Response.json({
        data: [progress],
        meta: { owner: { id: owner, display_name: "Reader " + owner }, timezone: "Europe/Minsk" },
      });
    }
    if (!String(input).startsWith("https://openrouter.ai/")) throw new Error("Unexpected request");
    calls.push(String(init.body));
    const numbered = JSON.parse(JSON.parse(String(init.body)).messages[1].content);
    const marker = numbered[0].text.match(/Marker\d+/)?.[0];
    const text = marker ? marker + " is present." : "The wolves went after the rabbits.";
    const paragraphs = [{ text, ids: [fail ? 999 : 0] }];
    return Response.json({ choices: [{ message: { content: JSON.stringify({ paragraphs }) } }] });
  });
});

afterEach(() => vi.unstubAllGlobals());

async function fixture() {
  const app = await buildApp({ logger: false });
  async function signUp(name: string) {
    const response = await app.inject({
      method: "POST", url: "/api/auth/sign-up/email",
      payload: { email: name + "@example.com", name, password: "test-password" },
    });
    const cookie = String(response.headers["set-cookie"]).split(";")[0]!;
    const userId = response.json().user.id as string;
    const send = async (url: string, payload?: object, method: "GET" | "POST" | "PUT" | "DELETE" = payload ? "POST" : "GET") => {
      const res = await app.inject({ url, method, headers: { cookie, origin: env.WEB_ORIGIN }, payload });
      return { status: res.statusCode, data: res.json() };
    };
    return { userId, send };
  }
  const alice = await signUp("alice");
  const book = await createBook(alice.userId);
  const text = "BEFORE. Wolves ran. Wolves chased rabbits. future. Wolves ran. AFTER.";
  await addBookFile(book.id, await makeEpub("<p>" + text + "</p>"));
  await processBook(book.id, app.log);
  await indexBook(book.id);
  const path = "/api/books/" + book.id + "/prepare";
  return { app, alice, signUp, path, text, book };
}

it("isolates connections and removes linked positions on disconnect", async () => {
  const { app, alice, signUp, path } = await fixture();
  const bob = await signUp("bob");
  const pending = await alice.send("/api/requesto/preview", { token });
  expect(pending.status).toBe(200);
  expect(JSON.stringify(pending.data)).not.toContain(token);
  expect((await bob.send("/api/requesto/confirm", { id: pending.data.id })).status).toBe(409);
  expect((await alice.send("/api/requesto/confirm", { id: pending.data.id })).status).toBe(200);
  const [stored] = await db.select().from(schema.requestoConnections);
  expect(Buffer.from(stored!.encrypted).includes(token)).toBe(false);
  const rotation = await alice.send("/api/requesto/preview", { token });
  expect((await alice.send("/api/requesto/confirm", { id: rotation.data.id })).status).toBe(200);
  expect((await db.select().from(schema.requestoConnections))[0]!.id).toBe(stored!.id);
  const duplicate = await bob.send("/api/requesto/preview", { token });
  expect((await bob.send("/api/requesto/confirm", { id: duplicate.data.id })).status).toBe(409);
  const other = await bob.send("/api/requesto/preview", { token: "rkpat_" + "A".repeat(43) });
  expect((await bob.send("/api/requesto/confirm", { id: other.data.id })).status).toBe(200);
  expect((await bob.send(path)).status).toBe(404);
  const data = (await alice.send(path)).data;
  const position = {
    revision: data.revision, connectionRevision: data.connectionRevision,
    remote: { bookId: 8, readId: 91 },
  };
  expect((await alice.send(path + "/link")).data.linked).toBe(false);
  expect((await alice.send(path + "/position", position, "PUT")).status).toBe(200);
  expect((await alice.send(path + "/link")).data.linked).toBe(true);
  progress = { ...remote, current_page: 2, pages_read: 1 };
  expect((await alice.send(path)).data.position.page).toBe(2);
  progress = { ...remote };
  const rewound = (await alice.send(path)).data;
  expect(rewound.position.page).toBe(1);
  expect(rewound.canRecap).toBe(false);
  expect((await alice.send(path + "/recaps", { mode: "stop", revision: rewound.revision })).status).toBe(400);
  expect(calls).toHaveLength(0);
  await alice.send("/api/requesto", undefined, "DELETE");
  expect((await alice.send(path)).data.position).toBeNull();
  expect((await bob.send("/api/requesto")).data.ownerId).toBe(2);
  await app.close();
});

it("filters in-window occurrences, clips recaps and meters only successful generations", async () => {
  const { app, alice, path } = await fixture();
  const [block] = await db.select().from(schema.readingBlocks);
  const text = blockText(block!);
  const [index] = await db.select().from(schema.readingIndexes);
  const pages = [0, text.indexOf("Wolves"), text.indexOf("rabbits"), text.indexOf("future"),
    text.indexOf("AFTER"), index!.manifest.pages.at(-1)!];
  await db.update(schema.readingIndexes).set({ manifest: { ...index!.manifest, pages } });
  progress = { ...remote, start_page: 2, end_page: 4, current_page: 2 };
  const pending = await alice.send("/api/requesto/preview", { token });
  await alice.send("/api/requesto/confirm", { id: pending.data.id });
  const initial = (await alice.send(path)).data;
  let revision = initial.revision;
  const link = { revision, connectionRevision: initial.connectionRevision, remote: { bookId: 8, readId: 91 } };
  expect((await alice.send(path + "/position", { ...link, remote: null }, "PUT")).status).toBe(400);
  expect((await alice.send(path + "/position", link, "PUT")).status).toBe(200);
  async function position(page: number) {
    progress = { ...progress, current_page: page, pages_read: page - 2 };
    const data = (await alice.send(path)).data;
    revision = data.revision;
    return data;
  }
  const recap = (mode = "story") => alice.send(path + "/recaps", { revision, mode });
  expect((await position(2)).canRecap).toBe(false);
  expect((await recap()).status).toBe(400);
  expect((await recap("stop")).status).toBe(400);
  expect(calls).toHaveLength(0);
  expect(await db.select().from(schema.featureUsageEvents)).toHaveLength(0);
  expect((await position(4)).canRecap).toBe(true);
  await setUserWord(alice.userId, "en", "run", "known");
  await setUserWord(alice.userId, "en", "wolf", "learning");
  const words = (await alice.send(path + "/words?revision=" + revision + "&length=15&cursor=0&view=all")).data.words;
  expect(words.map((w: { word: string }) => w.word)).toEqual(["future", "wolf"]);
  expect(words[1].learning).toBe(true);
  const sorted = (await alice.send(path + "/words?revision=" + revision + "&length=15&cursor=0&view=all&sort=word:desc")).data;
  expect(sorted.words.map((w: { word: string }) => w.word)).toEqual(["wolf", "future"]);
  expect(sorted.aiEnabled).toBe(true);
  expect(sorted.words[0].aiStatus).toBeNull();
  const filtered = (await alice.send(path + "/words?revision=" + revision + "&length=15&cursor=0&view=learning&search=wol")).data;
  expect(filtered.words.map((w: { word: string }) => w.word)).toEqual(["wolf"]);
  const concurrent = await Promise.all([recap(), recap()]);
  expect(concurrent.some(r => r.status === 200)).toBe(true);
  expect((await recap()).data.result).toBe("The wolves went after the rabbits.");
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain("Wolves");
  expect(calls[0]).not.toMatch(/BEFORE|AFTER|future/);
  fail = true;
  expect((await recap("stop")).status).toBe(502);
  fail = false;
  expect((await recap("stop")).data.quota.remaining).toBe(8);
  const cached = (await alice.send(path + "?recaps=1")).data;
  expect(cached.latestRecap).toEqual({ mode: "stop", result: "The wolves went after the rabbits." });
  expect(cached.quota.remaining).toBe(8);
  await position(3);
  expect((await alice.send(path + "?recaps=1")).data.latestRecap).toBeNull();
  expect((await recap()).data.quota.remaining).toBe(7);
  await db.insert(schema.featureUsageEvents).values(Array.from({ length: 7 }, () => ({
    userId: alice.userId, slug: "reading-recap" as const,
  })));
  expect((await recap()).data.quota.remaining).toBe(0);
  expect((await recap("stop")).status).toBe(429);
  await position(2);
  expect((await recap()).status).toBe(400);
  expect(calls).toHaveLength(4);
  expect(await db.select().from(schema.featureUsageEvents)).toHaveLength(10);
  await app.close();
});

it("does not spend a generation on a fresh selection or a skip-only cursor", async () => {
  const { app, alice, path, book } = await fixture();
  const [index] = await db.select().from(schema.readingIndexes);
  const end = index!.manifest.pages.at(-1)!;
  const pages = Array.from({ length: 49 }, (_, i) => Math.floor((end - 20) * i / 46));
  pages[48] = end;
  pages[46] = end - 20;
  pages[47] = end - 9;
  await db.update(schema.readingIndexes).set({ manifest: { ...index!.manifest, pages } })
    .where(eq(schema.readingIndexes.bookId, book.id));
  const pending = await alice.send("/api/requesto/preview", { token });
  await alice.send("/api/requesto/confirm", { id: pending.data.id });
  progress = { ...remote, start_page: 47, end_page: 48, current_page: 47 };
  const initial = (await alice.send(path)).data;
  const position = {
    revision: initial.revision, connectionRevision: initial.connectionRevision,
    remote: { bookId: 8, readId: 91 },
  };
  expect((await alice.send(path + "/position", position, "PUT")).status).toBe(200);
  expect((await alice.send(path)).data.canRecap).toBe(false);
  progress = { ...progress, current_page: 48, skipped_ranges: [{ start_page: 47, end_page: 47 }] };
  const skipped = (await alice.send(path)).data;
  expect(skipped.position.page).toBe(48);

  const after = (await alice.send(path)).data;
  expect(after.canRecap).toBe(false);
  for (const mode of ["story", "stop"]) {
    expect((await alice.send(path + "/recaps", { mode, revision: after.revision })).status).toBe(400);
  }
  expect(calls).toHaveLength(0);
  expect(await db.select().from(schema.featureUsageEvents)).toHaveLength(0);
  expect(await db.select().from(schema.readingRecaps)).toHaveLength(0);
  progress = { ...progress, current_page: 49, pages_read: 1 };

  const advanced = (await alice.send(path)).data;
  expect(advanced.canRecap).toBe(true);
  expect((await alice.send(path + "/recaps", { mode: "story", revision: advanced.revision })).status).toBe(200);
  expect(calls).toHaveLength(1);
  expect(calls[0]).not.toContain("ran.");
  await app.close();
});

it("limits reminders and reuses only safe story blocks across advances, rewinds and skips", async () => {
  const { app, alice, path, book } = await fixture();
  const lines = Array.from({ length: 152 }, (_, i) => "Marker" + (i + 1) + " is here. ");
  const pages = [0];
  for (const line of lines) pages.push(pages.at(-1)! + line.length);
  const [index] = await db.select().from(schema.readingIndexes);
  await db.update(schema.readingIndexes).set({ manifest: { ...index!.manifest, pages, pdf: true } });
  await db.update(schema.readingBlocks).set({ content: gzipSync(lines.join("")), end: pages.at(-1)! });
  const pending = await alice.send("/api/requesto/preview", { token });
  await alice.send("/api/requesto/confirm", { id: pending.data.id });
  async function move(page: number, skipped = false) {
    progress = {
      ...remote, start_page: 10, end_page: 150, current_page: page, pages_read: page - 10,
      skipped_ranges: skipped ? [{ start_page: 10, end_page: 10 }] : [],
    };
    const { revision, connectionRevision } = (await alice.send(path)).data;
    const saved = await alice.send(path + "/position", {
      revision, connectionRevision, remote: { bookId: 8, readId: 91 },
    }, "PUT");
    expect(saved.status).toBe(200);
    calls = [];
  }
  async function generate(mode = "story") {
    const { revision } = (await alice.send(path)).data;
    const response = await alice.send(path + "/recaps", { revision, mode });
    expect(response.status).toBe(200);
    return response.data.result;
  }
  await move(140);
  await generate("stop");
  expect(calls[0]).toContain("Marker90 ");
  expect(calls[0]).toContain("Marker139 ");
  expect(calls[0]).not.toMatch(/Marker89 |Marker140 /);
  calls = [];
  expect(await generate()).toContain("Marker10 ");
  expect(calls).toHaveLength(5);
  expect(calls[0]).toContain("Marker34 ");
  expect(calls[3]).toContain("Marker89 ");
  expect(calls.join("")).not.toMatch(/Marker9 |Marker140 /);
  await move(141);
  await generate();
  expect(calls).toHaveLength(2);
  expect(calls[0]).toContain("Marker90 ");
  expect(calls[1]).toContain("Marker140 ");
  await move(23);
  await generate();
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain("Marker22 ");
  expect(calls[0]).not.toMatch(/Marker23 |Marker24 /);
  expect(calls[0]).not.toContain("Marker23");
  await move(140, true);
  expect(await generate()).toContain("Marker11 ");
  expect(calls).toHaveLength(2);
  expect(calls.join("")).not.toContain("Marker10 ");
  expect(await db.select().from(schema.featureUsageEvents)).toHaveLength(5);
  await alice.send("/api/requesto", undefined, "DELETE");
  expect(await db.select().from(schema.readingRecapBlocks)).toHaveLength(0);
  await app.close();
});
