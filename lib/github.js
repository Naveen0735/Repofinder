const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';
const DEFAULT_USER_AGENT = 'RepoFinder/1.0 (+https://github.com)';

export class GitHubApiError extends Error {
  constructor(message, code, statusCode, meta = {}) {
    super(message);
    this.name = 'GitHubApiError';
    this.code = code;
    this.statusCode = statusCode;
    this.resetAt = meta.resetAt ?? null;
    this.retryAfterSeconds = meta.retryAfterSeconds ?? null;
  }
}

function parseRateLimit(headers) {
  const remainingRaw = headers.get('x-ratelimit-remaining');
  const limitRaw = headers.get('x-ratelimit-limit');
  const resetRaw = headers.get('x-ratelimit-reset');
  const retryAfterRaw = headers.get('retry-after');

  const remaining = remainingRaw !== null ? Number(remainingRaw) : null;
  const limit = limitRaw !== null ? Number(limitRaw) : null;
  const resetEpoch = resetRaw !== null ? Number(resetRaw) : null;
  const resetAt = Number.isFinite(resetEpoch) && resetEpoch > 0
    ? new Date(resetEpoch * 1000).toISOString()
    : null;
  const retryAfterSeconds = retryAfterRaw !== null && Number.isFinite(Number(retryAfterRaw))
    ? Number(retryAfterRaw)
    : null;

  return {
    remaining: Number.isFinite(remaining) ? remaining : null,
    limit: Number.isFinite(limit) ? limit : null,
    resetAt,
    retryAfterSeconds,
  };
}

export function normalizeRepo(raw) {
  if (!raw || typeof raw !== 'object' || !raw.full_name || raw.private) return null;
  return {
    fullName: String(raw.full_name),
    name: String(raw.name || ''),
    owner: String(raw.owner?.login || ''),
    ownerType: String(raw.owner?.type || ''),
    htmlUrl: String(raw.html_url || ''),
    description: raw.description ? String(raw.description) : '',
    homepage: raw.homepage ? String(raw.homepage) : '',
    topics: Array.isArray(raw.topics) ? raw.topics.map(String) : [],
    language: raw.language ? String(raw.language) : null,
    stars: Number(raw.stargazers_count) || 0,
    forks: Number(raw.forks_count) || 0,
    openIssues: Number(raw.open_issues_count) || 0,
    archived: Boolean(raw.archived),
    isFork: Boolean(raw.fork),
    defaultBranch: raw.default_branch ? String(raw.default_branch) : 'main',
    updatedAt: raw.pushed_at || raw.updated_at || null,
    license: raw.license
      ? {
          key: raw.license.key ? String(raw.license.key) : null,
          spdxId: raw.license.spdx_id ? String(raw.license.spdx_id) : null,
          name: raw.license.name ? String(raw.license.name) : null,
        }
      : null,
  };
}

export function createGitHubClient(options = {}) {
  const token = (options.token ?? process.env.GITHUB_TOKEN ?? '').trim();
  const fetchFn = options.fetchFn || globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 8000;
  let lastRateLimit = { remaining: null, limit: null, resetAt: null, retryAfterSeconds: null };
  let lastCoreRateLimit = { remaining: null, limit: null, resetAt: null, retryAfterSeconds: null };

  async function requestJson(path, reqOpts = {}) {
    const isSearch = path.startsWith('/search/');
    const url = `${GITHUB_API_BASE}${path}`;
    const headers = new Headers({
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': GITHUB_API_VERSION,
      'User-Agent': DEFAULT_USER_AGENT,
    });
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    let response;
    try {
      response = await fetchFn(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new GitHubApiError('GitHub API request timed out.', 'GITHUB_TIMEOUT', 504);
      }
      throw new GitHubApiError('Could not reach the official GitHub API.', 'GITHUB_NETWORK_ERROR', 502);
    } finally {
      clearTimeout(timer);
    }

    const parsedLimit = parseRateLimit(response.headers);
    lastRateLimit = parsedLimit;
    if (!isSearch) lastCoreRateLimit = parsedLimit;

    if (reqOpts.allowNotFound && response.status === 404) {
      return null;
    }

    if (response.status === 429 || (response.status === 403 && parsedLimit.remaining === 0)) {
      throw new GitHubApiError(
        'GitHub API rate limit reached. Try again later or configure GITHUB_TOKEN on the server.',
        'GITHUB_RATE_LIMITED',
        429,
        {
          resetAt: parsedLimit.resetAt,
          retryAfterSeconds: parsedLimit.retryAfterSeconds,
        }
      );
    }

    if (response.status === 403) {
      throw new GitHubApiError(
        'GitHub API denied the request (possibly secondary rate limit).',
        'GITHUB_FORBIDDEN',
        429,
        {
          resetAt: parsedLimit.resetAt,
          retryAfterSeconds: parsedLimit.retryAfterSeconds,
        }
      );
    }

    if (response.status === 401) {
      throw new GitHubApiError(
        'GitHub API rejected the configured server credentials.',
        'GITHUB_AUTH_ERROR',
        502
      );
    }

    if (!response.ok) {
      throw new GitHubApiError(
        `GitHub API returned HTTP ${response.status}.`,
        'GITHUB_HTTP_ERROR',
        502
      );
    }

    return response.json();
  }

  return {
    hasToken: Boolean(token),
    getRateLimit: () => ({ ...lastRateLimit }),
    getCoreRateLimit: () => ({ ...lastCoreRateLimit }),

    async getRepo(owner, repo) {
      const safeOwner = encodeURIComponent(owner);
      const safeRepo = encodeURIComponent(repo);
      const data = await requestJson(`/repos/${safeOwner}/${safeRepo}`, { allowNotFound: true });
      return data ? normalizeRepo(data) : null;
    },

    async getOwnerRepos(owner, perPage = 15) {
      const safeOwner = encodeURIComponent(owner);
      const data = await requestJson(
        `/users/${safeOwner}/repos?type=public&sort=pushed&direction=desc&per_page=${Math.min(perPage, 30)}`,
        { allowNotFound: true }
      );
      if (!Array.isArray(data)) return [];
      return data.map(normalizeRepo).filter(Boolean);
    },

    /**
     * Searches GitHub users/orgs matching a brand name to discover orgs that weren't linked in HTML.
     * @param {string} query
     * @param {number} [perPage=3]
     */
    async searchUsers(query, perPage = 3) {
      const trimmed = String(query || '').trim();
      if (!trimmed) return [];
      const encoded = encodeURIComponent(trimmed);
      const data = await requestJson(
        `/search/users?q=${encoded}&per_page=${Math.min(perPage, 5)}`
      );
      if (!data || !Array.isArray(data.items)) return [];
      return data.items
        .filter((u) => u && u.login)
        .map((u) => ({ login: String(u.login), type: String(u.type || '') }));
    },

    async searchRepositories(query, optionsOrPerPage = 15) {
      const trimmed = String(query || '').trim();
      if (!trimmed) return [];
      const opts = typeof optionsOrPerPage === 'number'
        ? { perPage: optionsOrPerPage }
        : (optionsOrPerPage || {});
      const perPage = Math.min(opts.perPage ?? 15, 30);
      const sortParam = opts.sort ? `&sort=${encodeURIComponent(opts.sort)}&order=desc` : '';
      const encoded = encodeURIComponent(trimmed);
      const data = await requestJson(
        `/search/repositories?q=${encoded}&per_page=${perPage}${sortParam}`
      );
      if (!data || !Array.isArray(data.items)) return [];
      return data.items.map(normalizeRepo).filter(Boolean);
    },
  };
}

