import { safeFetch, SafeFetchError, validateSafeUrl } from './safeFetch.js';
import { checkRobotsTxt } from './robots.js';
import { extractSignals, buildDomainOnlySignals, normalizeSlug } from './extractSignals.js';
import { createGitHubClient, buildSearchQueries, GitHubApiError } from './github.js';
import { rankMatches } from './matcher.js';

const MAX_DIRECT_LOOKUPS = 10;
const MAX_OWNER_LOOKUPS = 4;
const MAX_HINT_LENGTH = 120;

export class RepoFinderError extends Error {
  constructor(message, code, statusCode, meta = {}) {
    super(message);
    this.name = 'RepoFinderError';
    this.code = code;
    this.statusCode = statusCode;
    this.meta = meta;
  }
}

export function parseTargetUrl(rawInput) {
  return validateSafeUrl(rawInput);
}

/**
 * End-to-end RepoFinder workflow:
 * 1. Validate URL (safeFetch.validateSafeUrl) — SSRF/invalid hosts always fail immediately.
 * 2. Check robots.txt via safeFetch.
 * 3. If allowed, fetch target HTML via safeFetch (re-checking robots.txt on redirects).
 *    If robots.txt disallows or the site blocks automated reads, NEVER fetch/bypass the page —
 *    instead fall back to querying ONLY the official GitHub REST API using domain/hint signals.
 * 4. Gather broad candidates: direct repos, linked owner repos, multi-strategy repo searches,
 *    and optional GitHub account/org search when page links are missing.
 * 5. Rank possible matches with neutral reasons and license info.
 */
