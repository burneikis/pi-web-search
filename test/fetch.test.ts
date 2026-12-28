// Runs the tool against fake API responses. Needs Node 22.18+ (runs .ts directly).
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { afterEach, test } from "node:test";
import { webSearch } from "../fetch.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const text = (value: string) => ({ type: "text", text: value });
const use = (id = "a") => ({
  type: "server_tool_use",
  id,
  name: "web_search",
  input: { query: "q" },
});
const found = (url: string, id = "a") => ({
  type: "web_search_tool_result",
  tool_use_id: id,
  content: [
    { type: "web_search_result", url, title: "Title", encrypted_content: "x" },
  ],
});
const failed = (error_code: string, id = "a") => ({
  type: "web_search_tool_result",
  tool_use_id: id,
  content: { type: "web_search_tool_result_error", error_code },
});

type Round = { content: object[]; stop?: string };

/** Answers each request with the next round (the last one repeats); returns the request bodies. */
function fakeApi(...rounds: Round[]) {
  const requests: any[] = [];
  globalThis.fetch = (async (_url: unknown, init: any) => {
    const round = rounds[Math.min(requests.length, rounds.length - 1)];
    requests.push(JSON.parse(init.body));
    return Response.json({
      id: "m",
      type: "message",
      role: "assistant",
      model: "x",
      content: round.content,
      stop_reason: round.stop ?? "end_turn",
      usage: {},
    });
  }) as typeof fetch;
  return requests;
}

/** Never answers from request number `from` on; earlier requests get `round`. */
function hangingApi(from: number, round?: Round) {
  const state = { calls: 0, aborted: false, hanging: Promise.resolve() };
  let onHang: () => void;
  state.hanging = new Promise((resolve) => (onHang = resolve));
  globalThis.fetch = ((_url: unknown, init: any) => {
    if (++state.calls < from) {
      return Promise.resolve(
        Response.json({ content: round!.content, stop_reason: round!.stop }),
      );
    }
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => {
        state.aborted = true;
        reject(new DOMException("aborted", "AbortError"));
      });
      onHang();
    });
  }) as typeof fetch;
  return state;
}

const search = (signal?: AbortSignal) => webSearch("q", "key", false, signal);

test("drops the preamble and lists results the answer doesn't mention", async () => {
  fakeApi({
    content: [
      text("I'll search."),
      use(),
      found("https://a.com/"),
      text("The "),
      text("answer."),
    ],
  });
  assert.equal(
    await search(),
    "The answer.\n\nMore results:\n- https://a.com/ - Title",
  );
});

test("keeps the text when no search ran", async () => {
  fakeApi({ content: [text("Answer.")] });
  assert.equal(await search(), "Answer.");
});

test("reports no results when the response is empty", async () => {
  fakeApi({ content: [] });
  assert.equal(await search(), "No results found.");
});

test("throws the error code when every search failed", async () => {
  fakeApi({
    content: [
      text("I'll search."),
      use(),
      failed("too_many_requests"),
      text("Sorry."),
    ],
  });
  await assert.rejects(search(), /^Error: too_many_requests$/);
});

test("keeps the answer and adds a note when only some searches failed", async () => {
  fakeApi({
    content: [
      use(),
      found("https://a.com/"),
      use("b"),
      failed("max_uses_exceeded", "b"),
      text("Answer from https://a.com"),
    ],
  });
  assert.equal(
    await search(),
    "Answer from https://a.com\n\nNote: some searches failed (max_uses_exceeded).",
  );
});

test("notes an answer cut off by max_tokens", async () => {
  fakeApi({
    content: [use(), found("https://a.com/"), text("https://a.com is")],
    stop: "max_tokens",
  });
  assert.equal(
    await search(),
    "https://a.com is\n\nNote: the answer was cut off at the output token limit.",
  );
});

test("returns results and the note, not the preamble, when cut off before an answer", async () => {
  const note = "Note: the answer was cut off at the output token limit.";
  const results = "More results:\n- https://a.com/ - Title";
  const content = [text("I'll search."), use(), found("https://a.com/")];
  fakeApi({ content, stop: "max_tokens" });
  assert.equal(await search(), `${results}\n\n${note}`);

  fakeApi({
    content: [...content, text("Let me check more."), use("b")],
    stop: "max_tokens",
  });
  assert.equal(await search(), `${results}\n\n${note}`);
});

test("continues paused turns, sending content back unchanged and keeping every URL", async () => {
  // Real paused turns end in a search still waiting for its result.
  const first = [text("I'll search."), use()];
  const second = [found("https://a.com/"), text("More."), use("b")];
  const requests = fakeApi(
    { content: first, stop: "pause_turn" },
    { content: second, stop: "pause_turn" },
    { content: [found("https://b.com/", "b"), text("Answer.")] },
  );
  assert.equal(
    await search(),
    "Answer.\n\nMore results:\n- https://a.com/ - Title\n- https://b.com/ - Title",
  );
  assert.equal(requests.length, 3);
  const prompt = requests[0].messages[0];
  assert.deepEqual(requests[1].messages, [
    prompt,
    { role: "assistant", content: first },
  ]);
  assert.deepEqual(requests[2].messages, [
    prompt,
    { role: "assistant", content: [...first, ...second] },
  ]);
});

test("stops continuing after the cap and says so", async () => {
  const requests = fakeApi({
    content: [found("https://a.com/"), text("Searching more."), use("b")],
    stop: "pause_turn",
  });
  assert.equal(
    await search(),
    "More results:\n- https://a.com/ - Title\n\nNote: the search was stopped before it finished.",
  );
  assert.equal(requests.length, 4);
});

test("cancelling aborts a continuation request", async () => {
  const api = hangingApi(2, {
    content: [text("I'll search."), use()],
    stop: "pause_turn",
  });
  const controller = new AbortController();
  const result = assert.rejects(search(controller.signal), /aborted/);
  await api.hanging;
  controller.abort();
  await result;
  assert.deepEqual([api.calls, api.aborted], [2, true]);
});

test("the tool passes its signal to the request", async () => {
  // pi provides typebox and resolves ./fetch.js to the .ts file; do the same here.
  const typebox =
    "data:text/javascript,export const Type = new Proxy({}, { get: () => () => ({}) })";
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "@sinclair/typebox") {
        return { url: typebox, format: "module", shortCircuit: true };
      }
      return next(specifier.replace(/^(\.\/(?:web-)?fetch)\.js$/, "$1.ts"), context);
    },
  });
  const { default: register } = await import("../index.ts");
  hooks.deregister();

  let tool: any;
  register({
    registerTool: (definition: any) => {
      if (definition.name === "web_search") tool = definition;
    },
  } as any);
  const api = hangingApi(1);
  const controller = new AbortController();
  const ctx = { modelRegistry: { getApiKeyForProvider: async () => "key" } };
  const result = assert.rejects(
    tool.execute("id", { query: "q" }, controller.signal, undefined, ctx),
    /^Error: Web search failed: Request was aborted\.$/,
  );
  await api.hanging;
  controller.abort();
  await result;
  assert.deepEqual([api.calls, api.aborted], [1, true]);
});
