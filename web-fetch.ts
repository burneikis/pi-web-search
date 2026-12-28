import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";

const TIMEOUT_MS = 30_000;
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
/** Pages up to this long are returned whole. Longer ones are saved to a file. */
const MAX_INLINE_CHARS = 10_000;
const PREVIEW_CHARS = 3_000;
const HEADINGS_CHARS = 4_000;
/** An HTML page with scripts and less text than this probably needs a browser. */
const NEAR_EMPTY_CHARS = 100;
/** If Readability keeps less of the page's text than this, use the whole body. */
const MIN_ARTICLE_SHARE = 0.25;

const HEADERS = {
  accept:
    "text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.9, text/plain;q=0.8, */*;q=0.5",
  "user-agent": "pi-web-fetch (+https://github.com/burneikis/pi-web-search)",
};

interface Page {
  text: string;
  /** Extension for the saved file. */
  extension: string;
  hasHeadings: boolean;
}

export interface FetchResult {
  text: string;
  details: { url: string; finalUrl: string; path?: string };
}

/** Checks the URL, and points GitHub file pages at the raw file. */
export function resolveUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error(`Invalid URL: ${input}. Include http:// or https://.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Only http and https URLs are supported: ${input}`);
  }
  if (/^(www\.)?github\.com$/.test(url.hostname)) {
    const file = url.pathname.match(/^\/([^/]+\/[^/]+)\/(?:blob|raw)\/(.+)$/);
    if (file) return `https://raw.githubusercontent.com/${file[1]}/${file[2]}`;
  }
  url.hash = "";
  return url.href;
}

async function readBody(response: Response): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > MAX_DOWNLOAD_BYTES) {
      throw new Error(
        `Response is larger than ${MAX_DOWNLOAD_BYTES / 1024 / 1024} MB. Download it with curl if you need it.`,
      );
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function decode(body: Buffer, contentType: string): string {
  const charset =
    contentType.match(/charset=["']?([\w-]+)/i)?.[1] ??
    (/html/i.test(contentType)
      ? body.toString("latin1", 0, 2048).match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1]
      : undefined);
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return new TextDecoder().decode(body);
  }
}

function httpError(response: Response, body: string, isHtml: boolean): Error {
  const status = `HTTP ${response.status} ${response.statusText}`.trim();
  if (
    response.headers.get("cf-mitigated") === "challenge" ||
    /<title>Just a moment\.\.\.<\/title>/i.test(body)
  ) {
    return new Error(
      `${status}: blocked by a Cloudflare browser check. Retrying won't help; use another source or a real browser.`,
    );
  }
  const excerpt = isHtml ? "" : body.trim().slice(0, 300);
  return new Error(excerpt ? `${status}: ${excerpt}` : status);
}

function pdfToText(pdf: Buffer, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "pdftotext",
      ["-enc", "UTF-8", "-", "-"],
      { signal, maxBuffer: 100 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout.replace(/\f/g, "\n"));
        if (error.code === ("ENOENT" as unknown)) {
          return reject(
            new Error(
              "Reading PDFs needs pdftotext, which isn't installed. It comes with poppler (poppler-utils on Debian and Ubuntu).",
            ),
          );
        }
        reject(new Error(`pdftotext failed: ${stderr.trim() || error.message}`));
      },
    );
    // If pdftotext exits early, the callback above reports why.
    child.stdin?.on("error", () => {});
    child.stdin?.end(pdf);
  });
}

