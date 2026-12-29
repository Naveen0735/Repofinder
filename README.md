# RepoFinder

Paste a website URL to discover public GitHub repositories that may be related — with **neutral reasons**, a **heuristic confidence score**, and **license information**.

Built with a developer-focused dark UI, zero runtime dependencies, plain HTML/CSS/JS in `public/`, a Vercel Node.js function in `api/find.js`, modular helpers in `lib/`, and Node 22+ built-in tests in `test/`.

> **Important:** RepoFinder always reports **possible matches** based on public webpage signals and the official GitHub REST API. It **never** claims ownership, authorship, or copying.

## Features

- **Developer-focused, mobile-first UI** (`public/`): GitHub-dark palette, optional `--hint` keyword input to widen/refine ambiguous searches, confidence and license filters alongside sort controls, scan-mode badge (`full page scan` vs `domain-only fallback`), collapsible `Inspect extracted signals & queries` panel (showing queries run and candidates scanned), `Copy git clone` buttons, and a quick license primer.
- **Wide multi-signal matching & ranking** (`lib/extractSignals.js`, `lib/matcher.js`):
  - Direct `github.com/<owner>/<repo>` links in `<a href>` and `<link>` (ignoring reserved GitHub routes like `/pricing`, `/topics`, `/features`, and normalizing `.git`, `/tree/...`, and `/orgs/<org>`).
  - JSON-LD `sameAs`/`codeRepository`, safe hydration JSON blocks (`__NEXT_DATA__`, `type="application/json"`), `data-repo`/`data-github` attributes, and `go-import` meta tags.
  - `shields.io` GitHub badges and GitHub CDN/asset URLs (`raw.githubusercontent.com`, `cdn.jsdelivr.net/gh/`, `opengraph.githubassets.com`).
  - GitHub Pages host detection (`<owner>.github.io/<repo>`).
  - Brand alias derivation (e.g. `expressjs` → `express`, `tailwindcss` → `tailwind`, `getbootstrap` → `bootstrap`) plus `application-name`, `og:site_name`, and `twitter:site`.
  - Multi-strategy GitHub searches (`hint`, quoted domain in name/description/README, brand sorted by stars, site name phrase, alias, `topic:<brand>`, subdomain) plus GitHub account/org search fallback when page links are missing.
  - Returns up to **24 possible matches** with neutral reasons, homepage host/path matching, description/topic keyword overlap, and noise filtering (`minScore: 18`).
- **Official GitHub REST API only** (`lib/github.js`):
  - Calls only `https://api.github.com` with `Accept: application/vnd.github+json` and `X-GitHub-Api-Version: 2022-11-28`.
  - Handles rate limits gracefully and returns partial results with a warning if direct lookups succeeded before the search API hit a rate limit.
  - Optional `GITHUB_TOKEN` environment variable raises search/core limits (and unlocks up to 6 search queries per lookup); it is never printed, logged, returned, or committed.
- **Strict safety & compliance** (`lib/safeFetch.js`, `lib/robots.js`):
  - Allows only `http:` and `https:` URLs and rejects embedded credentials.
  - Blocks `localhost`, `.local`, `.internal`, single-label hosts, cloud metadata IPs, private/loopback/link-local/CGNAT/multicast/reserved IPv4 & IPv6 ranges (including IPv4-mapped IPv6 like `::ffff:127.0.0.1`).
  - Pins resolved public IP addresses per request to protect against DNS rebinding (TOCTOU) and supports Node 22+ `all: true` lookup calls.
  - Manually validates every redirect hop and enforces redirect count, timeout, `Content-Type`, and both raw + decompressed byte size limits (`gzip`, `deflate`, `br`).
  - Fetches and enforces `robots.txt` (RFC 9309 longest-match `Allow`/`Disallow`, `*` and `$`, specific `RepoFinder` agent group priority, fail-cautiously on `401`/`403`/`5xx`), and re-checks `robots.txt` on redirects. If a site disallows fetching or blocks automated reads, RepoFinder **skips fetching the webpage** and searches **only** `api.github.com` using the domain name and any user-provided `--hint` keywords.

## Project Structure