export async function findPossibleRepos(rawUrl, deps = {}) {
  const fetchPageFn = deps.fetchPageFn || safeFetch;
  const checkRobotsFn = deps.checkRobotsFn || checkRobotsTxt;
  const githubClient = deps.githubClient || createGitHubClient();
  const hint = typeof deps.hint === 'string' ? deps.hint.trim().slice(0, MAX_HINT_LENGTH) : '';

  const targetUrl = parseTargetUrl(rawUrl);
  const robotsCache = new Map();
  const warnings = [];
  let partial = false;
  let scanMode = 'full_page';
  let robotsStatus = 'allowed';
  let robotsAllowed = true;
  let robotsUrl = new URL('/robots.txt', targetUrl.origin).href;
  let signals;

  // 1. Check robots.txt before fetching target page
  let robotsResult;
  try {
    robotsResult = await checkRobotsFn(targetUrl, {
      fetchFn: fetchPageFn,
      cache: robotsCache,
    });
    robotsStatus = robotsResult.status;
    robotsAllowed = Boolean(robotsResult.allowed);
    robotsUrl = robotsResult.robotsUrl || robotsUrl;
  } catch (err) {
    // Never bypass SSRF / invalid-address blocks
    if (err instanceof SafeFetchError && err.code === 'BLOCKED_ADDRESS') {
      throw new RepoFinderError(err.message, err.code, err.statusCode);
    }
    robotsStatus = 'unavailable_block';
    robotsAllowed = false;
    warnings.push(
      'Could not verify robots.txt for this host, so RepoFinder skipped fetching the webpage and searched the official GitHub API by domain only.'
    );
    partial = true;
  }

  // 2. Fetch page HTML only when robots.txt allows it
  if (robotsAllowed) {
    try {
      const pageResponse = await fetchPageFn(targetUrl.href, {
        allowedContentTypes: ['text/html', 'application/xhtml+xml'],
        maxBytes: 1024 * 1024,
        timeoutMs: 8000,
        beforeRedirect: async (nextUrl) => {
          const hopRobots = await checkRobotsFn(nextUrl, {
            fetchFn: fetchPageFn,
            cache: robotsCache,
          });
          if (!hopRobots.allowed) {
            throw new SafeFetchError(
              'A redirect destination is disallowed by robots.txt.',
              'ROBOTS_DISALLOWED',
              403
            );
          }
        },
      });
      signals = extractSignals(pageResponse.body, pageResponse.url, hint);
    } catch (err) {
      if (err instanceof SafeFetchError && err.code === 'BLOCKED_ADDRESS') {
        throw new RepoFinderError(err.message, err.code, err.statusCode);
      }
      if (err instanceof SafeFetchError && err.code === 'ROBOTS_DISALLOWED') {
        robotsStatus = 'disallowed';
        robotsAllowed = false;
      }
      // Fall back safely to domain-only GitHub API discovery without bypassing the site block
      scanMode = 'domain_only';
      partial = true;
      const reasonText =
        err instanceof SafeFetchError && err.code === 'ROBOTS_DISALLOWED'
          ? 'A redirect destination is disallowed by robots.txt.'
          : err instanceof SafeFetchError
            ? err.message
            : 'The webpage could not be read.';
      warnings.push(
        `${reasonText} RepoFinder skipped reading the site HTML and searched the official GitHub API using the domain name${hint ? ' and your keywords' : ''}.`
      );
      signals = buildDomainOnlySignals(targetUrl.href, hint);
    }
  } else {
    scanMode = 'domain_only';
    partial = true;
    if (warnings.length === 0) {
      const detail =
        robotsStatus === 'disallowed'
          ? `This website's robots.txt disallows automated access to this path${robotsResult?.matchedRule ? ` (${robotsResult.matchedRule})` : ''}.`
          : 'Could not confirm permission from robots.txt (unavailable or access denied).';
      warnings.push(
        `${detail} RepoFinder respected robots.txt, skipped fetching the webpage, and searched the official GitHub API using the domain name${hint ? ' and your keywords' : ''}.`
      );
    }
    signals = buildDomainOnlySignals(targetUrl.href, hint);
  }

  // 3. Gather wide candidates from the official GitHub REST API
  const candidates = [];
  const queriesRun = [];
  let rateLimitedError = null;

  const recordIfRateLimit = (err) => {
    if (
      err instanceof GitHubApiError &&
      (err.code === 'GITHUB_RATE_LIMITED' || err.code === 'GITHUB_FORBIDDEN')
    ) {
      rateLimitedError = err;
      return true;
    }
    return false;
  };

  // 3a. Direct repository lookups (highest confidence signals)
  const prioritizedDirect = [...signals.directRepos]
    .sort((a, b) => b.sources.length - a.sources.length)
    .slice(0, MAX_DIRECT_LOOKUPS);

  if (prioritizedDirect.length > 0) {
    const directResults = await Promise.allSettled(
      prioritizedDirect.map(async (ref) => {
        const repo = await githubClient.getRepo(ref.owner, ref.repo);
        return repo ? { repo, directSources: ref.sources } : null;
      })
    );

    for (const outcome of directResults) {
      if (outcome.status === 'fulfilled' && outcome.value) {
        candidates.push(outcome.value);
      } else if (outcome.status === 'rejected') {
        recordIfRateLimit(outcome.reason);
      }
    }
  }

  // 3b. Linked GitHub owner/org repos (catches ecosystem repos & main repos when only org or docs repo is linked)
  if (!rateLimitedError && signals.githubOwners.length > 0 && candidates.length < 8) {
    const ownersToCheck = signals.githubOwners.slice(0, MAX_OWNER_LOOKUPS);
    const ownerResults = await Promise.allSettled(
      ownersToCheck.map(async (owner) => {
        const repos = await githubClient.getOwnerRepos(owner, 20);
        return repos.map((repo) => ({ repo, fromLinkedOwner: true }));
      })
    );

    for (const outcome of ownerResults) {
      if (outcome.status === 'fulfilled') {
        candidates.push(...outcome.value);
      } else if (outcome.status === 'rejected') {
        recordIfRateLimit(outcome.reason);
      }
    }
  }

  // 3c. Multi-strategy GitHub repository searches (domain, brand+stars, siteName, alias, topic, hint)
  const maxQueries = githubClient.hasToken ? 6 : 4;
  const searchQueries = buildSearchQueries(signals, { maxQueries });
  if (!rateLimitedError && searchQueries.length > 0) {
    for (const queryObj of searchQueries) {
      try {
        queriesRun.push(queryObj.q);
        const found = await githubClient.searchRepositories(queryObj.q, {
          perPage: 20,
          sort: queryObj.sort,
        });
        for (const repo of found) {
          candidates.push({ repo, searchSources: [queryObj.kind] });
        }
      } catch (err) {
        if (recordIfRateLimit(err)) {
          break;
        }
        if (err instanceof GitHubApiError) {
          warnings.push(err.message);
          partial = true;
        }
      }
    }
  }

  // 3d. GitHub user/org search fallback when no GitHub account was linked in HTML (or few candidates found)
  const shouldSearchUsers =
    !rateLimitedError &&
    typeof githubClient.searchUsers === 'function' &&
    signals.brandLabel &&
    signals.brandLabel.length >= 3 &&
    (signals.githubOwners.length === 0 || candidates.length < 10);

  if (shouldSearchUsers) {
    try {
      const targetSlugs = new Set(
        [signals.brandLabel, ...(signals.brandAliases || [])]
          .map(normalizeSlug)
          .filter((s) => s.length >= 3)
      );
      const users = await githubClient.searchUsers(signals.brandLabel, 3);
      const matchedUsers = users
        .filter((u) => {
          const loginSlug = normalizeSlug(u.login);
          return targetSlugs.has(loginSlug) || loginSlug.includes(normalizeSlug(signals.brandLabel));
        })
        .slice(0, 2);

      for (const user of matchedUsers) {
        if (signals.githubOwners.includes(user.login.toLowerCase())) continue;
        const repos = await githubClient.getOwnerRepos(user.login, 15);
        for (const repo of repos) {
          candidates.push({ repo, fromMatchedUser: true });
        }
      }
    } catch (err) {
      recordIfRateLimit(err);
    }
  }

  if (rateLimitedError) {
    if (candidates.length === 0) {
      throw new RepoFinderError(rateLimitedError.message, rateLimitedError.code, 429, {
        resetAt: rateLimitedError.resetAt,
        retryAfterSeconds: rateLimitedError.retryAfterSeconds,
      });
    }
    partial = true;
    warnings.push(
      'GitHub API rate limit was reached before all searches finished. Showing partial possible matches collected so far.'
    );
  }

  // 4. Score & rank possible matches
  const matches = rankMatches(candidates, signals);
  const rateLimit =
    typeof githubClient.getCoreRateLimit === 'function'
      ? githubClient.getCoreRateLimit()
      : githubClient.getRateLimit();
  const searchRateLimit = githubClient.getRateLimit();

  return {
    queryUrl: targetUrl.href,
    finalUrl: signals.finalUrl,
    scanMode,
    disclaimer:
      'All results are possible matches based on public page signals and the official GitHub API. RepoFinder does not claim ownership, authorship, or copying.',
    robots: {
      status: robotsStatus,
      allowed: robotsAllowed,
      robotsUrl,
    },
    site: {
      title: signals.title || null,
      siteName: signals.siteName || null,
      description: signals.description || null,
      hostname: signals.hostname,
      apexDomain: signals.apexDomain,
      generator: signals.generator || null,
      keywords: signals.keywords.slice(0, 10),
      userHint: signals.userHint || null,
      detectedGitHubLinks: signals.directRepos.map((r) => r.fullName).slice(0, 12),
      detectedGitHubOwners: signals.githubOwners.slice(0, 8),
      queriesRun,
      candidatesScanned: candidates.length,
    },
    matches,
    partial,
    warnings,
    rateLimit: {
      remaining: rateLimit.remaining ?? searchRateLimit.remaining,
      limit: rateLimit.limit ?? searchRateLimit.limit,
      resetAt: rateLimit.resetAt ?? searchRateLimit.resetAt,
      searchRemaining: searchRateLimit.remaining,
      authenticated: Boolean(githubClient.hasToken),
    },
  };
}
