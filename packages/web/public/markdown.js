// A small, safe Markdown reader for the Ask answers. It never produces markup: parseMarkdown returns plain
// objects and renderMarkdown builds DOM nodes with the h helper, using text nodes for everything the model wrote.
// Every scan is a single pass over the text with no backtracking patterns, so the cost stays linear.

export const MAX_MARKDOWN = 20000;
const MAX_QUOTE_DEPTH = 3;
const MAX_INLINE_DEPTH = 4;
const MAX_URL_SCAN = 2000;
const CUT_TEXT = "… (cut)";
const LANG_PATTERN = /^[a-z0-9+#-]{1,20}$/;
const ALIGN_CLASSES = { left: "md-left", right: "md-right", center: "md-center" };

// ---- small character helpers --------------------------------------------------------------------

function isSpace(ch) {
  return ch === " " || ch === "\t" || ch === "\n";
}

function isDigit(ch) {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

function isWordChar(ch) {
  return ch !== undefined && /^[\p{L}\p{N}]$/u.test(ch);
}

function leadingSpaces(line) {
  let n = 0;
  while (n < line.length && line[n] === " ") n++;
  return n;
}

function runLength(text, at, ch) {
  let end = at;
  while (end < text.length && text[end] === ch) end++;
  return end - at;
}

// ---- inline -------------------------------------------------------------------------------------

function isSafeUrl(url) {
  const lower = url.toLowerCase();
  let at = 0;
  if (lower.startsWith("https:")) at = 6;
  else if (lower.startsWith("http:")) at = 5;
  if (at === 0 || url[at] !== "/" || url[at + 1] !== "/" || url.length <= at + 2) return false;
  for (let i = 0; i < url.length; i++) {
    const code = url.charCodeAt(i);
    if (code <= 32 || (code >= 127 && code <= 159)) return false;
  }
  return true;
}

/** Finds the next run of exactly len copies of ch at or after from; -1 when there is none. */
function findCloser(text, from, ch, len, mode) {
  let j = from;
  while (j < text.length) {
    if (text[j] !== ch) {
      j++;
      continue;
    }
    const run = runLength(text, j, ch);
    if (run === len) {
      const flush = mode === "code" || (j > from && !isSpace(text[j - 1]));
      const boundary = mode !== "under" || !isWordChar(text[j + run]);
      if (flush && boundary) return j;
    }
    j += run;
  }
  return -1;
}

function findUrlEnd(text, from) {
  let depth = 1;
  const limit = Math.min(text.length, from + MAX_URL_SCAN);
  for (let k = from; k < limit; k++) {
    const ch = text[k];
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return k;
    }
  }
  return -1;
}

function parseInlineWith(text, depth, inLink) {
  const nodes = [];
  const failed = new Set();
  let buffer = "";
  let closeBracket = -2;
  let i = 0;

  const flush = () => {
    if (buffer !== "") nodes.push({ type: "text", text: buffer });
    buffer = "";
  };

  const tryCode = () => {
    const run = runLength(text, i, "`");
    const key = `\`${run}`;
    const close = failed.has(key) ? -1 : findCloser(text, i + run, "`", run, "code");
    if (close === -1) {
      failed.add(key);
      buffer += text.slice(i, i + run);
      i += run;
      return;
    }
    flush();
    nodes.push({ type: "code", text: text.slice(i + run, close) });
    i = close + run;
  };

  const tryEmphasis = () => {
    const ch = text[i];
    const run = runLength(text, i, ch);
    const next = text[i + run];
    const prev = i > 0 ? text[i - 1] : undefined;
    const canOpen = (run === 1 || run === 2) && depth < MAX_INLINE_DEPTH && next !== undefined && !isSpace(next) && (ch === "*" || !isWordChar(prev));
    const key = `${ch}${run}`;
    const close = canOpen && !failed.has(key) ? findCloser(text, i + run, ch, run, ch === "_" ? "under" : "star") : -1;
    if (close === -1) {
      if (canOpen) failed.add(key);
      buffer += text.slice(i, i + run);
      i += run;
      return;
    }
    flush();
    const children = parseInlineWith(text.slice(i + run, close), depth + 1, inLink);
    nodes.push({ type: run === 2 ? "strong" : "em", children });
    i = close + run;
  };

  const tryLink = () => {
    if (closeBracket < i) {
      const found = text.indexOf("]", i + 1);
      closeBracket = found === -1 ? text.length : found;
    }
    const label = closeBracket;
    if (label >= text.length || depth >= MAX_INLINE_DEPTH || text[label + 1] !== "(") {
      buffer += "[";
      i++;
      return;
    }
    const end = findUrlEnd(text, label + 2);
    if (end === -1) {
      buffer += "[";
      i++;
      return;
    }
    const url = text.slice(label + 2, end);
    const children = parseInlineWith(text.slice(i + 1, label), depth + 1, true);
    i = end + 1;
    if (!inLink && isSafeUrl(url)) {
      flush();
      nodes.push({ type: "link", href: url, children });
    } else {
      flush();
      nodes.push(...children);
    }
  };

  const newline = () => {
    if (buffer.endsWith("  ")) {
      buffer = buffer.trimEnd();
      flush();
      nodes.push({ type: "br" });
    } else if (buffer.endsWith("\\")) {
      buffer = buffer.slice(0, -1);
      flush();
      nodes.push({ type: "br" });
    } else {
      buffer = `${buffer.trimEnd()} `;
    }
    i++;
    while (text[i] === " ") i++;
  };

  while (i < text.length) {
    const ch = text[i];
    if (ch === "\n") newline();
    else if (ch === "`") tryCode();
    else if (ch === "*" || ch === "_") tryEmphasis();
    else if (ch === "[") tryLink();
    else {
      buffer += ch;
      i++;
    }
  }
  flush();
  return nodes;
}

function parseInline(text) {
  return parseInlineWith(String(text), 0, false);
}

// ---- blocks -------------------------------------------------------------------------------------

function isFence(line) {
  return line.trimStart().startsWith("```");
}

function headingOf(line) {
  const start = leadingSpaces(line);
  if (start > 3) return null;
  const hashes = runLength(line, start, "#");
  if (hashes < 1 || hashes > 6) return null;
  const after = line[start + hashes];
  if (after !== undefined && after !== " " && after !== "\t") return null;
  return { level: Math.min(hashes, 4), text: line.slice(start + hashes).trim() };
}

function isRule(line) {
  const s = line.trim();
  const ch = s[0];
  if (s.length < 3 || (ch !== "-" && ch !== "*" && ch !== "_")) return false;
  let marks = 0;
  for (const c of s) {
    if (c === ch) marks++;
    else if (c !== " ") return false;
  }
  return marks >= 3;
}

function isQuote(line) {
  const start = leadingSpaces(line);
  return start <= 3 && line[start] === ">";
}

function listMarker(line) {
  const indent = leadingSpaces(line);
  const rest = line.slice(indent);
  const first = rest[0];
  if ((first === "-" || first === "*" || first === "+") && rest[1] === " ") {
    return { indent, ordered: false, content: rest.slice(2).trim() };
  }
  let d = 0;
  while (d < rest.length && d < 9 && isDigit(rest[d])) d++;
  if (d > 0 && (rest[d] === "." || rest[d] === ")") && rest[d + 1] === " ") {
    return { indent, ordered: true, content: rest.slice(d + 2).trim() };
  }
  return null;
}

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((cell) => cell.trim());
}

