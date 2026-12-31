import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified, type Processor } from "unified";

type MdNode = {
  type: string;
  value?: string | null;
  children?: MdNode[];
  depth?: number;
  url?: string;
  alt?: string | null;
  identifier?: string;
  label?: string;
  ordered?: boolean;
  start?: number | null;
  checked?: boolean | null;
};

type InlineStyle = {
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  color?: string;
  underline?: boolean;
  strike?: boolean;
  link?: string;
};

type InlineRun = {
  value: string;
  style: InlineStyle;
  hardBreak?: boolean;
};

type RenderSettings = {
  definitions: Map<string, string>;
  left: number;
};

type ListLabel =
  | { kind: "text"; text: string }
  | { kind: "bullet"; depth: number; suffix: string };

type ImageInfo = {
  url: string;
  alt: string;
};

const DEFAULT_FONT_SIZE = 10;
const CODE_FONT_SIZE = 9;
const LIST_INDENT = 18;
const BLOCKQUOTE_INDENT = 14;
const TABLE_CELL_PADDING_X = 4;
const TABLE_CELL_PADDING_Y = 4;
const TABLE_ROW_GAP = 5;
const CODE_BLOCK_PADDING = 4;
const HEADING_SIZES = [18, 16, 14, 13, 12, 11] as const;
const BULLET_GLYPH = "•";
const NESTED_BULLET_RADIUS = 2.2;
const NESTED_SQUARE_SIZE = 4.2;
const COLORS = {
  black: "#000000",
  mutedGray: "#6b7280",
  lightGray: "#f3f4f6",
  borderGray: "#9ca3af",
  linkBlue: "#2563eb",
} as const;
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  nbsp: " ",
};

export function renderMarkdownToPdf(doc: PDFKit.PDFDocument, markdown: string, title = ""): void {
  const root = parseMarkdown(markdown);
  const blocks = root.children ?? [];
  const definitions = collectDefinitions(blocks);
  const settings: RenderSettings = {
    definitions,
    left: doc.page.margins.left,
  };
  const normalizedTitle = normalizeWhitespace(title);
  const firstBlock = blocks[0];
  let blocksToRender = blocks;

  if (
    normalizedTitle.length > 0 &&
    firstBlock?.type === "heading" &&
    firstBlock.depth === 1 &&
    normalizeWhitespace(nodePlainText(firstBlock, definitions)) === normalizedTitle
  ) {
    blocksToRender = blocks.slice(1);
  }

  renderBlocks(doc, blocksToRender, settings);
}

function parseMarkdown(markdown: string): MdNode {
  const processor = (unified as unknown as () => Processor)().use(remarkParse).use(remarkGfm);
  return processor.parse(markdown) as unknown as MdNode;
}

function collectDefinitions(blocks: MdNode[]): Map<string, string> {
  const definitions = new Map<string, string>();
  for (const node of blocks) {
    if (node.type !== "definition") {
      continue;
    }
    const identifier = typeof node.identifier === "string" ? node.identifier.toLowerCase() : "";
    const url = typeof node.url === "string" ? node.url : "";
    if (identifier.length > 0) {
      definitions.set(identifier, url);
    }
  }
  return definitions;
}

function renderBlocks(doc: PDFKit.PDFDocument, blocks: MdNode[], settings: RenderSettings): void {
  for (const node of blocks) {
    renderBlock(doc, node, settings);
  }
}

function renderBlock(doc: PDFKit.PDFDocument, node: MdNode, settings: RenderSettings): void {
  switch (node.type) {
    case "heading":
      renderHeading(doc, node, settings);
      return;
    case "paragraph":
      renderParagraph(doc, node, settings);
      return;
    case "list":
      renderList(doc, node, settings, 0);
      return;
    case "blockquote":
      renderBlockquote(doc, node, settings);
      return;
    case "code":
      renderCodeBlock(doc, node, settings);
      return;
    case "thematicBreak":
      renderThematicBreak(doc, settings);
      return;
    case "table":
      renderTable(doc, node, settings);
      return;
    case "footnoteDefinition":
      renderFootnoteDefinition(doc, node, settings);
      return;
    case "html":
      renderHtmlBlock(doc, node, settings);
      return;
    case "image":
    case "imageReference":
      renderImageBlock(doc, node, settings);
      return;
    case "definition":
      return;
    case "root":
      renderBlocks(doc, node.children ?? [], settings);
      return;
    default:
      renderUnknownBlock(doc, node, settings);
  }
}

