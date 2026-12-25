# Notices

botjuicer is Copyright (c) 2026 A better Software LLC and is released under the MIT License (see `LICENSE`).
This covers the code, the documentation and the project's own art (the mascot, the wordmark, the icons in
`journal-app/dashboard/icons/`, the drawings in `journal-app/dashboard/mascot.js` and `welcome.js`).

Where the art comes from: the mascot began as pictures the copyright holder made with an image model (FLUX.1-schnell, whose weights
are published under Apache-2.0). The mascot in this repository is not one of those pictures: it is drawn in code (`mascot.js`,
inline SVG) after one of them, and the six icon files are renderings of that drawing. The wordmark is drawn in code (`welcome.js`).
No art of another person or project is in the repository.

## Names and marks

The names "botjuicer" and "A better Software", and the mascot, identify the copyright holder's own service. The MIT
License covers the files. It does not grant a right to present another service as that service.

## Software that is not part of this project

**Claude Code** is not part of this project and is not covered by its licence. It is Anthropic's software, under
Anthropic's own terms. The two Dockerfiles (`Dockerfile`, `sandbox/Dockerfile`) install it from npm
(`@anthropic-ai/claude-code`) when you build the images. Do not publish an image built from them: that would
redistribute Claude Code.

"Claude" and "Claude Code" are names of Anthropic. This project is not made, endorsed or supported by Anthropic.

## Third-party material in this repository

| Item | Where | Licence |
|---|---|---|
| d3 7.9.0 (minified bundle) | `journal-app/dashboard/vendor/d3.v7.min.js` | ISC, Copyright 2010-2023 Mike Bostock (text below) |
| Google "G" mark | `server/pages/oauthMarks.js` (inline SVG on the "Continue with Google" button, taken from Google's own button files by `dev/signin-marks.py`) | a trademark of Google LLC. Not covered by the MIT licence. Shown only when Google sign-in is configured |
| Apple logo | `server/pages/oauthMarks.js` (inline SVG on the "Continue with Apple" button, taken from Apple's own logo files by `dev/signin-marks.py`) | a trademark of Apple Inc. Not covered by the MIT licence. Shown only when Apple sign-in is configured |

The two sign-in buttons follow their owners' published button rules (checked 2026-12-23; the points are listed in
`docs/design/sign-in.md`, "The buttons"): Google's [Sign in with Google branding guidelines](https://developers.google.com/identity/branding-guidelines)
and Apple's [Human Interface Guidelines, Sign in with Apple](https://developer.apple.com/design/human-interface-guidelines/sign-in-with-apple)
with the logo files of [Apple Design Resources](https://developer.apple.com/design/resources/). Keep them that way when you change the pages.

The d3 bundle also contains d3's own dependency modules (for example delaunator, robust-predicates, internmap). Their
notices are in the d3 project.

No font files are in the repository. The pages use system font stacks.

### d3 licence text

```
Copyright 2010-2023 Mike Bostock

Permission to use, copy, modify, and/or distribute this software for any purpose
with or without fee is hereby granted, provided that the above copyright notice
and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS
OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER
TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF
THIS SOFTWARE.
```

## Node packages (installed by `npm ci`, not in the repository)

Direct dependencies (`package.json`): `fastify`, `@fastify/cookie`, `@fastify/formbody`, `@fastify/multipart`,
`@fastify/static`, `@fastify/websocket` (all MIT) and `nodemailer` (MIT-0).

The lock file names 86 packages in all (one of them, `acorn`, only for development; counted by `node dev/licence-count.mjs`):

| Licence | Packages |
|---|---|
| MIT | 69 |
| ISC | 7 |
| BlueOak-1.0.0 | 5 (`glob`, `lru-cache`, `minimatch`, `minipass`, `path-scurry`) |
| BSD-3-Clause | 4 (`fast-uri` twice, `light-my-request`, `secure-json-parse`) |
| MIT-0 | 1 (`nodemailer`) |

None is copyleft. Each package carries its own licence file in `node_modules/` after `npm ci`.

Two optional tools have their own lock files. They are installed into a member's workspace at run time, never copied
into this repository:

| Lock file | Top package | Licences in the lock file |
|---|---|---|
| `sandbox/tools/webmcp/package-lock.json` | `@playwright/mcp` 0.0.86 | Apache-2.0 (3 packages) |
| `sandbox/tools/firecrawl/package-lock.json` | `firecrawl-mcp` 3.42.0 | MIT 34, Apache-2.0 2, ISC 1 |

## Software downloaded when an image is built or a tool pack is installed

None of this is in the repository. It is fetched from its own publisher, under its own licence.

| Item | Licence | Fetched by |
|---|---|---|
| Node.js | MIT | both Dockerfiles |
| Debian packages (git, tmux, python3, curl and others) | their Debian licences | both Dockerfiles |
| ttyd | MIT | `sandbox/Dockerfile` |
| LibreOffice, poppler, qpdf, pandoc, fonts; Chromium in the `browser` image variant | their own (MPL-2.0, GPL and others) | `sandbox/Dockerfile` (as separate programs) |
| `docx`, `pptxgenjs`, `pdf-lib` | MIT | `sandbox/Dockerfile` |
| Python packages (pypdf, pdfplumber, reportlab, pdf2image, openpyxl, python-docx, python-pptx, pandas, lxml, defusedxml) | their own (BSD, MIT and others) | `sandbox/Dockerfile` |
| `gh`, `ripgrep`, `jq` | MIT (jq: MIT and others) | the `devtools` pack (`sandbox/tools/devtools/`) |
| Anthropic plugins (`document-skills`, `frontend-design`) | Anthropic's | the `documents` and `frontend` packs, through the member's own Claude Code |
| nginx, caddy, litestream, whisper.cpp | BSD-2-Clause, Apache-2.0, Apache-2.0, MIT | pulled as images by the compose files |

## Services a workspace talks to

None of these is part of this project, and no key or account of the project is involved. Each is used under its own terms, from
the address of the install's server; whoever runs an install answers for that use (`docs/self-host.md`, section 11).

| Service | Used by | Switch |
|---|---|---|
| Parallel's search server (`https://search.parallel.ai/mcp`) | added to every member's Claude Code (`sandbox/bin/mam-refresh-home`) and to the chat (`journal-app/bin/bp-claude-bridge`) | `MAM_PARALLEL_URL=off`, or a URL of another server |
| Wikipedia, OpenAlex, Crossref, arXiv, PubMed, GDELT, Hacker News, Stack Exchange, GitHub search, Open Library, the Wayback Machine | `sandbox/bin/mam-lookup`, on a session's request | none (the tool sends "mam-lookup/1.0" as its User-Agent) |
| OpenStreetMap Nominatim (data © OpenStreetMap contributors, ODbL) | `sandbox/bin/mam-lookup place` | off until `MAM_LOOKUP_CONTACT` is set |
| Firecrawl | only with a member's own account, which they connect themselves in the project settings | not connected = not used |

## Other names

Google, Apple, Stripe, Amazon and GitHub are names of their owners. The project uses them only to say which service a
feature talks to.
