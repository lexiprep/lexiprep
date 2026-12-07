import { describe, expect, it } from "vitest";
import { ROMANIAN_STOPWORDS } from "../src/stopwords/romanian.js";

describe("Romanian stopwords", () => {
  it("includes the spec's function words and keeps the homographs", () => {
    for (const word of ["și", "de", "cu", "pe", "din", "în"]) {
      expect(ROMANIAN_STOPWORDS.has(word), word).toBe(true);
    }
    // Also ordinary words: era (era), fii (sons), da (to give), fură (they steal), iar (again).
    for (const word of ["era", "fii", "da", "fură", "iar", "om", "carte", "merge"]) {
      expect(ROMANIAN_STOPWORDS.has(word), word).toBe(false);
    }
  });

  it("is a lowercase closed class with no single-letter words", () => {
    expect(ROMANIAN_STOPWORDS.size).toBeGreaterThan(100);
    for (const word of ROMANIAN_STOPWORDS) {
      expect(word, word).toBe(word.toLowerCase());
      expect(word.length, word).toBeGreaterThan(1);
    }
  });
});