function renderHeading(doc: PDFKit.PDFDocument, node: MdNode, settings: RenderSettings): void {
  const depth = Math.min(6, Math.max(1, typeof node.depth === "number" ? node.depth : 1));
  const size = HEADING_SIZES[depth - 1] ?? DEFAULT_FONT_SIZE;
  doc.font("Helvetica-Bold").fontSize(size).fillColor(COLORS.black);
  doc.moveDown(0.4);
  renderInlineNodeChildren(
    doc,
    node.children ?? [],
    { bold: true, italic: false, code: false },
    size,
    settings.left,
    doc.y,
    availableWidth(doc, settings.left),
    settings.definitions,
  );
  doc.font("Helvetica").fontSize(DEFAULT_FONT_SIZE).fillColor(COLORS.black);
  doc.moveDown(0.6);
}

function renderParagraph(doc: PDFKit.PDFDocument, node: MdNode, settings: RenderSettings): void {
  doc.font("Helvetica").fontSize(DEFAULT_FONT_SIZE).fillColor(COLORS.black);
  renderInlineNodeChildren(
    doc,
    node.children ?? [],
    { bold: false, italic: false, code: false },
    DEFAULT_FONT_SIZE,
    settings.left,
    doc.y,
    availableWidth(doc, settings.left),
    settings.definitions,
  );
  doc.font("Helvetica").fontSize(DEFAULT_FONT_SIZE).fillColor(COLORS.black);
  doc.moveDown(0.5);
}

function renderInlineNodeChildren(
  doc: PDFKit.PDFDocument,
  children: MdNode[],
  baseStyle: InlineStyle,
  fontSize: number,
  x: number,
  y: number,
  width: number,
  definitions: Map<string, string>,
): void {
  const runs: InlineRun[] = [];
  for (const child of children) {
    collectInlineRuns(child, baseStyle, runs, definitions);
  }
  renderInlineRuns(doc, runs, fontSize, x, y, width, baseStyle.color ?? COLORS.black);
}

function collectInlineRuns(
  node: MdNode,
  style: InlineStyle,
  runs: InlineRun[],
  definitions: Map<string, string>,
): void {
  switch (node.type) {
    case "text": {
      const value = normalizeInlineText(node.value ?? "");
      if (value.length > 0) {
        runs.push({ value, style });
      }
      return;
    }
    case "break":
      runs.push({ value: "\n", style, hardBreak: true });
      return;
    case "strong":
      for (const child of node.children ?? []) {
        collectInlineRuns(child, { ...style, bold: true }, runs, definitions);
      }
      return;
    case "emphasis":
      for (const child of node.children ?? []) {
        collectInlineRuns(child, { ...style, italic: true }, runs, definitions);
      }
      return;
    case "inlineCode": {
      const value = normalizeInlineText(node.value ?? "");
      if (value.length > 0) {
        runs.push({ value, style: { ...style, code: true } });
      }
      return;
    }
    case "delete":
      for (const child of node.children ?? []) {
        collectInlineRuns(child, style, runs, definitions);
      }
      return;
    case "link": {
      const url = typeof node.url === "string" ? node.url.trim() : "";
      const linkStyle: InlineStyle = allowedLinkTarget(url)
        ? { ...style, color: COLORS.linkBlue, underline: true, link: url }
        : { ...style, link: undefined };
      const children = node.children ?? [];
      if (children.length === 0) {
        if (url.length > 0) {
          runs.push({ value: url, style: linkStyle });
        }
        return;
      }
      for (const child of children) {
        collectInlineRuns(child, linkStyle, runs, definitions);
      }
      return;
    }
    case "linkReference": {
      const identifier = typeof node.identifier === "string" ? node.identifier.toLowerCase() : "";
      const url = (definitions.get(identifier) ?? "").trim();
      const linkStyle: InlineStyle = allowedLinkTarget(url)
        ? { ...style, color: COLORS.linkBlue, underline: true, link: url }
        : { ...style, link: undefined };
      for (const child of node.children ?? []) {
        collectInlineRuns(child, linkStyle, runs, definitions);
      }
      return;
    }
    case "image":
    case "imageReference": {
      const image = resolveImage(node, definitions);
      runs.push({
        value: renderImagePlaceholder(image),
        style: imagePlaceholderStyle(style),
      });
      return;
    }
    case "footnoteReference": {
      const label =
        typeof node.label === "string"
          ? node.label
          : typeof node.identifier === "string"
            ? node.identifier
            : "";
      runs.push({ value: `[${label}]`, style });
      return;
    }
    case "html": {
      const value = normalizeInlineText(stripHtmlTags(node.value ?? ""));
      if (value.length > 0) {
        runs.push({ value, style });
      }
      return;
    }
    default: {
      if ((node.children?.length ?? 0) > 0) {
        for (const child of node.children ?? []) {
          collectInlineRuns(child, style, runs, definitions);
        }
      } else if (typeof node.value === "string") {
        const value = normalizeInlineText(node.value);
        if (value.length > 0) {
          runs.push({ value, style });
        }
      }
    }
  }
}

