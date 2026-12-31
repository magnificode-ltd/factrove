import { parentPort, workerData } from "node:worker_threads";
import PDFDocument from "pdfkit";
import { renderMarkdownToPdf } from "./artifact-pdf-markdown.js";

type WorkerRequest = {
  title: string;
  markdown: string;
  limits: {
    maxPages: number;
    maxBytes: number;
  };
};

type WorkerResponse =
  | { ok: true; pdf: Uint8Array }
  | { ok: false; message: string; limit?: "pages" | "output" };

class PdfRenderLimitError extends Error {
  readonly limit: "pages" | "output";

  constructor(message: string, limit: "pages" | "output") {
    super(message);
    this.name = "PdfRenderLimitError";
    this.limit = limit;
  }
}

const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

const request = workerData as WorkerRequest;

try {
  const pdf = await renderPdf(request.title, request.markdown, request.limits);
  parentPort?.postMessage({ ok: true, pdf } satisfies WorkerResponse);
} catch (error) {
  if (error instanceof PdfRenderLimitError) {
    parentPort?.postMessage({
      ok: false,
      message: error.message,
      limit: error.limit,
    } satisfies WorkerResponse);
  } else {
    parentPort?.postMessage({
      ok: false,
      message: "PDF export could not be rendered.",
    } satisfies WorkerResponse);
  }
}

function renderPdf(
  title: string,
  markdown: string,
  limits: { maxPages: number; maxBytes: number },
): Promise<Uint8Array> {
  const cleanTitle = cleanTitleText(title);
  const cleanMarkdown = cleanText(markdown);

  return new Promise<Uint8Array>((resolve, reject) => {
    let settled = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    const doc = new PDFDocument({ margin: 50 });

    const finish = (settle: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      settle();
    };

    const fail = (error: PdfRenderLimitError): void => {
      finish(() => {
        doc.destroy();
        reject(error);
      });
    };

    let pageCount = 1;
    doc.on("pageAdded", () => {
      pageCount += 1;
      if (pageCount > limits.maxPages) {
        throw new PdfRenderLimitError("PDF export exceeds the page limit.", "pages");
      }
    });

    doc.on("data", (chunk: Buffer) => {
      if (settled) {
        return;
      }
      totalBytes += chunk.byteLength;
      if (totalBytes > limits.maxBytes) {
        fail(new PdfRenderLimitError("PDF export exceeds the output size limit.", "output"));
        return;
      }
      chunks.push(chunk);
    });
    doc.on("error", (error) => {
      finish(() => reject(error));
    });
    doc.on("end", () => {
      finish(() => resolve(Uint8Array.from(Buffer.concat(chunks))));
    });

    try {
      doc.font("Helvetica-Bold").fontSize(20).text(cleanTitle);
      doc.moveDown(1);

      renderMarkdownToPdf(doc, cleanMarkdown, cleanTitle);

      doc.end();
    } catch (error) {
      finish(() => {
        doc.destroy();
        reject(error);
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