/**
 * Builds a prioritized, wider set of GitHub search queries from extracted site signals.
 * Each entry includes a `kind` so the scorer can weigh exact domain hits differently from broad brand hits.
 *
 * @param {ReturnType<import('./extractSignals.js').extractSignals>} signals
 * @param {{ maxQueries?: number }} [options]
 * @returns {Array<{ q: string, kind: 'domain' | 'brand' | 'topic' | 'hint' | 'alias', sort?: 'stars' | 'updated' }>}
 */
export function buildSearchQueries(signals, options = {}) {
  const maxQueries = options.maxQueries ?? 4;
  const queries = [];
  const seen = new Set();

  const add = (q, kind, sort) => {
    const clean = String(q || '').trim();
    const key = `${clean.toLowerCase()}::${sort || ''}`;
    if (!clean || seen.has(key)) return;
    seen.add(key);
    queries.push(sort ? { q: clean, kind, sort } : { q: clean, kind });
  };

  // 1. User-supplied hint query (highest intent when user manually refines search)
  if (signals.userHint) {
    const hintBrand = signals.brandLabel && signals.brandLabel.length >= 2 ? signals.brandLabel : '';
    add(hintBrand ? `${hintBrand} ${signals.userHint}` : signals.userHint, 'hint');
  }

  // 2. Exact apex domain in name/description/readme (catches repos referencing site URL)
  if (!signals.githubPages && signals.apexDomain && signals.apexDomain.includes('.')) {
    add(`"${signals.apexDomain}" in:name,description,readme`, 'domain');
  }

  // 3. Brand label alone in name/description sorted by stars (surfaces flagship projects!)
  const brand = (signals.brandLabel || '').trim();
  if (brand.length >= 2) {
    add(`${brand} in:name,description`, 'brand', 'stars');
  }

  // 4. Primary site name if meaningfully different from domain brand (e.g. orm.drizzle.team -> "drizzle orm")
  const siteNameClean = String(signals.siteName || '')
    .trim()
    .replace(/[^\w\s.-]/g, ' ')
    .replace(/\s+/g, ' ');
  const aliases = (signals.brandAliases || []).filter(
    (a) => a.length >= 3 && a.toLowerCase() !== brand.toLowerCase()
  );
  const aliasNormSet = new Set(aliases.map((a) => a.toLowerCase().replace(/[^a-z0-9]/g, '')));
  const siteNameNorm = siteNameClean.toLowerCase().replace(/[^a-z0-9]/g, '');

  if (
    siteNameClean.length >= 3 &&
    siteNameClean.length <= 40 &&
    siteNameNorm !== brand.toLowerCase().replace(/[^a-z0-9]/g, '') &&
    !aliasNormSet.has(siteNameNorm) &&
    siteNameClean.split(' ').length <= 3
  ) {
    add(`"${siteNameClean}" in:name,description`, 'alias', 'stars');
  }

  // 5. Derived brand alias (e.g. expressjs -> express, tailwindcss -> tailwind, getbootstrap -> bootstrap)
  if (aliases.length > 0) {
    add(`${aliases[0]} in:name,description`, 'alias', 'stars');
  }

  // 6. Topic search (catches ecosystem & main repo tagged with the brand)
  const topicSlug = brand.toLowerCase().replace(/[^a-z0-9-]/g, '');
  if (topicSlug.length >= 3 && topicSlug.length <= 35) {
    add(`topic:${topicSlug}`, 'topic', 'stars');
  }

  // 7. Unquoted hostname fallback for multi-label hosts (docs.foo.dev)
  if (
    !signals.githubPages &&
    signals.hostname &&
    signals.hostname !== signals.apexDomain &&
    !signals.hostname.startsWith('www.')
  ) {
    add(`"${signals.hostname}" in:name,description,readme`, 'domain');
  }

  return queries.slice(0, maxQueries);
}