function renderInlineRuns(
  doc: PDFKit.PDFDocument,
  runs: InlineRun[],
  fontSize: number,
  x: number,
  y: number,
  width: number,
  baseColor: string,
): void {
  const safeWidth = Math.max(1, width);
  const groups: InlineRun[][] = [[]];
  for (const run of runs) {
    if (run.hardBreak) {
      groups.push([]);
    } else {
      groups[groups.length - 1]?.push(run);
    }
  }

  let currentY = y;
  for (const group of groups) {
    const visibleRuns = group.filter((run) => run.value.length > 0);
    if (visibleRuns.length === 0) {
      doc.font("Helvetica").fontSize(fontSize).fillColor(baseColor);
      doc.x = x;
      doc.y = currentY;
      doc.moveDown(1);
      currentY = doc.y;
      continue;
    }

    doc.x = x;
    doc.y = currentY;
    for (let index = 0; index < visibleRuns.length; index += 1) {
      const run = visibleRuns[index];
      if (!run) {
        continue;
      }
      const style = run.style;
      doc.font(fontForStyle(style)).fontSize(fontSize).fillColor(style.color ?? baseColor);
      const options: PDFKit.Mixins.TextOptions = {
        width: safeWidth,
        align: "left",
        continued: index < visibleRuns.length - 1,
        underline: style.underline === true,
        strike: style.strike === true,
        link: style.link ?? null,
      };
      doc.text(run.value, options);
    }
    currentY = doc.y;
  }

  doc.font("Helvetica").fontSize(DEFAULT_FONT_SIZE).fillColor(COLORS.black);
  doc.x = x;
  doc.y = currentY;
}

function fontForStyle(style: InlineStyle): string {
  if (style.code) {
    return "Courier";
  }
  const bold = style.bold === true;
  const italic = style.italic === true;
  if (bold && italic) {
    return "Helvetica-BoldOblique";
  }
  if (bold) {
    return "Helvetica-Bold";
  }
  if (italic) {
    return "Helvetica-Oblique";
  }
  return "Helvetica";
}

function renderList(
  doc: PDFKit.PDFDocument,
  node: MdNode,
  settings: RenderSettings,
  depth: number,
): void {
  const items = node.children ?? [];
  if (items.length === 0) {
    return;
  }

  const ordered = node.ordered === true;
  const start = typeof node.start === "number" && Number.isInteger(node.start) ? node.start : 1;
  let number = ordered ? start : 1;
  const anchor = settings.left + depth * LIST_INDENT;

  for (const item of items) {
    let label: ListLabel;
    if (ordered) {
      let labelText = `${number}. `;
      number += 1;
      if (item.checked === true) {
        labelText += "[x] ";
      } else if (item.checked === false) {
        labelText += "[ ] ";
      }
      label = { kind: "text", text: labelText };
    } else {
      let suffix = "";
      if (item.checked === true) {
        suffix = "[x] ";
      } else if (item.checked === false) {
        suffix = "[ ] ";
      }
      label = { kind: "bullet", depth, suffix };
    }
    renderListItem(doc, item, settings, depth, anchor, label);
  }
}

