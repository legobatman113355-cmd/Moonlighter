// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
const path = "../public/markdown.js";
const M: any = await import(/* @vite-ignore */ path);
const { markdownToNode, parseMarkdown, renderMarkdown } = M;
const dom: any = globalThis;

function h(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): any {
  const el = dom.document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    el.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    el.append(typeof child === "object" ? child : dom.document.createTextNode(String(child)));
  }
  return el;
}

const render = (text: string) => markdownToNode(text, h) as any;
const first = (text: string): any => parseMarkdown(text)[0];

describe("parseMarkdown blocks", () => {
  it("reads headings and caps the level at 4", () => {
    expect(first("# One")).toEqual({ type: "heading", level: 1, inline: [{ type: "text", text: "One" }] });
    expect(first("###### Six").level).toBe(4);
    expect(first("#nospace").type).toBe("paragraph");
  });

  it("reads paragraphs with soft and hard breaks", () => {
    expect(first("a\nb").inline).toEqual([{ type: "text", text: "a b" }]);
    expect(first("a  \nb").inline).toEqual([{ type: "text", text: "a" }, { type: "br" }, { type: "text", text: "b" }]);
    expect(first("a\\\nb").inline).toEqual([{ type: "text", text: "a" }, { type: "br" }, { type: "text", text: "b" }]);
    expect(parseMarkdown("a\n\nb")).toHaveLength(2);
  });

  it("reads fenced code and runs an unclosed fence to the end", () => {
    expect(first("```ts\nconst a = 1;\n```")).toEqual({ type: "code", lang: "ts", text: "const a = 1;" });
    expect(first("```\nopen\nstill **code**")).toEqual({ type: "code", lang: "", text: "open\nstill **code**" });
  });

  it("reads bullet, ordered and nested lists", () => {
    expect(first("- a\n- b")).toEqual({
      type: "list",
      ordered: false,
      items: [[{ type: "text", text: "a" }], [{ type: "text", text: "b" }]],
    });
    expect(first("1. a\n2. b").ordered).toBe(true);
    const nested = first("- a\n  - b\n  - c\n- d");
    expect(nested.items).toHaveLength(2);
    expect(nested.items[0].inline).toEqual([{ type: "text", text: "a" }]);
    expect(nested.items[0].children.type).toBe("list");
    expect(nested.items[0].children.items).toHaveLength(2);
  });

  it("reads quotes, nested quotes and rules", () => {
    const quote = first("> hello\n> **there**");
    expect(quote.type).toBe("quote");
    expect(quote.blocks[0].type).toBe("paragraph");
    expect(first("> > deep").blocks[0].type).toBe("quote");
    for (const rule of ["---", "***", "___"]) expect(first(rule)).toEqual({ type: "rule" });
  });

  it("reads a table with alignment, with or without outer bars", () => {
    const table = first("| a | b | c |\n|:--|--:|:-:|\n| 1 | 2 | 3 |\n| 4 | 5 |");
    expect(table.type).toBe("table");
    expect(table.align).toEqual(["left", "right", "center"]);
    expect(table.head).toHaveLength(3);
    expect(table.rows).toHaveLength(2);
    expect(table.rows[1]).toHaveLength(3);
    const bare = first("a | b\n--- | ---\n1 | 2");
    expect(bare.align).toEqual([null, null]);
    expect(bare.rows[0][1]).toEqual([{ type: "text", text: "2" }]);
  });

  it("returns nothing for an empty string", () => {
    expect(parseMarkdown("")).toEqual([]);
  });
});

describe("parseMarkdown inline", () => {
  it("reads strong, emphasis and code", () => {
    expect(first("**a** __b__ *c* _d_ `e`").inline).toEqual([
      { type: "strong", children: [{ type: "text", text: "a" }] },
      { type: "text", text: " " },
      { type: "strong", children: [{ type: "text", text: "b" }] },
      { type: "text", text: " " },
      { type: "em", children: [{ type: "text", text: "c" }] },
      { type: "text", text: " " },
      { type: "em", children: [{ type: "text", text: "d" }] },
      { type: "text", text: " " },
      { type: "code", text: "e" },
    ]);
  });

  it("keeps snake_case_name as text", () => {
    expect(first("snake_case_name").inline).toEqual([{ type: "text", text: "snake_case_name" }]);
  });

  it("nests emphasis inside strong", () => {
    expect(first("**a *b* c**").inline).toEqual([
      { type: "strong", children: [{ type: "text", text: "a " }, { type: "em", children: [{ type: "text", text: "b" }] }, { type: "text", text: " c" }] },
    ]);
  });

  it("keeps unbalanced markers as text", () => {
    expect(first("2 * 3 and **open").inline).toEqual([{ type: "text", text: "2 * 3 and **open" }]);
  });

  it("reads https links and does not auto-link bare URLs", () => {
    const link = first("[docs](https://docs.example/a_b)").inline[0];
    expect(link).toEqual({ type: "link", href: "https://docs.example/a_b", children: [{ type: "text", text: "docs" }] });
    expect(first("see https://docs.example now").inline.some((n: any) => n.type === "link")).toBe(false);
  });

  it("cuts input over 20000 characters", () => {
    const blocks = parseMarkdown("a".repeat(30000));
    expect(blocks).toHaveLength(2);
    expect(blocks[0].inline[0].text).toHaveLength(20000);
    expect((blocks[1] as any).inline[0].text).toBe("… (cut)");
  });
});

