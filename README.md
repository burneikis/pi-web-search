# Pi Web Search

My native claude web search tool for pi, plus a tool to read the pages it finds.

Search uses claude's web search rather than an external provider. Uses claude haiku 5.5 with thinking off to run the search, or claude sonnet 5.6 in deep mode.

## Install

```bash
pi install npm:@burneikis/pi-web-search
```

## What it does

Registers a `web_search` tool the LLM can call to look up current information: documentation, news, packages, changelogs, anything not in its training data. The tool returns:

- a short direct answer (when the results give one)
- a ranked list of source URLs, primary sources first, each with a one-line description
- a "More results" list with the other URLs the search returned
- a short note if some searches failed or the answer was cut off

The output is built for an agent that reads the best URLs in full with `web_fetch`.

## Tool: `web_search`

| Parameter | Type | Description |
|---|---|---|
| `query` | `string` | The search query. Be specific and concise for best results. |
| `deep` | `boolean` (optional) | Use `claude-sonnet-5-6` instead of `claude-haiku-5-5`. Better source ranking and synthesis for hard research questions, at a higher cost per call. Default `false`. |

## Tool: `web_fetch`

Reads one page over plain HTTP. It runs locally and makes no model calls.

| Parameter | Type | Description |
|---|---|---|
| `url` | `string` | The full http or https URL. |

- HTML comes back as markdown, with menus and other clutter removed. Sites that serve markdown are asked for it directly.
- PDFs come back as text.
- Text, JSON and markdown come back unchanged.
- GitHub file links fetch the raw file.
- Pages over 10,000 characters are saved to a file in the temp directory. The tool returns the start, the headings with line numbers, and the path, so the agent can grep or read the part it needs.

It doesn't run JavaScript. HTTP errors, Cloudflare checks and pages with almost no text are reported as errors. Fetches stop after 30 seconds or 20 MB.

## Requirements

- An active Anthropic API key in your pi session (already needed to run pi with Claude), for `web_search`
- `pdftotext` to read PDFs with `web_fetch`. It comes with poppler (`poppler-utils` on Debian and Ubuntu).