function renderListItem(
  doc: PDFKit.PDFDocument,
  item: MdNode,
  settings: RenderSettings,
  depth: number,
  anchor: number,
  label: ListLabel,
): void {
  const children = item.children ?? [];
  doc.font("Helvetica").fontSize(DEFAULT_FONT_SIZE).fillColor(COLORS.black);
  ensureLineSpace(doc, doc.currentLineHeight(true));
  const labelY = doc.y;
  let labelWidth: number;
  if (label.kind === "text") {
    doc.x = anchor;
    doc.y = labelY;
    doc.text(label.text, anchor, labelY, { lineBreak: false });
    labelWidth = doc.widthOfString(label.text);
  } else {
    doc.font("Helvetica").fontSize(DEFAULT_FONT_SIZE).fillColor(COLORS.black);
    const bulletWidth = renderBullet(doc, label.depth, anchor, labelY, doc.currentLineHeight(true));
    doc.font("Helvetica").fontSize(DEFAULT_FONT_SIZE).fillColor(COLORS.black);
    if (label.suffix.length > 0) {
      doc.x = anchor + bulletWidth;
      doc.y = labelY;
      doc.text(label.suffix, anchor + bulletWidth, labelY, { lineBreak: false });
    }
    labelWidth = bulletWidth + doc.widthOfString(label.suffix);
  }
  const contentX = anchor + labelWidth + 2;
  const firstChild = children[0];

  if (firstChild?.type !== "paragraph") {
    doc.x = contentX;
    doc.y = labelY + doc.currentLineHeight(true);
    for (const child of children) {
      if (child.type === "list") {
        renderList(doc, child, settings, depth + 1);
      } else {
        renderBlock(doc, child, { ...settings, left: contentX });
      }
    }
    return;
  }

  renderInlineNodeChildren(
    doc,
    firstChild.children ?? [],
    { bold: false, italic: false, code: false },
    DEFAULT_FONT_SIZE,
    contentX,
    labelY,
    availableWidth(doc, contentX),
    settings.definitions,
  );

  for (let index = 1; index < children.length; index += 1) {
    const child = children[index];
    if (!child) {
      continue;
    }
    if (child.type === "list") {
      renderList(doc, child, settings, depth + 1);
    } else {
      renderBlock(doc, child, { ...settings, left: contentX });
    }
  }
}

function renderBullet(
  doc: PDFKit.PDFDocument,
  depth: number,
  x: number,
  y: number,
  lineHeight: number,
): number {
  doc.font("Helvetica").fontSize(DEFAULT_FONT_SIZE).fillColor(COLORS.black);
  const spaceWidth = doc.widthOfString(" ");
  if (depth === 0) {
    doc.text(BULLET_GLYPH, x, y, { lineBreak: false });
    return doc.widthOfString(BULLET_GLYPH) + spaceWidth;
  }

  const centerY = y + lineHeight * 0.35;
  if (depth === 1) {
    doc.save();
    doc.lineWidth(0.8);
    doc.strokeColor(COLORS.black);
    doc.circle(x + NESTED_BULLET_RADIUS, centerY, NESTED_BULLET_RADIUS).stroke();
    doc.restore();
    return NESTED_BULLET_RADIUS * 2 + spaceWidth;
  }

  doc.save();
  doc.fillColor(COLORS.black);
  doc.rect(x, centerY - NESTED_SQUARE_SIZE / 2, NESTED_SQUARE_SIZE, NESTED_SQUARE_SIZE).fill();
  doc.restore();
  return NESTED_SQUARE_SIZE + spaceWidth;
}

