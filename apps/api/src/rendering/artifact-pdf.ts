import PDFDocument from "pdfkit";
import { MAX_MARKDOWN_INPUT_BYTES } from "./html-to-markdown.js";

export type ArtifactPdfLimit = "input" | "time" | "output" | "pages";

export class ArtifactPdfError extends Error {
  readonly limit?: ArtifactPdfLimit;

  constructor(message: string, options?: { cause?: unknown; limit?: ArtifactPdfLimit }) {
    super(message, options);
    this.name = "ArtifactPdfError";
    this.limit = options?.limit;
  }
}

export const MAX_PDF_PAGES = 100;
export const MAX_PDF_BYTES = 20 * 1024 * 1024;
export const PDF_RENDER_TIMEOUT_MS = 10_000;

const IMAGE_PATTERN = /!\[([^\]]*)\]\((?:[^()\n]|\([^)\n]*\))*\)/g;
const REFERENCE_IMAGE_PATTERN = /!\[([^\]]*)\]\[[^\]]*\]/g;
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
const HEADING_PATTERN = /^(#{1,6})\s+(.*?)\s*$/;
const FENCE_PATTERN = /^\s{0,3}(?:```|~~~)/;

export async function renderArtifactPdf(title: string, markdown: string): Promise<Buffer> {
  if (Buffer.byteLength(markdown, "utf8") > MAX_MARKDOWN_INPUT_BYTES) {
    throw new ArtifactPdfError("Artifact exceeds the PDF export input limit.", { limit: "input" });
  }

  return renderPdf(title, markdown);
}

function renderPdf(title: string, markdown: string): Promise<Buffer> {
  const startedAt = Date.now();
  const cleanTitle = cleanTitleText(title);
  const cleanMarkdown = cleanText(markdown);
  const lines = cleanMarkdown.split("\n");

  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    const doc = new PDFDocument({ margin: 50 });

    const finish = (settle: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      settle();
    };

    const timedOut = (): boolean => Date.now() - startedAt > PDF_RENDER_TIMEOUT_MS;
    const fail = (error: ArtifactPdfError): void => {
      finish(() => {
        doc.destroy();
        reject(error);
      });
    };
    const checkBudget = (): void => {
      if (timedOut()) {
        throw new ArtifactPdfError("PDF export took too long.", { limit: "time" });
      }
    };

    let pageCount = 1;
    doc.on("pageAdded", () => {
      pageCount += 1;
      if (pageCount > MAX_PDF_PAGES) {
        throw new ArtifactPdfError("PDF export exceeds the page limit.", { limit: "pages" });
      }
    });

    const timer = setTimeout(() => {
      fail(new ArtifactPdfError("PDF export took too long.", { limit: "time" }));
    }, PDF_RENDER_TIMEOUT_MS);

    doc.on("data", (chunk: Buffer) => {
      if (settled) {
        return;
      }
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_PDF_BYTES) {
        fail(new ArtifactPdfError("PDF export exceeds the output size limit.", { limit: "output" }));
        return;
      }
      if (timedOut()) {
        fail(new ArtifactPdfError("PDF export took too long.", { limit: "time" }));
        return;
      }
      chunks.push(chunk);
    });
    doc.on("error", (error) => {
      finish(() => reject(new ArtifactPdfError("PDF export could not be rendered.", { cause: error })));
    });
    doc.on("end", () => {
      finish(() => resolve(Buffer.concat(chunks)));
    });

    try {
      doc.font("Helvetica-Bold").fontSize(20).text(cleanTitle);
      doc.moveDown(1);
      checkBudget();

      let inCode = false;
      for (const line of lines) {
        checkBudget();
        if (FENCE_PATTERN.test(line)) {
          inCode = !inCode;
          continue;
        }
        if (inCode) {
          doc.font("Courier").fontSize(9).text(line.length === 0 ? " " : line);
        } else {
          const heading = HEADING_PATTERN.exec(line);
          if (heading) {
            const [, marks = "", headingText = ""] = heading;
            const level = marks.length;
            const size = Math.max(12, 20 - (level - 1) * 2);
            doc.font("Helvetica-Bold").fontSize(size).text(renderImageText(headingText));
            doc.moveDown(0.4);
          } else {
            const text = renderImageText(line);
            if (text.trim().length === 0) {
              doc.moveDown(0.5);
            } else {
              doc.font("Helvetica").fontSize(10).text(text);
            }
          }
        }
        checkBudget();
      }

      doc.end();
    } catch (error) {
      finish(() => {
        doc.destroy();
        reject(error instanceof ArtifactPdfError ? error : new ArtifactPdfError("PDF export could not be rendered.", { cause: error }));
      });
    }
  });
}

function cleanTitleText(title: string): string {
  const singleLine = cleanText(title).replace(/\s+/g, " ").trim();
  return singleLine.length === 0 ? "Artifact" : singleLine;
}

function cleanText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u2028\u2029]/g, "\n")
    .replace(/\t/g, "  ")
    .replace(CONTROL_CHARACTERS, "");
}

function renderImageText(line: string): string {
  const withAlt = line.replace(IMAGE_PATTERN, (_match, alt: string) => {
    const altText = cleanText(alt).trim();
    return altText.length === 0 ? "[image]" : altText;
  });
  return withAlt.replace(REFERENCE_IMAGE_PATTERN, (_match, alt: string) => {
    const altText = cleanText(alt).trim();
    return altText.length === 0 ? "[image]" : altText;
  });
}
