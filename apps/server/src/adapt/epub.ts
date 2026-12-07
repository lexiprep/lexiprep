import JSZip from "jszip";

export interface EpubSection {
  title: string | null;
  text: string;
}

export interface EpubBookInput {
  id: string;
  title: string;
  author: string | null;
  language: string;
  sections: EpubSection[];
}

function xml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function paragraphs(text: string): string {
  const parts = text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) return "<p></p>";
  return parts.map((p) => `<p>${xml(p)}</p>`).join("\n");
}

/** A download name that marks this file as the adapted edition. */
export function adaptationFilename(title: string): string {
  const base = title.replace(/[^\w\s.-]+/g, "").trim().slice(0, 80) || "book";
  return `${base} (adapted).epub`;
}

/**
 * A minimal EPUB 3: one XHTML document per section, title and author copied
 * from the book, the book's language, no images and no original styling.
 * `mimetype` is stored first and uncompressed, which is what readers require.
 */
export async function buildAdaptationEpub(book: EpubBookInput): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file(
    "META-INF/container.xml",
    `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
  );

  const manifest: string[] = [
    `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
  ];
  const spine: string[] = [];
  const navItems: string[] = [];

  book.sections.forEach((section, i) => {
    const id = `s${i}`;
    const href = `${id}.xhtml`;
    const title = section.title?.trim() || `Section ${i + 1}`;
    manifest.push(
      `<item id="${id}" href="${href}" media-type="application/xhtml+xml"/>`,
    );
    spine.push(`<itemref idref="${id}"/>`);
    navItems.push(`<li><a href="${href}">${xml(title)}</a></li>`);
    zip.file(
      `OEBPS/${href}`,
      `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${xml(book.language)}" lang="${xml(book.language)}">
<head><title>${xml(title)}</title></head>
<body>
<h1>${xml(title)}</h1>
${paragraphs(section.text)}
</body>
</html>`,
    );
  });

  const author = book.author?.trim()
    ? `<dc:creator>${xml(book.author.trim())}</dc:creator>`
    : "";
  zip.file(
    "OEBPS/content.opf",
    `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="${xml(book.language)}">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">urn:uuid:${xml(book.id)}</dc:identifier>
    <dc:title>${xml(book.title)}</dc:title>
    <dc:language>${xml(book.language)}</dc:language>
    ${author}
    <meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d{3}Z$/, "Z")}</meta>
  </metadata>
  <manifest>
    ${manifest.join("\n    ")}
  </manifest>
  <spine>
    ${spine.join("\n    ")}
  </spine>
</package>`,
  );
  zip.file(
    "OEBPS/nav.xhtml",
    `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Contents</title></head>
<body>
<nav epub:type="toc"><ol>
${navItems.join("\n")}
</ol></nav>
</body>
</html>`,
  );

  return zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 9 },
  });
}
