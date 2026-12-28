import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { webSearch } from "./fetch.js";
import { webFetch } from "./web-fetch.js";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "web_search",
    label: "Web Search",
    description:
      "Search the internet for current information. Uses Anthropic's native web search via claude-haiku-5-5 (claude-sonnet-5-6 with deep: true). Returns a short answer and a ranked list of source URLs (read them in full with web_fetch), plus more result URLs. Use when you need up-to-date facts, documentation, news, or anything not in your training data.",
    promptSnippet:
      "Search the internet for current information using Anthropic's web search",
    promptGuidelines: [
      "Use web_search when you need up-to-date information not in your training data.",
      "Be specific and concise with search queries for best results.",
      "web_search is not for viewing/fetching specific web pages. Use web_fetch instead.",
      "Only set deep: true for hard research questions (conflicting sources, synthesis across many results). It costs more per call. Plain lookups and finding URLs work well without it.",
    ],
    parameters: Type.Object({
      query: Type.String({
        description:
          "The search query. Be specific and concise for best results.",
      }),
      deep: Type.Optional(
        Type.Boolean({
          description:
            "Use claude-sonnet-5-6 for better source ranking and synthesis. Higher cost. Default false.",
        }),
      ),
    }),

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const apiKey = await ctx.modelRegistry.getApiKeyForProvider("anthropic");
      if (!apiKey) {
        throw new Error(
          "No Anthropic API key found. Ensure your Anthropic API key is configured in pi.",
        );
      }

      onUpdate?.({
        content: [{ type: "text", text: `Searching${params.deep ? " (deep)" : ""}: ${params.query}` }],
      });

      try {
        const result = await webSearch(params.query, apiKey, params.deep, signal);
        return {
          content: [{ type: "text", text: result }],
          details: { query: params.query, deep: params.deep ?? false },
        };
      } catch (error: any) {
        throw new Error(`Web search failed: ${error.message}`);
      }
    },
  });

  pi.registerTool({
    name: "web_fetch",
    label: "Web Fetch",
    description:
      "Read a web page, PDF or text file by URL. HTML comes back as markdown with menus and other clutter removed; text, JSON and markdown come back unchanged. Long pages are saved to a file, and you get the start, the headings with line numbers, and the path. Doesn't run JavaScript.",
    promptSnippet: "Read a web page, PDF or text file by URL as markdown",
    promptGuidelines: [
      "Use web_fetch instead of curl to read web pages, docs and PDFs. Use curl for raw HTML, downloads, and requests that need a method, headers or a body.",
      "When web_fetch saves a long page to a file, grep that file or read the lines you need instead of fetching again.",
    ],
    parameters: Type.Object({
      url: Type.String({ description: "The full http or https URL." }),
    }),

    async execute(_toolCallId, params, signal, onUpdate) {
      onUpdate?.({
        content: [{ type: "text", text: `Fetching: ${params.url}` }],
        details: undefined,
      });
      const { text, details } = await webFetch(params.url, signal);
      return { content: [{ type: "text", text }], details };
    },
  });
}
