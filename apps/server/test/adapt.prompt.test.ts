import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import { buildAdaptationPrompt } from "../src/adapt/prompt.js";
import { adaptationFilename, buildAdaptationEpub } from "../src/adapt/epub.js";

describe("buildAdaptationPrompt", () => {
  it("lists the lemmas to replace and never a known-vocabulary list", () => {
    const { system, user } = buildAdaptationPrompt({
      language: "es",
      target: "approximate",
      strength: "plain",
      replace: ["barco", "navegar"],
      names: ["edmond"],
      reminder: "The ship left the port.",
      text: "El barco de Edmond iba a navegar.",
    });
    const instruction = user.split("\nPassage:\n")[0]!;
    expect(system).toContain("Spanish");
    expect(system.toLowerCase()).toContain("do not translate");
    expect(system.toLowerCase()).not.toContain("known");
    expect(instruction).toContain("barco, navegar");
    expect(instruction).toContain("edmond");
    expect(instruction).not.toContain("casa");
    expect(instruction.toLowerCase()).not.toContain("known");
    expect(user).toContain("El barco de Edmond iba a navegar.");
  });

  it("tells the simplest pass to use a beginner's vocabulary", () => {
    const { system } = buildAdaptationPrompt({
      language: "ro",
      target: "lowest",
      strength: "plain",
      replace: ["corabie"],
      names: [],
      reminder: null,
      text: "Corabia a plecat.",
    });
    expect(system).toContain("Romanian");
    expect(system).toContain("beginner");
  });
});

describe("buildAdaptationEpub", () => {
  it("stores the mimetype uncompressed and one document per section", async () => {
    const bytes = await buildAdaptationEpub({
      id: "11111111-1111-1111-1111-111111111111",
      title: "El conde",
      author: "Dumas",
      language: "es",
      sections: [{ title: "Uno", text: "El barco salió.\n\nLuego volvió." }],
    });
    const zip = await JSZip.loadAsync(bytes);
    const mimetype = zip.file("mimetype");
    expect(mimetype).not.toBeNull();
    expect(await mimetype!.async("string")).toBe("application/epub+zip");
    const chapter = await zip.file("OEBPS/s0.xhtml")!.async("string");
    expect(chapter).toContain("El barco salió.");
    expect(chapter).toContain("<p>Luego volvió.</p>");
    const opf = await zip.file("OEBPS/content.opf")!.async("string");
    expect(opf).toContain("<dc:language>es</dc:language>");
    expect(opf).toContain("Dumas");
    expect(adaptationFilename("El conde")).toBe("El conde (adapted).epub");
  });
});
