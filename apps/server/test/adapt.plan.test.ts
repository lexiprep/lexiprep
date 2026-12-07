import { describe, expect, it } from "vitest";
import {
  bookFrequencies,
  packChunks,
  planChunk,
  sourceOutside,
  strengthFor,
  type ClassifiedToken,
  type PreflightWord,
} from "../src/adapt/plan.js";

function words(n: number): string {
  return Array.from({ length: n }, () => "alpha").join(" ");
}

function token(
  lemma: string,
  status: ClassifiedToken["status"],
  count = 1,
): ClassifiedToken[] {
  return Array.from({ length: count }, () => ({
    word: lemma,
    lemma,
    stop: false,
    proper: false,
    status,
  }));
}

describe("sourceOutside", () => {
  it("counts unmarked and learning as outside known, and ignores stopwords, names and ignored", () => {
    const rows: PreflightWord[] = [
      { lemma: "casa", count: 50, stop: false, proper: false, status: "known" },
      { lemma: "barco", count: 30, stop: false, proper: false, status: null },
      { lemma: "navegar", count: 20, stop: false, proper: false, status: "learning" },
      { lemma: "el", count: 100, stop: true, proper: false, status: null },
      { lemma: "montecristo", count: 40, stop: false, proper: true, status: null },
      { lemma: "foo", count: 10, stop: false, proper: false, status: "ignored" },
    ];
    const measured = sourceOutside(rows);
    expect(measured.content).toBe(100);
    expect(measured.outside).toBe(50);
    expect(measured.above).toBe(true);
  });

  it("allows a source that is exactly 40% outside known", () => {
    const rows: PreflightWord[] = [
      { lemma: "known", count: 60, stop: false, proper: false, status: "known" },
      { lemma: "new", count: 40, stop: false, proper: false, status: null },
    ];
    expect(sourceOutside(rows).above).toBe(false);
  });

  it("refuses a source one occurrence past 40%", () => {
    const rows: PreflightWord[] = [
      { lemma: "known", count: 59, stop: false, proper: false, status: "known" },
      { lemma: "new", count: 41, stop: false, proper: false, status: null },
    ];
    expect(sourceOutside(rows).above).toBe(true);
  });
});

describe("strengthFor", () => {
  it("uses a light touch at 85% overlap and plain words below that", () => {
    expect(strengthFor(100, 15)).toBe("light");
    expect(strengthFor(100, 16)).toBe("plain");
  });
});

describe("planChunk", () => {
  const freq = new Map([
    ["alpha", 100],
    ["beta", 50],
    ["gamma", 10],
    ["zzz", 1000],
  ]);

  it("copies a chunk that is already inside the keep-budget", () => {
    const tokens = [...token("known", "known", 92), ...token("beta", "learning", 8)];
    const plan = planChunk(tokens, freq, 0.1);
    expect(plan.copyThrough).toBe(true);
    expect(plan.replace).toEqual([]);
  });

  it("fills the budget with learning lemmas before more frequent unmarked ones", () => {
    const tokens = [
      ...token("zzz", null, 2),
      ...token("aaa", "learning", 2),
      ...token("known", "known", 16),
    ];
    const plan = planChunk(tokens, freq, 0.1);
    expect(plan.keep).toEqual(["aaa"]);
    expect(plan.replace).toEqual(["zzz"]);
    expect(plan.copyThrough).toBe(false);
  });

  it("keeps only the most frequent learning lemma when that lemma alone exceeds the budget", () => {
    const tokens = [
      ...token("alpha", "learning", 30),
      ...token("beta", "learning", 5),
      ...token("gamma", null, 4),
      ...token("known", "known", 61),
    ];
    const plan = planChunk(tokens, freq, 0.1);
    expect(plan.keep).toEqual(["alpha"]);
    expect(plan.replace).toEqual(["beta", "gamma"]);
  });

  it("replaces every not-known lemma when the keep rate is zero", () => {
    const tokens = [...token("alpha", "learning", 5), ...token("known", "known", 5)];
    const plan = planChunk(tokens, freq, 0);
    expect(plan.keep).toEqual([]);
    expect(plan.replace).toEqual(["alpha"]);
  });

  it("leaves stopwords, names and ignored lemmas off the replace list", () => {
    const tokens: ClassifiedToken[] = [
      { word: "the", lemma: "the", stop: true, proper: false, status: null },
      { word: "montecristo", lemma: "montecristo", stop: false, proper: true, status: null },
      { word: "junk", lemma: "junk", stop: false, proper: false, status: "ignored" },
      ...token("alpha", null, 5),
    ];
    const plan = planChunk(tokens, freq, 0);
    expect(plan.replace).toEqual(["alpha"]);
    expect(plan.names).toEqual(["montecristo"]);
  });
});

describe("packChunks", () => {
  it("keeps adding paragraphs until the chunk would pass 1500 words", () => {
    const chunks = packChunks([words(600), words(600), words(600)].join("\n\n"));
    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.split(/\s+/)).toHaveLength(1200);
    expect(chunks[1]!.split(/\s+/)).toHaveLength(600);
  });

  it("does not start a new chunk before 1000 words", () => {
    const chunks = packChunks([words(400), words(400), words(400)].join("\n\n"));
    expect(chunks).toHaveLength(1);
  });

  it("leaves a single long paragraph whole", () => {
    const chunks = packChunks(words(2000));
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.split(/\s+/)).toHaveLength(2000);
  });
});

describe("bookFrequencies", () => {
  it("sums content-word occurrences and skips stopwords, names and ignored lemmas", () => {
    const freq = bookFrequencies(
      [
        { word: "ships", lemma: "ship", count: 4, isStopword: false, properNoun: null },
        { word: "ship", lemma: "ship", count: 2, isStopword: false, properNoun: null },
        { word: "the", lemma: "the", count: 50, isStopword: true, properNoun: null },
        { word: "edmond", lemma: "edmond", count: 9, isStopword: false, properNoun: "confirmed" },
        { word: "junk", lemma: "junk", count: 3, isStopword: false, properNoun: null },
      ],
      new Map([["junk", "ignored"]]),
    );
    expect(freq.get("ship")).toBe(6);
    expect(freq.has("the")).toBe(false);
    expect(freq.has("edmond")).toBe(false);
    expect(freq.has("junk")).toBe(false);
  });
});