describe("renderMarkdown", () => {
  it("returns an empty div.md for an empty string", () => {
    const node = render("");
    expect(node.tagName).toBe("DIV");
    expect(node.className).toBe("md");
    expect(node.childNodes).toHaveLength(0);
  });

  it("builds the elements for each block", () => {
    const node = render("## Title\n\n**bold** and `code`\n\n- a\n  - b\n\n> quote\n\n```js\nlet x;\n```\n\n---");
    expect(node.querySelector("h2")?.textContent).toBe("Title");
    expect(node.querySelector("strong")?.textContent).toBe("bold");
    expect(node.querySelector("p code")?.textContent).toBe("code");
    expect(node.querySelector("ul ul li")?.textContent).toBe("b");
    expect(node.querySelector("blockquote")?.textContent).toBe("quote");
    expect(node.querySelector("pre.md-code > code.lang-js")?.textContent).toBe("let x;");
    expect(node.querySelector("hr")).not.toBeNull();
  });

  it("puts a table in a scrolling wrapper and aligns by class", () => {
    const node = render("| a | b |\n|:-:|--:|\n| 1 | 2 |");
    expect(node.querySelector("div.md-table > table > thead > tr > th.md-center")?.textContent).toBe("a");
    expect(node.querySelector("tbody td.md-right")?.textContent).toBe("2");
    expect(node.querySelector("[style]")).toBeNull();
  });

  it("gives a code block a language class only for a plain language name", () => {
    const plain = render("```c++\nx\n```").querySelector("pre code") as any;
    expect(plain.getAttribute("class")).toBe("lang-c++");
    const odd = render("```bad lang!\nx\n```").querySelector("pre code") as any;
    // Only the first word of the fence line is the language, as in CommonMark.
    expect(odd.getAttribute("class")).toBe("lang-bad");
    const evil = render("```a\"onload=x\nx\n```").querySelector("pre code") as any;
    expect(evil.getAttribute("class")).toBeNull();
  });

  it("accepts blocks straight from parseMarkdown", () => {
    const node = renderMarkdown(parseMarkdown("hi"), h) as any;
    expect(node.querySelector("p")?.textContent).toBe("hi");
    expect((renderMarkdown(null as any, h) as any).className).toBe("md");
  });
});

describe("safety", () => {
  it("shows HTML as text", () => {
    for (const html of ["<script>alert(1)</script>", "<img src=x onerror=alert(1)>"]) {
      const node = render(html);
      expect(node.querySelector("script")).toBeNull();
      expect(node.querySelector("img")).toBeNull();
      expect(node.textContent).toContain(html);
    }
  });

  it("makes no link out of other schemes or relative paths", () => {
    for (const bad of ["[x](javascript:alert(1))", "[x](data:text/html;base64,AAAA)", "[x](//evil.example)", "[x](/relative)", "[x](vbscript:x)", "[x](java\tscript:x)", "[x](https://a b)"]) {
      const node = render(bad);
      expect(node.querySelector("a"), bad).toBeNull();
      expect(node.textContent, bad).toContain("x");
    }
    expect(render("[x](javascript:alert(1))").textContent).toBe("x");
  });

  it("makes an https link that opens safely", () => {
    const a = render("[ok](https://example.org/path?q=1)").querySelector("a") as any;
    expect(a.getAttribute("href")).toBe("https://example.org/path?q=1");
    expect(a.getAttribute("target")).toBe("_blank");
    const rel = a.getAttribute("rel") ?? "";
    for (const word of ["noopener", "noreferrer", "nofollow"]) expect(rel.split(" ")).toContain(word);
    expect(render("[ok](http://example.org)").querySelector("a")).not.toBeNull();
  });

  it("does not nest a link in a link", () => {
    expect(render("[a [b](https://x.example)](https://y.example)").querySelectorAll("a").length).toBeLessThanOrEqual(1);
  });

  it("survives hostile input quickly and with bounded output", () => {
    const inputs = [
      "*".repeat(10000),
      "[".repeat(5000),
      "`".repeat(5000),
      "_".repeat(10000),
      "[a](".repeat(4000),
      "*a ".repeat(6000),
      "> ".repeat(5000),
      "- ".repeat(5000),
      "|".repeat(5000),
      "x".repeat(200000),
      "\u0000\u0007\u001b[31m\ufffe",
      "**_*`[".repeat(3000),
    ];
    const started = Date.now();
    for (const input of inputs) {
      const node = render(input);
      expect(node.querySelectorAll("*").length).toBeLessThan(25000);
    }
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("never throws on odd values", () => {
    for (const value of [undefined, null, 42, {}, []]) {
      expect(() => parseMarkdown(value as any)).not.toThrow();
    }
    expect(Array.isArray(parseMarkdown(undefined as any))).toBe(true);
  });

  it("limits quote nesting and inline nesting", () => {
    const quotes = render(">".repeat(50) + " deep");
    expect(quotes.querySelectorAll("blockquote").length).toBeLessThanOrEqual(3);
    const inline = render("*a **b *c **d *e **f** e* d** c* b** a*");
    expect(inline.textContent).toContain("a");
  });
});