```text
FindRepo/
├── api/
│   └── find.js              # Vercel serverless function (GET & POST /api/find)
├── lib/
│   ├── extractSignals.js    # HTML, JSON-LD, badge, go-import, and domain signal extraction
│   ├── findRepos.js         # End-to-end orchestrator
│   ├── github.js            # Official GitHub REST API client
│   ├── matcher.js           # Scoring, deduplication, neutral reasons, license formatter
│   ├── robots.js            # RFC 9309 robots.txt parser and checker
│   └── safeFetch.js         # SSRF-safe HTTP/HTTPS fetcher with DNS pinning & caps
├── public/
│   ├── index.html           # Semantic, accessible UI markup
│   ├── styles.css           # Mobile-first developer dark theme (no inline styles)
│   └── app.js               # Safe DOM rendering, states, sort, cancel, copy actions
├── test/
│   ├── extractSignals.test.js
│   ├── findApi.test.js
│   ├── github.test.js
│   ├── matcher.test.js
│   ├── robots.test.js
│   └── safeFetch.test.js
├── .env.example             # Placeholder for optional GITHUB_TOKEN
├── .gitignore
├── package.json             # ESM, Node >= 22, zero runtime dependencies
└── vercel.json              # Function duration & strict CSP/security headers
```

## Requirements

- **Node.js 22+**
- Optional: **Vercel CLI** (`vercel dev`) for local serverless testing
- Optional: **GitHub personal access token** (`GITHUB_TOKEN`) to raise GitHub API limits from 60 requests/hour (unauthenticated) to 5,000 requests/hour (authenticated)

## Setup & Local Development

1. (Optional) Copy `.env.example` to `.env.local` and set a read-only token:

   ```bash
   cp .env.example .env.local
   ```

   Use a fine-grained token with **no write permissions** (public repository access only). `.env.local` is ignored by `.gitignore` — never commit real tokens.

2. Run the test suite:

   ```bash
   npm test
   ```

   On Windows PowerShell if script execution policy blocks `npm.ps1`, run:

   ```powershell
   npm.cmd test
   ```

3. Run locally with Vercel CLI:

   ```bash
   vercel dev
   ```

   Then open the local URL printed by `vercel dev` and try pasting `https://vite.dev`, `https://astro.build`, or `https://hono.dev`.

## API Reference

### `GET /api/find?url=<encoded_url>` or `POST /api/find`

POST JSON body:

```json
{ "url": "https://vite.dev" }
```

Success (`200 OK`) returns JSON with:

- `queryUrl`, `finalUrl`, `disclaimer`
- `robots`: `{ status, allowed, robotsUrl }`
- `site`: extracted metadata (`title`, `siteName`, `hostname`, `apexDomain`, `generator`, `keywords`, `detectedGitHubLinks`, `detectedGitHubOwners`)
- `matches`: ranked array of possible matches (`fullName`, `htmlUrl`, `description`, `homepage`, `language`, `topics`, `stars`, `forks`, `archived`, `isFork`, `updatedAt`, `license`, `score`, `confidence`, `matchLabel: "possible match"`, `reasons[]`)
- `partial`, `warnings`, `rateLimit` (`remaining`, `limit`, `resetAt`, `authenticated`)

Common error status codes:

- `400` — missing/invalid URL, unsupported protocol, embedded credentials, or invalid JSON body
- `403` — blocked by `robots.txt` (`ROBOTS_DISALLOWED`) or blocked private/internal host (`BLOCKED_ADDRESS`)
- `405` — method other than `GET` or `POST`
- `413` — target site response exceeded size limit
- `415` — target URL did not return HTML
- `429` — GitHub API rate limit reached (includes `Retry-After` when supplied)
- `502` / `504` — DNS/upstream fetch error or timeout

## Known Limitations

- **Client-side rendered (SPA) sites:** RepoFinder fetches raw HTML only (no headless browser), so sites that inject links and metadata exclusively via JavaScript expose fewer signals.
- **Unauthenticated rate limits:** Without `GITHUB_TOKEN`, GitHub allows 60 core API requests/hour and 10 search requests/minute per IP.
- **Heuristic matching only:** A matching domain, name, or keyword does not guarantee a repository actually backs a website. Always verify the README and `LICENSE` file yourself.
- **Single-page inspection:** Only `robots.txt` and the target URL (plus redirects) are fetched; deep subpages, sitemaps, and `/.well-known/` files are not crawled.
- **Sites blocking `robots.txt` or returning `403`/`5xx`:** RepoFinder fails cautiously and skips fetching rather than bypassing restrictions.
- **Self-hosted Git / GitLab / Codeberg:** Only public repositories indexed by the official GitHub REST API are searched.

## License

MIT
