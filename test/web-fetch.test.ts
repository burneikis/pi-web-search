import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import { test, type TestContext } from "node:test";
import { htmlToMarkdown, outline, resolveUrl, webFetch } from "../web-fetch.ts";

const PROSE = "This paragraph has enough words in it to count as the main text of the page. ".repeat(4);

async function serve(t: TestContext, listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const respond =
  (type: string, body: string | Buffer, status = 200, headers = {}): RequestListener =>
  (_request, response) => {
    response.writeHead(status, { "content-type": type, ...headers }).end(body);
  };

/** A one-page PDF. pdftotext rebuilds the missing cross-reference table. */
function pdf(content: string): Buffer {
  return Buffer.from(`%PDF-1.4
1 0 obj <</Type/Catalog/Pages 2 0 R>> endobj
2 0 obj <</Type/Pages/Kids[3 0 R]/Count 1>> endobj
3 0 obj <</Type/Page/Parent 2 0 R/MediaBox[0 0 300 100]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>> endobj
4 0 obj <</Length ${content.length}>> stream
${content}
endstream endobj
5 0 obj <</Type/Font/Subtype/Type1/BaseFont/Helvetica>> endobj
trailer <</Root 1 0 R>>
%%EOF`);
}

test("GitHub file links point at the raw file", () => {
  const raw = "https://raw.githubusercontent.com/o/r/main/src/a.ts";
  assert.equal(resolveUrl("https://github.com/o/r/blob/main/src/a.ts#L10-L20"), raw);
  assert.equal(resolveUrl("https://github.com/o/r/raw/main/src/a.ts?plain=1"), raw);
  assert.equal(resolveUrl("https://github.com/o/r/issues/1"), "https://github.com/o/r/issues/1");
  assert.equal(resolveUrl("https://example.com/o/r/blob/main/a"), "https://example.com/o/r/blob/main/a");
});

test("bad URLs are rejected", () => {
  assert.throws(() => resolveUrl("example.com"), /Include http/);
  assert.throws(() => resolveUrl("file:///etc/passwd"), /Only http and https/);
});

test("plain <pre> is fenced and code is left alone", () => {
  const markdown = htmlToMarkdown(
    `<html><body><article><p>${PROSE}</p>
     <div class="highlight-python3 notranslate"><div class="highlight"><pre>
<span></span><span>&gt;&gt;&gt; </span>a_b = [1] * 2  # *not* bold
&lt;ok&gt;
</pre></div></div>
     <pre><code class="language-js">const x = \`y\`;</code></pre>
     <pre>one<br>\`\`\`<br>two</pre>
     <p>Edit <code><i>esp</i>/loader_a.conf</code> and call create_task.</p>
     </article></body></html>`,
    "https://example.com/",
  );
  assert.ok(markdown.includes("```python3\n>>> a_b = [1] * 2  # *not* bold\n<ok>\n```"), markdown);
  assert.ok(markdown.includes("```js\nconst x = `y`;\n```"), markdown);
  assert.ok(markdown.includes("````\none\n```\ntwo\n````"), markdown);
  assert.ok(markdown.includes("Edit `esp/loader_a.conf` and call create_task."), markdown);
});

test("links are resolved, and heading permalinks removed", () => {
  const html = (head: string) =>
    `<html><head>${head}</head><body><article><h2>Setup<a href="#setup">\u00b6</a></h2><p>${PROSE}
     <a href="../b?x=1" title="B page">b</a> <a href="#setup">above</a> <img src="i.png" alt="Diagram"></p></article></body></html>`;
  const markdown = htmlToMarkdown(html(""), "https://example.com/docs/a/");
  assert.match(markdown, /^## Setup$/m);
  assert.ok(markdown.includes("[b](https://example.com/docs/b?x=1) above"), markdown);
  assert.ok(markdown.includes("![Diagram](https://example.com/docs/a/i.png)"), markdown);
  assert.ok(htmlToMarkdown(html(`<base href="/v2/x/">`), "https://example.com/docs/a/").includes("(https://example.com/v2/b?x=1)"));
});

test("tables become markdown tables", () => {
  const markdown = htmlToMarkdown(
    `<html><body><article><p>${PROSE}</p><table><thead><tr><th>Name</th><th>Use</th></tr></thead>
     <tbody><tr></tr><tr><td><code>a|b</code></td><td><p>One</p><p>Two</p></td></tr></tbody></table></article></body></html>`,
    "https://example.com/",
  );
  assert.ok(markdown.includes("| Name | Use |\n| --- | --- |\n| `a\\|b` | One Two |"), markdown);
});

test("an intro Readability drops is replaced by the page description", () => {
  const markdown = htmlToMarkdown(
    `<html><head><title>Widget</title><meta name="description" content="Widget does a thing."></head>
     <body><article><p>${PROSE}</p></article></body></html>`,
    "https://example.com/",
  );
  assert.ok(markdown.startsWith("# Widget\n\nWidget does a thing.\n\nThis paragraph"), markdown);
});

test("the outline has line numbers, skips code, and drops deep levels when long", () => {
  assert.equal(outline("# A\n\n```sh\n# comment\n```\n## B"), "1: # A\n6: ## B");
  const long = outline(`# A\n## B\n${"### A fairly long heading\n".repeat(500)}`);
  assert.equal(long, "1: # A\n2: ## B\n(500 more headings not shown)");
  assert.ok(outline("## Same level heading\n".repeat(1000)).length < 4100);
});

test("asks for markdown, and returns text unchanged", async (t) => {
  let accept: string | undefined;
  const body = "# Hi_there\n\n  <b>as is</b>\n";
  const url = await serve(t, (request, response) => {
    accept = request.headers.accept;
    response.writeHead(200, { "content-type": "text/markdown" }).end(body);
  });
  assert.equal((await webFetch(url)).text, body);
  assert.match(accept ?? "", /^text\/markdown,/);
});

test("the charset is respected", async (t) => {
  const latin1 = (text: string) => Buffer.from(text, "latin1");
  const text = await serve(t, respond("text/plain; charset=iso-8859-1", latin1("caf\u00e9")));
  assert.equal((await webFetch(text)).text, "caf\u00e9");
  const html = await serve(t, respond("text/html", latin1(`<html><head><meta charset="iso-8859-1"></head><body><p>caf\u00e9 ${PROSE}</p></body></html>`)));
  assert.match((await webFetch(html)).text, /caf\u00e9/);
});

test("long pages are saved, with a short result", async (t) => {
  const body = `# Top\n\n${`## Part\n\n${PROSE}\n\n`.repeat(400)}`;
  const url = await serve(t, respond("text/markdown", body));
  const { text, details } = await webFetch(`${url}/guide`);
  assert.ok(details.path?.endsWith("-guide.md"), details.path);
  t.after(() => rm(dirname(details.path!), { recursive: true }));
  assert.equal(await readFile(details.path!, "utf8"), body);
  assert.ok(text.length < 9000, `${text.length}`);
  assert.ok(text.includes(details.path!));
  assert.ok(text.includes("\n3: ## Part\n"));
});

test("long JSON is size limited too", async (t) => {
  const body = JSON.stringify({ items: Array(20_000).fill("x") });
  const url = await serve(t, respond("application/json", body));
  const { text, details } = await webFetch(url);
  assert.ok(details.path?.endsWith(".json"), details.path);
  t.after(() => rm(dirname(details.path!), { recursive: true }));
  assert.equal(await readFile(details.path!, "utf8"), body);
  assert.ok(text.length < 4000);
});

test("PDFs are read whatever their content type", async (t) => {
  const url = await serve(t, respond("application/octet-stream", pdf("BT /F1 12 Tf 10 50 Td (Hello PDF) Tj ET")));
  assert.equal((await webFetch(url)).text, "Hello PDF");
});

test("PDF problems are explained", async (t) => {
  const url = await serve(t, respond("application/pdf", pdf("")));
  await assert.rejects(webFetch(url), /no text to extract/);
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    await assert.rejects(webFetch(url), /pdftotext, which isn't installed/);
  } finally {
    process.env.PATH = path;
  }
});

test("redirects are followed and reported", async (t) => {
  const url = await serve(t, (request, response) => {
    if (request.url === "/old") response.writeHead(302, { location: "/new" }).end();
    else response.writeHead(200, { "content-type": "text/plain" }).end("moved here");
  });
  assert.equal((await webFetch(`${url}/old`)).text, `Fetched from ${url}/new\n\nmoved here`);
});

test("HTTP errors and Cloudflare checks are reported", async (t) => {
  const missing = await serve(t, respond("application/json", `{"error":"no such page"}`, 404));
  await assert.rejects(webFetch(missing), /HTTP 404 Not Found: \{"error":"no such page"\}/);
  const blocked = await serve(t, respond("text/html", "<html></html>", 403, { "cf-mitigated": "challenge" }));
  await assert.rejects(webFetch(blocked), /HTTP 403 Forbidden: blocked by a Cloudflare/);
});

test("near-empty, empty and binary responses are errors", async (t) => {
  const app = `<html><head><title>My App</title></head><body><div id="root"></div><noscript>Enable JavaScript</noscript><script src="a.js"></script></body></html>`;
  await assert.rejects(webFetch(await serve(t, respond("text/html", app))), /needs JavaScript.*Found: My App/);
  await assert.rejects(webFetch(await serve(t, respond("text/plain", ""))), /empty/);
  await assert.rejects(webFetch(await serve(t, respond("image/png", Buffer.from([1, 0, 2])))), /Not a text page \(image\/png/);
});

test("a short page without scripts is fine", async (t) => {
  const url = await serve(t, respond("text/html", "<html><head><title>Status</title></head><body><p>All good.</p></body></html>"));
  assert.equal((await webFetch(url)).text, "# Status\n\nAll good.");
});

test("oversized downloads are stopped", async (t) => {
  const url = await serve(t, respond("text/plain", Buffer.alloc(21 * 1024 * 1024, "a")));
  await assert.rejects(webFetch(url), /larger than 20 MB/);
});

test("aborts and timeouts stop the fetch, including mid-body", async (t) => {
  const url = await serve(t, (_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" }).write("start");
  });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(webFetch(url, controller.signal), /^Error: Fetch aborted\.$/);
  await assert.rejects(webFetch(url, undefined, 100), /Timed out after 0.1 s/);
});

test("network errors give the reason", async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  await assert.rejects(webFetch(`http://127.0.0.1:${port}`), /Could not fetch .*ECONNREFUSED/);
});