function renderBlockquote(doc: PDFKit.PDFDocument, node: MdNode, settings: RenderSettings): void {
  doc.font("Helvetica").fontSize(DEFAULT_FONT_SIZE).fillColor(COLORS.black);
  doc.moveDown(0.4);
  const quoteTop = doc.y;
  renderBlocks(doc, node.children ?? [], {
    ...settings,
    left: settings.left + BLOCKQUOTE_INDENT,
  });
  const quoteBottom = doc.y;
  const barHeight = Math.min(
    Math.max(0, quoteBottom - quoteTop),
    Math.max(0, doc.page.maxY() - quoteTop),
  );
  if (barHeight > 0) {
    doc.save();
    doc.rect(settings.left + 4, quoteTop, 2, barHeight).fill(COLORS.borderGray);
    doc.restore();
  }
  doc.font("Helvetica").fontSize(DEFAULT_FONT_SIZE).fillColor(COLORS.black);
  doc.moveDown(0.4);
}

function renderCodeBlock(doc: PDFKit.PDFDocument, node: MdNode, settings: RenderSettings): void {
  const value = typeof node.value === "string" ? node.value : "";
  const width = availableWidth(doc, settings.left);
  doc.font("Courier").fontSize(CODE_FONT_SIZE).fillColor(COLORS.black);
  doc.moveDown(0.3);
  const content = value.length === 0 ? " " : value;
  const lineHeight = doc.currentLineHeight(true);
  const textHeight = Math.max(lineHeight, doc.heightOfString(content, { width }));
  const usableHeight = doc.page.maxY() - doc.page.margins.top;
  if (doc.y + textHeight + CODE_BLOCK_PADDING * 2 > doc.page.maxY()) {
    if (doc.y > doc.page.margins.top) {
      doc.addPage();
    }
    doc.y = doc.page.margins.top;
    doc.x = settings.left;
  }

  const top = doc.y;
  const rectTop = Math.max(doc.page.margins.top, top - CODE_BLOCK_PADDING);
  const rectBottom = Math.min(
    doc.page.maxY(),
    top + Math.min(textHeight, usableHeight) + CODE_BLOCK_PADDING,
  );
  if (rectBottom > rectTop) {
    doc.save();
    doc
      .rect(settings.left - CODE_BLOCK_PADDING, rectTop, width + CODE_BLOCK_PADDING * 2, rectBottom - rectTop)
      .fill(COLORS.lightGray);
    doc.restore();
  }

  doc.font("Courier").fontSize(CODE_FONT_SIZE).fillColor(COLORS.black);
  doc.x = settings.left;
  doc.y = top;
  doc.text(content, { width });
  doc.font("Helvetica").fontSize(DEFAULT_FONT_SIZE).fillColor(COLORS.black);
  doc.moveDown(0.5);
}

function renderThematicBreak(doc: PDFKit.PDFDocument, settings: RenderSettings): void {
  doc.font("Helvetica").fontSize(DEFAULT_FONT_SIZE).fillColor(COLORS.black);
  doc.moveDown(0.3);
  ensureLineSpace(doc, 10);
  const y = doc.y;
  const width = availableWidth(doc, settings.left);
  doc.save();
  doc.strokeColor(COLORS.borderGray).lineWidth(1);
  doc.moveTo(settings.left, y).lineTo(settings.left + width, y).stroke();
  doc.restore();
  doc.y = y + 8;
  doc.moveDown(0.3);
}

