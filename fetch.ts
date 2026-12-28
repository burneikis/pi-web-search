import Anthropic from "@anthropic-ai/sdk";

const FAST = {
  model: "claude-haiku-5-5",
  max_tokens: 2048,
  thinking: { type: "disabled" as const },
};
const DEEP = { model: "claude-sonnet-5-6", max_tokens: 8192 };
const MAX_SEARCHES = 5;
const MAX_CONTINUATIONS = 3;

const CLAUDE_CODE_IDENTITY =
  "You are Claude Code, Anthropic's official CLI for Claude.";

const today = () => new Date().toISOString().slice(0, 10);

const SYSTEM_PROMPT =
  "You are a web search tool used by an AI coding agent. The agent reads your answer, " +
  "then reads the best URLs in full with web_fetch, which doesn't run JavaScript. " +
  "Your main job is to find and rank the right URLs, not to write a long summary.";

function buildUserPrompt(query: string): string {
  return `Search the web for: ${query}

Output format:
<one to three sentence direct answer, only if the results clearly give one>

Sources:
- <url> - <what the page contains, max 15 words>

Rules:
- List the 3-8 most useful URLs, best first.
- Only use URLs that appear in the search results. Never guess or build URLs.
- Prefer primary sources: official docs, man pages, specs, changelogs, release notes, repos, then reputable secondary sources.
- Prefer the specific deep page over a home page or index.
- Prefer static readable pages. Avoid video, social media, login walls and JS-only apps.
- If results conflict or look outdated, say so in one line.
- No preamble, no filler, no markdown headings.`;
}

function isOAuthToken(apiKey: string): boolean {
  return apiKey.includes("sk-ant-oat");
}

function createClient(apiKey: string): Anthropic {
  if (!isOAuthToken(apiKey)) return new Anthropic({ apiKey });
  return new Anthropic({
    apiKey: null as unknown as string,
    authToken: apiKey,
    defaultHeaders: {
      "anthropic-beta": "claude-code-20250219,oauth-2025-04-20",
    },
  });
}

// Text before the last search is preamble ("I'll search for..."), not the answer.
function extractAnswer(content: Anthropic.ContentBlock[]): string {
  const lastSearch = content.findLastIndex(
    (block) =>
      block.type === "server_tool_use" ||
      block.type === "web_search_tool_result",
  );
  return content
    .slice(lastSearch + 1)
    .filter((block): block is Anthropic.TextBlock => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
}

function extractSearchResults(
  content: Anthropic.ContentBlock[],
): Anthropic.WebSearchResultBlock[] {
  return content.flatMap((block) =>
    block.type === "web_search_tool_result" && Array.isArray(block.content)
      ? block.content
      : [],
  );
}

function extractSearchErrors(content: Anthropic.ContentBlock[]): string[] {
  const codes = content.flatMap((block) =>
    block.type === "web_search_tool_result" && !Array.isArray(block.content)
      ? [block.content.error_code]
      : [],
  );
  return [...new Set(codes)];
}

function hasSuccessfulSearch(content: Anthropic.ContentBlock[]): boolean {
  return content.some(
    (block) =>
      block.type === "web_search_tool_result" && Array.isArray(block.content),
  );
}

function formatNotes(
  errors: string[],
  stopReason: Anthropic.StopReason | null,
): string {
  const notes: string[] = [];
  if (errors.length) {
    notes.push(`Note: some searches failed (${errors.join(", ")}).`);
  }
  if (stopReason === "max_tokens") {
    notes.push("Note: the answer was cut off at the output token limit.");
  } else if (stopReason === "pause_turn") {
    notes.push("Note: the search was stopped before it finished.");
  }
  return notes.join("\n");
}

function formatMoreResults(
  answer: string,
  results: Anthropic.WebSearchResultBlock[],
): string {
  const seen = new Set<string>();
  const lines = results
    .filter((result) => {
      const url = result.url.replace(/\/$/, "");
      if (seen.has(url) || answer.includes(url)) return false;
      seen.add(url);
      return true;
    })
    .map((result) => `- ${result.url} - ${result.title}`);
  return lines.length ? `More results:\n${lines.join("\n")}` : "";
}

export async function webSearch(
  query: string,
  apiKey: string,
  deep = false,
  signal?: AbortSignal,
): Promise<string> {
  const client = createClient(apiKey);
  const prompt: Anthropic.MessageParam = {
    role: "user",
    content: buildUserPrompt(query),
  };
  const send = (messages: Anthropic.MessageParam[]) =>
    client.messages.create(
      {
        ...(deep ? DEEP : FAST),
        system: [
          { type: "text", text: CLAUDE_CODE_IDENTITY },
          { type: "text", text: `Today's date is ${today()}. ${SYSTEM_PROMPT}` },
        ],
        tools: [
          {
            type: "web_search_20250305",
            name: "web_search",
            max_uses: MAX_SEARCHES,
          },
        ],
        messages,
      },
      { signal },
    );

  let response = await send([prompt]);
  let content = response.content;
  for (
    let i = 0;
    i < MAX_CONTINUATIONS && response.stop_reason === "pause_turn";
    i++
  ) {
    // Paused content must go back unchanged; keep every round so no URLs are lost.
    response = await send([prompt, { role: "assistant", content }]);
    content = [...content, ...response.content];
  }

  const errors = extractSearchErrors(content);
  if (errors.length && !hasSuccessfulSearch(content)) {
    throw new Error(errors.join(", "));
  }

  const answer = extractAnswer(content);
  const more = formatMoreResults(answer, extractSearchResults(content));
  const notes = formatNotes(errors, response.stop_reason);
  return [answer, more, notes].filter(Boolean).join("\n\n") || "No results found.";
}
