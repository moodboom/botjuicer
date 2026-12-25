---
name: web-search
description: Search the web and read pages with the member's own Firecrawl account through the `firecrawl_*` tools (MCP server `firecrawl`: search with date, region and language control, news and image search, a page as clean markdown). Use when a task needs more than a simple lookup - current sources, several pages, a page that plain fetch cannot read. Not for a quick fact (use your own web search).
---

# web-search - Firecrawl in this session

The tools named `mcp__firecrawl__firecrawl_*` come from the member's OWN Firecrawl account (firecrawl.dev, signed in once in project settings). Each call spends
THEIR credits: about 1 per page scraped, about 2 per 10 search results, more with extra options.

1. **Prefer your own web search for a simple lookup.** Use Firecrawl when you need date, region or language control, news or
   image search, a page read as clean markdown, or several pages.
2. **Search, then scrape the few pages that matter.** `firecrawl_search` answers with results (and can scrape them, which costs
   more); `firecrawl_scrape` reads one page as markdown. Ask for only the content you need.
3. **Search and scrape are the only Firecrawl tools here** (`firecrawl_search`, `firecrawl_scrape`): the rest (crawl, map, monitors,
   agents ...) is switched off to keep sessions light. When the member needs them, they run `mam-firecrawl tools all` and start a new
   session (`mam-firecrawl tools basic` goes back). With all tools on: `firecrawl_map` before `firecrawl_crawl`, a small limit, and
   never crawl a whole site unless the member asked for it. For a site's page list without Firecrawl: `mam-lookup sitemap`.
4. **Say what it cost** when a task used many pages. With a signed-in account the credits are on firecrawl.dev.
5. **No Firecrawl tools in the session** = the member has not connected Firecrawl (or this session started before they did; the tools,
   named `mcp__firecrawl__*`, appear in a new session). Tell them to connect Firecrawl in project settings (Web search). Never ask
   for a password, key or sign-in address in the conversation and never write one into a file.

For a page that must be clicked through or filled in, use the browser (`web-browser` skill) instead.
6. **No key needed for many questions**: the `research` skill covers free sources (`mam-lookup`: Wikipedia, papers, news, forums, places, archived pages, feeds) that cost nothing.