function renderTable(doc: PDFKit.PDFDocument, node: MdNode, settings: RenderSettings): void {
  const rows = (node.children ?? []).filter((child) => child.type === "tableRow");
  if (rows.length === 0) {
    return;
  }

  const columnCount = rows.reduce(
    (maximum, row) => Math.max(maximum, row.children?.length ?? 0),
    0,
  );
  if (columnCount === 0) {
    return;
  }

  const emptyCell: MdNode = { type: "tableCell", children: [] };
  const cellTexts = rows.map((row) => {
    const cells = row.children ?? [];
    return Array.from({ length: columnCount }, (_, index) =>
      normalizeWhitespace(nodePlainText(cells[index] ?? emptyCell, settings.definitions)),
    );
  });
  const maxLengths = Array.from({ length: columnCount }, (_, index) =>
    Math.max(1, ...cellTexts.map((row) => row[index]?.length ?? 0)),
  );
  const widths = allocateColumnWidths(maxLengths, availableWidth(doc, settings.left));
  const tableWidth = widths.reduce((sum, width) => sum + width, 0);

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    if (!row) {
      continue;
    }
    const header = rowIndex === 0;
    const cells = row.children ?? [];
    const fontName = header ? "Helvetica-Bold" : "Helvetica";
    doc.font(fontName).fontSize(DEFAULT_FONT_SIZE).fillColor(COLORS.black);
    const lineHeight = doc.currentLineHeight(true);
    let textHeight = lineHeight;

    for (let index = 0; index < columnCount; index += 1) {
      const columnWidth = widths[index] ?? 0;
      const contentWidth = Math.max(2, columnWidth - TABLE_CELL_PADDING_X * 2);
      const text = cellTexts[rowIndex]?.[index] ?? "";
      if (text.length > 0) {
        textHeight = Math.max(textHeight, doc.heightOfString(text, { width: contentWidth }));
      }
    }

    const rowHeight = textHeight + TABLE_CELL_PADDING_Y * 2;
    const usableHeight = doc.page.maxY() - doc.page.margins.top;
    if (doc.y + rowHeight > doc.page.maxY() && rowHeight <= usableHeight) {
      doc.addPage();
      doc.x = settings.left;
      doc.y = doc.page.margins.top;
    }

    const rowTop = doc.y;
    let rowBottom = rowTop + rowHeight;

    if (header) {
      doc.save();
      doc.rect(settings.left, rowTop, tableWidth, rowHeight).fill(COLORS.lightGray);
      doc.restore();
    }

    let columnX = settings.left;
    for (let index = 0; index < columnCount; index += 1) {
      const cell = cells[index] ?? emptyCell;
      const columnWidth = widths[index] ?? 0;
      const contentWidth = Math.max(2, columnWidth - TABLE_CELL_PADDING_X * 2);
      const cellX = columnX + TABLE_CELL_PADDING_X;
      const cellY = rowTop + TABLE_CELL_PADDING_Y;
      const text = cellTexts[rowIndex]?.[index] ?? "";

      if (header) {
        if (text.length > 0) {
          doc.font("Helvetica-Bold").fontSize(DEFAULT_FONT_SIZE).fillColor(COLORS.black);
          doc.x = cellX;
          doc.y = cellY;
          doc.text(text, { width: contentWidth });
        }
      } else if ((cell.children?.length ?? 0) > 0) {
        doc.x = cellX;
        doc.y = cellY;
        renderInlineNodeChildren(
          doc,
          cell.children ?? [],
          { bold: false, italic: false, code: false },
          DEFAULT_FONT_SIZE,
          cellX,
          cellY,
          contentWidth,
          settings.definitions,
        );
        const actualBottom = doc.y + TABLE_CELL_PADDING_Y;
        if (actualBottom > rowBottom) {
          rowBottom = actualBottom;
        }
      }

      columnX += columnWidth;
    }

    doc.save();
    doc.strokeColor(COLORS.borderGray).lineWidth(0.75);
    doc.moveTo(settings.left, rowTop).lineTo(settings.left + tableWidth, rowTop).stroke();
    doc.moveTo(settings.left, rowBottom).lineTo(settings.left + tableWidth, rowBottom).stroke();
    let borderX = settings.left;
    for (let index = 0; index <= columnCount; index += 1) {
      doc.moveTo(borderX, rowTop).lineTo(borderX, rowBottom).stroke();
      if (index < columnCount) {
        borderX += widths[index] ?? 0;
      }
    }
    doc.restore();

    doc.font("Helvetica").fontSize(DEFAULT_FONT_SIZE).fillColor(COLORS.black);
    doc.x = settings.left;
    doc.y = rowBottom + TABLE_ROW_GAP;
  }
}