function alignOf(cell) {
  const left = cell.startsWith(":");
  const right = cell.endsWith(":") && cell.length > 1;
  const core = cell.slice(left ? 1 : 0, right ? -1 : undefined);
  if (core.length === 0) return undefined;
  for (const c of core) if (c !== "-") return undefined;
  if (left && right) return "center";
  if (right) return "right";
  return left ? "left" : null;
}

function separatorAligns(line) {
  if (line === undefined || !line.includes("|") || !line.includes("-")) return null;
  const aligns = [];
  for (const cell of splitRow(line)) {
    const align = alignOf(cell);
    if (align === undefined) return null;
    aligns.push(align);
  }
  return aligns;
}

function startsTable(lines, i) {
  return lines[i].includes("|") && separatorAligns(lines[i + 1]) !== null;
}

function startsBlock(lines, i) {
  const line = lines[i];
  return isFence(line) || headingOf(line) !== null || isQuote(line) || isRule(line) || listMarker(line) !== null || startsTable(lines, i);
}

function readFence(lines, start) {
  const info = lines[start].trimStart().slice(3).trim();
  const lang = info.split(" ")[0] ?? "";
  const body = [];
  let i = start + 1;
  while (i < lines.length && !isFence(lines[i])) {
    body.push(lines[i]);
    i++;
  }
  return { block: { type: "code", lang, text: body.join("\n") }, next: Math.min(i + 1, lines.length) };
}