function codeLanguage(pre: Element): string {
  const elements = [pre, pre.querySelector("code"), pre.parentElement, pre.parentElement?.parentElement];
  for (const element of elements) {
    const language = element
      ?.getAttribute("class")
      ?.match(/(?:^|\s)(?:language|lang|highlight-source|highlight)-([\w+#-]+)/)?.[1];
    if (language && !/^(default|none|text|plaintext)$/.test(language)) return language;
  }
  return "";
}

/** Tables used for layout, or holding blocks a markdown cell can't, are flattened. */
function isDataTable(node: Node): boolean {
  const table = (node as Element).closest("table");
  return !!table && !table.querySelector("table, pre, h1, h2, h3, h4, h5, h6");
}

function createTurndown(): TurndownService {
  const turndown = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    // An empty spacer row would otherwise split a table in two.
    blankReplacement: (_content, node) => (node.nodeName !== "TR" && (node as any).isBlock ? "\n\n" : ""),
  });
  // The output is read and grepped, not rendered, so keep names like create_task as they are.
  turndown.escape = (text: string) => text;

  // Turndown only fences <pre><code>, but Sphinx and MediaWiki use plain <pre>.
  turndown.addRule("pre", {
    filter: "pre",
    replacement: (_content, node) => {
      const pre = node as Element;
      for (const button of Array.from(pre.querySelectorAll("button"))) button.remove();
      for (const br of Array.from(pre.querySelectorAll("br"))) br.replaceWith("\n");
      const code = (pre.textContent ?? "").replace(/^\n/, "").trimEnd();
      if (!code) return "";
      const longestRun = Math.max(2, ...(code.match(/`{3,}/g) ?? []).map((run) => run.length));
      const fence = "`".repeat(longestRun + 1);
      return `\n\n${fence}${codeLanguage(pre)}\n${code}\n${fence}\n\n`;
    },
  });

  // Turndown would put the markdown for tags inside <code> into the code, as in `_esp_/loader`.
  turndown.addRule("inlineCode", {
    filter: "code",
    replacement: (_content, node) => {
      const code = (node.textContent ?? "").replace(/\s+/g, " ").trim();
      if (!code) return "";
      return code.includes("`") ? `\`\` ${code} \`\`` : `\`${code}\``;
    },
  });

  turndown.addRule("cell", {
    filter: ["th", "td"],
    replacement: (content, node) =>
      isDataTable(node)
        ? `| ${content.trim().replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|")} `
        : `\n\n${content}\n\n`,
  });
  turndown.addRule("row", {
    filter: "tr",
    replacement: (content, node) => {
      if (!content.trim()) return "";
      if (!isDataTable(node)) return `\n\n${content}\n\n`;
      const row = node as Element;
      const rows = Array.from(row.closest("table")?.querySelectorAll("tr") ?? []);
      const isFirst = row === rows.find((other) => other.children.length > 0);
      const divider = isFirst ? `\n${"| --- ".repeat(row.children.length)}|` : "";
      return `\n${content}|${divider}`;
    },
  });
  turndown.addRule("tableSection", {
    filter: ["thead", "tbody", "tfoot"],
    replacement: (content) => content,
  });
  return turndown;
}

function textLength(html: string | null | undefined): number {
  if (!html) return 0;
  const { document } = parseHTML(`<html><body>${html}</body></html>`);
  return (document.body.textContent ?? "").replace(/\s+/g, "").length;
}

function parsePage(html: string, url: string): Document {
  // linkedom only builds a normal document when there is an <html> element.
  const { document } = parseHTML(/<html[\s>]/i.test(html) ? html : `<html><body>${html}</body></html>`);

  // linkedom has no base URL, so relative links are resolved here.
  let base = url;
  try {
    base = new URL(document.querySelector("base[href]")?.getAttribute("href") ?? "", url).href;
  } catch {}
  for (const [selector, attribute] of [["a[href]", "href"], ["img[src]", "src"]]) {
    for (const element of Array.from(document.querySelectorAll(selector))) {
      const value = element.getAttribute(attribute) ?? "";
      if (value.startsWith("#")) continue;
      try {
        element.setAttribute(attribute, new URL(value, base).href);
      } catch {}
    }
  }

  // Drop images that say nothing in text, then links left with nothing to read.
  for (const image of Array.from(document.querySelectorAll("img"))) {
    if (!image.getAttribute("alt")?.trim() || image.getAttribute("src")?.startsWith("data:")) image.remove();
  }
  for (const link of Array.from(document.querySelectorAll("a[href]"))) {
    // Titles mostly repeat the link text.
    link.removeAttribute("title");
    const samePage = link.getAttribute("href")?.startsWith("#");
    const text = link.textContent ?? "";
    if (link.querySelector("img")) continue;
    // Same-page links can't be followed here: remove heading permalink symbols, keep other text.
    if (!text.trim() || (samePage && !/[\p{L}\p{N}]/u.test(text))) link.remove();
    else if (samePage) link.replaceWith(...Array.from(link.childNodes));
  }
  return document as unknown as Document;
}

export function htmlToMarkdown(html: string, url: string): string {
  const article = new Readability(parsePage(html, url), { keepClasses: true }).parse();

  // Readability changes the document it is given, so parse again for the whole body.
  const page = parsePage(html, url);
  const hasScripts = !!page.querySelector("script");
  const plain = (text?: string | null) => (text ?? "").replace(/\s+/g, " ").trim();
  const title = plain(article?.title || page.querySelector("title")?.textContent);
  for (const element of Array.from(
    page.querySelectorAll("script, style, noscript, template, svg, iframe, nav, header, footer, aside, form, button"),
  )) {
    element.remove();
  }
  const body = page.body?.innerHTML ?? "";

  const useArticle = textLength(article?.content) >= textLength(body) * MIN_ARTICLE_SHARE;
  const markdown = createTurndown()
    .turndown((useArticle && article?.content) || body)
    .replace(/^[ \t]+$/gm, "")
    .trim();

  if (!markdown || (hasScripts && markdown.length < NEAR_EMPTY_CHARS)) {
    const found = [title, markdown].filter(Boolean).join(": ");
    throw new Error(
      `The page has almost no text${hasScripts ? ", so it probably needs JavaScript. Use a real browser or another source" : ""}. Found: ${found || "nothing"}`,
    );
  }

  // Readability can drop an intro that sits outside the main text, as on MDN. The page's description covers it.
  const summary = useArticle ? plain(article?.excerpt) : "";
  const hasSummary = plain(article?.textContent).includes(summary.slice(0, 60));
  return [
    ...(title && !markdown.startsWith(`# ${title}`) ? [`# ${title}`] : []),
    ...(hasSummary ? [] : [summary]),
    markdown,
  ].join("\n\n");
}

async function toPage(body: Buffer, contentType: string, url: string, signal: AbortSignal): Promise<Page> {
  if (body.toString("latin1", 0, 5) === "%PDF-") {
    const text = (await pdfToText(body, signal)).trim();
    if (!text) throw new Error("The PDF has no text to extract. It is probably scanned images.");
    return { text, extension: "txt", hasHeadings: false };
  }
  if (!/charset=["']?utf-16/i.test(contentType) && body.subarray(0, 8192).includes(0)) {
    throw new Error(
      `Not a text page (${contentType || "unknown type"}, ${body.length} bytes). Download it with curl if you need it.`,
    );
  }

  const text = decode(body, contentType);
  if (!text.trim()) throw new Error("The response is empty.");
  if (/html/i.test(contentType) || (!contentType && /^\s*<(!doctype html|html)/i.test(text))) {
    return { text: htmlToMarkdown(text, url), extension: "md", hasHeadings: true };
  }

  const urlExtension = new URL(url).pathname.match(/\.(\w{1,10})$/)?.[1].toLowerCase();
  const isJson = /json/i.test(contentType);
  const isMarkdown = /markdown/i.test(contentType);
  return {
    text,
    extension: isJson ? "json" : isMarkdown ? "md" : (urlExtension ?? "txt"),
    // "#" starts a comment in most other text files. Some sites serve markdown as text/plain.
    hasHeadings: isMarkdown || (!isJson && /^(md|mdx|markdown|txt)$/.test(urlExtension ?? "md")),
  };
}

/** Lists headings with line numbers, dropping the deepest levels if there are too many. */
export function outline(markdown: string): string {
  const headings: { level: number; line: string }[] = [];
  let fence = "";
  markdown.split("\n").forEach((line, index) => {
    const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = "";
    } else if (marker) {
      fence = marker;
    } else {
      const heading = line.match(/^(#{1,6})\s+\S/);
      if (heading) headings.push({ level: heading[1].length, line: `${index + 1}: ${line.slice(0, 200)}` });
    }
  });

  let shown = headings;
  const length = () => shown.reduce((total, heading) => total + heading.line.length + 1, 0);
  for (let level = 6; level > 1 && length() > HEADINGS_CHARS; level--) {
    const shallower = shown.filter((heading) => heading.level < level);
    // One title alone is no use as an outline.
    if (shallower.length < 2) break;
    shown = shallower;
  }
  while (length() > HEADINGS_CHARS) shown = shown.slice(0, -1);

  const hidden = headings.length - shown.length;
  return [...shown.map((heading) => heading.line), ...(hidden ? [`(${hidden} more headings not shown)`] : [])].join("\n");
}

async function savePage(page: Page, url: string): Promise<string> {
  const { hostname, pathname } = new URL(url);
  const suffix = `.${page.extension}`;
  const slug = `${hostname}${pathname}`.replace(/[^\w.-]+/g, "-").replace(/-+$/, "");
  const name = slug.endsWith(suffix) ? slug.slice(0, -suffix.length) : slug;
  const directory = await mkdtemp(join(tmpdir(), "pi-web-fetch-"));
  const path = join(directory, `${name.slice(0, 80)}${suffix}`);
  await writeFile(path, page.text);
  return path;
}

function preview(text: string): string {
  const start = text.slice(0, PREVIEW_CHARS);
  const lineEnd = start.lastIndexOf("\n");
  return lineEnd > PREVIEW_CHARS / 2 ? start.slice(0, lineEnd) : start;
}

async function fetchPage(url: string, signal: AbortSignal): Promise<{ page: Page; finalUrl: string }> {
  const response = await fetch(url, { headers: HEADERS, signal });
  const contentType = response.headers.get("content-type") ?? "";
  const body = await readBody(response);
  if (!response.ok) throw httpError(response, decode(body, contentType), /html/i.test(contentType));
  const finalUrl = response.url || url;
  return { page: await toPage(body, contentType, finalUrl, signal), finalUrl };
}

export async function webFetch(
  input: string,
  signal?: AbortSignal,
  timeoutMs = TIMEOUT_MS,
): Promise<FetchResult> {
  const url = resolveUrl(input);
  const timeout = AbortSignal.timeout(timeoutMs);

  let result: Awaited<ReturnType<typeof fetchPage>>;
  try {
    result = await fetchPage(url, signal ? AbortSignal.any([signal, timeout]) : timeout);
  } catch (error: any) {
    if (signal?.aborted) throw new Error("Fetch aborted.");
    if (timeout.aborted) throw new Error(`Timed out after ${timeoutMs / 1000} s: ${url}`);
    // Node reports network errors as "fetch failed", with the reason in the cause.
    const reason = error.cause?.message || error.cause?.code || error.message;
    throw new Error(`Could not fetch ${url}: ${reason}`);
  }

  const { page, finalUrl } = result;
  const details: FetchResult["details"] = { url: input, finalUrl };
  const moved = finalUrl === new URL(input).href.replace(/#.*$/, "") ? "" : `Fetched from ${finalUrl}\n\n`;
  if (page.text.length <= MAX_INLINE_CHARS) return { text: moved + page.text, details };

  details.path = await savePage(page, finalUrl);
  const start = preview(page.text);
  const headings = page.hasHeadings ? outline(page.text) : "";
  const text = [
    `${moved}Long page: showing the first ${start.length} of ${page.text.length} characters.`,
    `Full text: ${details.path} (${page.text.split("\n").length} lines). Grep it, or read the lines you need.`,
    ...(headings ? [`\nHeadings, with line numbers in that file:\n${headings}`] : []),
    `\nStart of page:\n\n${start}`,
  ].join("\n");
  return { text, details };
}