function allocateColumnWidths(maxLengths: number[], available: number): number[] {
  const count = maxLengths.length;
  if (count === 0) {
    return [];
  }
  const weights = maxLengths.map((length) => Math.max(1, length + 2));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  if (totalWeight <= 0) {
    return Array.from({ length: count }, () => available / count);
  }

  const minimum = Math.min(36, available / count);
  let widths = weights.map((weight) => (available * weight) / totalWeight);
  for (let pass = 0; pass < count; pass += 1) {
    const belowMinimum = widths.filter((width) => width < minimum).length;
    if (belowMinimum === 0) {
      break;
    }
    const flexibleIndices = widths
      .map((width, index) => ({ width, index }))
      .filter((entry) => entry.width >= minimum)
      .map((entry) => entry.index);
    if (flexibleIndices.length === 0) {
      widths = widths.map(() => minimum);
      break;
    }
    const flexibleWeight = flexibleIndices.reduce(
      (sum, index) => sum + (weights[index] ?? 0),
      0,
    );
    const remaining = Math.max(0, available - belowMinimum * minimum);
    widths = widths.map((_, index) =>
      flexibleIndices.includes(index)
        ? flexibleWeight > 0
          ? (remaining * (weights[index] ?? 0)) / flexibleWeight
          : remaining / flexibleIndices.length
        : minimum,
    );
  }

  const total = widths.reduce((sum, width) => sum + width, 0);
  if (total > 0 && Math.abs(total - available) > 0.001) {
    const scale = available / total;
    widths = widths.map((width) => width * scale);
  }
  return widths;
}

function renderFootnoteDefinition(doc: PDFKit.PDFDocument, node: MdNode, settings: RenderSettings): void {
  const label =
    typeof node.label === "string"
      ? node.label
      : typeof node.identifier === "string"
        ? node.identifier
        : "";
  const body = normalizeWhitespace(nodePlainText(node, settings.definitions));
  const text = body.length === 0 ? `[${label}]` : `[${label}] ${body}`;
  renderPlainParagraph(doc, text, settings, COLORS.mutedGray);
}

function renderHtmlBlock(doc: PDFKit.PDFDocument, node: MdNode, settings: RenderSettings): void {
  const text = normalizeWhitespace(stripHtmlTags(node.value ?? ""));
  renderPlainParagraph(doc, text, settings);
}

function renderImageBlock(doc: PDFKit.PDFDocument, node: MdNode, settings: RenderSettings): void {
  const placeholder = renderImagePlaceholder(resolveImage(node, settings.definitions));
  const width = availableWidth(doc, settings.left);
  doc.font("Helvetica-Oblique").fontSize(DEFAULT_FONT_SIZE).fillColor(COLORS.mutedGray);
  doc.x = settings.left;
  doc.text(placeholder, { width });
  doc.font("Helvetica").fontSize(DEFAULT_FONT_SIZE).fillColor(COLORS.black);
  doc.moveDown(0.5);
}

function renderPlainParagraph(
  doc: PDFKit.PDFDocument,
  text: string,
  settings: RenderSettings,
  color: string = COLORS.black,
): void {
  const normalized = normalizeWhitespace(text);
  if (normalized.length === 0) {
    doc.moveDown(0.5);
    return;
  }
  const width = availableWidth(doc, settings.left);
  doc.font("Helvetica").fontSize(DEFAULT_FONT_SIZE).fillColor(color);
  doc.x = settings.left;
  doc.text(normalized, { width });
  doc.font("Helvetica").fontSize(DEFAULT_FONT_SIZE).fillColor(COLORS.black);
  doc.moveDown(0.5);
}