function readQuote(lines, start, depth) {
  const inner = [];
  let i = start;
  while (i < lines.length && isQuote(lines[i])) {
    const line = lines[i];
    const after = line.slice(leadingSpaces(line) + 1);
    inner.push(after.startsWith(" ") ? after.slice(1) : after);
    i++;
  }
  const blocks = depth + 1 >= MAX_QUOTE_DEPTH ? [{ type: "paragraph", inline: parseInline(inner.join("\n").trim()) }] : parseBlocks(inner, depth + 1);
  return { block: { type: "quote", blocks }, next: i };
}

function readTable(lines, start) {
  const head = splitRow(lines[start]);
  const align = separatorAligns(lines[start + 1]);
  const rows = [];
  let i = start + 2;
  while (i < lines.length && lines[i].trim() !== "" && lines[i].includes("|")) {
    const cells = splitRow(lines[i]);
    rows.push(head.map((_, c) => parseInline(cells[c] ?? "")));
    i++;
  }
  const normalised = head.map((_, c) => align[c] ?? null);
  return { block: { type: "table", head: head.map((cell) => parseInline(cell)), rows, align: normalised }, next: i };
}

function readList(lines, start) {
  const first = listMarker(lines[start]);
  const base = first.indent;
  const items = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    const marker = listMarker(line);
    if (marker === null) {
      if (line.trim() === "" || leadingSpaces(line) === 0 || items.length === 0) break;
      const last = items[items.length - 1];
      const target = last.children === null ? last : last.children.items[last.children.items.length - 1];
      target.text = `${target.text}\n${line.trim()}`;
    } else if (marker.indent >= base + 2 && items.length > 0) {
      const last = items[items.length - 1];
      if (last.children === null) last.children = { ordered: marker.ordered, items: [] };
      last.children.items.push({ text: marker.content });
    } else if (marker.ordered === first.ordered) {
      items.push({ text: marker.content, children: null });
    } else {
      break;
    }
    i++;
  }
  const built = items.map((item) => {
    const inline = parseInline(item.text);
    if (item.children === null) return inline;
    const children = { type: "list", ordered: item.children.ordered, items: item.children.items.map((child) => parseInline(child.text)) };
    return { inline, children };
  });
  return { block: { type: "list", ordered: first.ordered, items: built }, next: i };
}

function readParagraph(lines, start) {
  const body = [lines[start]];
  let i = start + 1;
  while (i < lines.length && lines[i].trim() !== "" && !startsBlock(lines, i)) {
    body.push(lines[i]);
    i++;
  }
  return { block: { type: "paragraph", inline: parseInline(body.join("\n").trim()) }, next: i };
}