function renderUnknownBlock(doc: PDFKit.PDFDocument, node: MdNode, settings: RenderSettings): void {
  const children = node.children ?? [];
  if (children.length > 0) {
    const blockTypes = new Set([
      "paragraph",
      "heading",
      "list",
      "blockquote",
      "code",
      "table",
      "thematicBreak",
      "footnoteDefinition",
      "definition",
      "html",
    ]);
    if (children.every((child) => !blockTypes.has(child.type))) {
      renderInlineNodeChildren(
        doc,
        children,
        { bold: false, italic: false, code: false },
        DEFAULT_FONT_SIZE,
        settings.left,
        doc.y,
        availableWidth(doc, settings.left),
        settings.definitions,
      );
      doc.font("Helvetica").fontSize(DEFAULT_FONT_SIZE).fillColor(COLORS.black);
      doc.moveDown(0.5);
      return;
    }
    renderBlocks(doc, children, settings);
    return;
  }

  if (typeof node.value === "string") {
    renderPlainParagraph(doc, node.value, settings);
  }
}

function resolveImage(node: MdNode, definitions: Map<string, string>): ImageInfo {
  const alt = typeof node.alt === "string" ? normalizeWhitespace(node.alt) : "";
  if (node.type === "image") {
    return {
      url: typeof node.url === "string" ? node.url : "",
      alt,
    };
  }
  const identifier = typeof node.identifier === "string" ? node.identifier.toLowerCase() : "";
  return {
    url: definitions.get(identifier) ?? "",
    alt,
  };
}

function renderImagePlaceholder(image: ImageInfo): string {
  return image.alt.length === 0 ? "[image]" : `[image: ${image.alt}]`;
}

function imagePlaceholderStyle(style: InlineStyle): InlineStyle {
  const placeholderStyle: InlineStyle = {
    bold: false,
    italic: true,
    code: false,
    color: COLORS.mutedGray,
    underline: false,
    link: undefined,
  };
  return style.strike === true ? { ...placeholderStyle, strike: true } : placeholderStyle;
}

function allowedLinkTarget(url: string): boolean {
  const target = url.trim().toLowerCase();
  return target.startsWith("http://") || target.startsWith("https://") || target.startsWith("mailto:");
}

function nodePlainText(node: MdNode, definitions: Map<string, string>): string {
  switch (node.type) {
    case "text":
    case "inlineCode":
      return normalizeInlineText(node.value ?? "");
    case "break":
      return " ";
    case "image":
    case "imageReference":
      return renderImagePlaceholder(resolveImage(node, definitions));
    case "html":
      return normalizeInlineText(stripHtmlTags(node.value ?? ""));
    case "footnoteReference": {
      const label =
        typeof node.label === "string"
          ? node.label
          : typeof node.identifier === "string"
            ? node.identifier
            : "";
      return `[${label}]`;
    }
    case "definition":
      return "";
    default: {
      const children = node.children ?? [];
      if (children.length > 0) {
        return children.map((child) => nodePlainText(child, definitions)).join("");
      }
      return typeof node.value === "string" ? normalizeInlineText(node.value) : "";
    }
  }
}

function stripHtmlTags(value: string): string {
  const withoutBreaks = value
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");
  return decodeHtmlEntities(withoutBreaks.replace(/<[^>]*>/g, ""));
}

function decodeHtmlEntities(value: string): string {
  const numeric = value.replace(
    /&#(?:x([0-9a-f]+)|(\d+));/gi,
    (match: string, hex: string | undefined, decimal: string | undefined) => {
      const raw = hex ?? decimal ?? "";
      if (raw.length === 0) {
        return match;
      }
      const codePoint = Number.parseInt(raw, hex === undefined ? 10 : 16);
      if (codePoint < 0 || codePoint > 0x10ffff) {
        return match;
      }
      return String.fromCodePoint(codePoint);
    },
  );
  return numeric.replace(/&([a-z][a-z0-9]*);/gi, (match: string, name: string) => {
    return NAMED_ENTITIES[name.toLowerCase()] ?? match;
  });
}

function normalizeInlineText(value: string): string {
  return value.replace(/\r\n?/g, "\n").replace(/\n/g, " ");
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function availableWidth(doc: PDFKit.PDFDocument, left: number): number {
  return Math.max(1, doc.page.width - doc.page.margins.right - left);
}

function ensureLineSpace(doc: PDFKit.PDFDocument, lineHeight: number): void {
  if (doc.y + lineHeight > doc.page.maxY()) {
    doc.addPage();
    doc.y = doc.page.margins.top;
  }
}