function parseBlocks(lines, depth) {
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let read;
    if (line.trim() === "") {
      i++;
      continue;
    }
    const heading = headingOf(line);
    if (isFence(line)) read = readFence(lines, i);
    else if (heading !== null) read = { block: { type: "heading", level: heading.level, inline: parseInline(heading.text) }, next: i + 1 };
    else if (isRule(line)) read = { block: { type: "rule" }, next: i + 1 };
    else if (isQuote(line)) read = readQuote(lines, i, depth);
    else if (startsTable(lines, i)) read = readTable(lines, i);
    else if (listMarker(line) !== null) read = readList(lines, i);
    else read = readParagraph(lines, i);
    blocks.push(read.block);
    i = Math.max(read.next, i + 1);
  }
  return blocks;
}

/** Reads Markdown text into plain block objects. Never throws. */
export function parseMarkdown(text) {
  try {
    const source = typeof text === "string" ? text : String(text ?? "");
    const cut = source.length > MAX_MARKDOWN;
    const lines = (cut ? source.slice(0, MAX_MARKDOWN) : source).split(/\r\n|\r|\n/);
    const blocks = parseBlocks(lines, 0);
    if (cut) blocks.push({ type: "paragraph", inline: [{ type: "text", text: CUT_TEXT }] });
    return blocks;
  } catch {
    return [{ type: "paragraph", inline: [{ type: "text", text: "" }] }];
  }
}

// ---- rendering ----------------------------------------------------------------------------------

function renderInline(nodes, h) {
  return (Array.isArray(nodes) ? nodes : []).map((node) => {
    switch (node?.type) {
      case "text":
        return String(node.text);
      case "strong":
        return h("strong", null, ...renderInline(node.children, h));
      case "em":
        return h("em", null, ...renderInline(node.children, h));
      case "code":
        return h("code", { class: "md-inline-code" }, String(node.text));
      case "link":
        return h("a", { href: node.href, target: "_blank", rel: "noopener noreferrer nofollow" }, ...renderInline(node.children, h));
      case "br":
        return h("br", null);
      default:
        return "";
    }
  });
}

function renderList(block, h) {
  const items = (Array.isArray(block.items) ? block.items : []).map((item) => {
    if (Array.isArray(item)) return h("li", null, ...renderInline(item, h));
    return h("li", null, ...renderInline(item.inline, h), item.children ? renderList(item.children, h) : null);
  });
  return h(block.ordered ? "ol" : "ul", null, ...items);
}

function renderCells(tag, cells, align, h) {
  return cells.map((cell, c) => h(tag, { class: ALIGN_CLASSES[align?.[c]] ?? null }, ...renderInline(cell, h)));
}

function renderTable(block, h) {
  const head = h("thead", null, h("tr", null, ...renderCells("th", block.head ?? [], block.align, h)));
  const rows = (block.rows ?? []).map((row) => h("tr", null, ...renderCells("td", row, block.align, h)));
  return h("div", { class: "md-table" }, h("table", null, head, h("tbody", null, ...rows)));
}

function renderBlock(block, h) {
  switch (block?.type) {
    case "heading": {
      const level = Math.min(Math.max(Number(block.level) || 1, 1), 4);
      return h(`h${level}`, { class: "md-heading" }, ...renderInline(block.inline, h));
    }
    case "paragraph":
      return h("p", null, ...renderInline(block.inline, h));
    case "code": {
      const lang = typeof block.lang === "string" && LANG_PATTERN.test(block.lang) ? `lang-${block.lang}` : null;
      return h("pre", { class: "md-code" }, h("code", { class: lang }, String(block.text)));
    }
    case "list":
      return renderList(block, h);
    case "quote":
      return h("blockquote", null, ...(block.blocks ?? []).map((inner) => renderBlock(inner, h)));
    case "table":
      return renderTable(block, h);
    case "rule":
      return h("hr", null);
    default:
      return "";
  }
}

/** Builds the DOM for parsed blocks with the given h(tag, attrs, ...children) helper. */
export function renderMarkdown(blocks, h) {
  return h("div", { class: "md" }, ...(Array.isArray(blocks) ? blocks : []).map((block) => renderBlock(block, h)));
}

export function markdownToNode(text, h) {
  return renderMarkdown(parseMarkdown(text), h);
}
