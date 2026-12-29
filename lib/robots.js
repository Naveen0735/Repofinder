import { safeFetch, SafeFetchError, DEFAULT_USER_AGENT } from './safeFetch.js';

const BOT_TOKEN = 'repofinder';
const MAX_ROBOTS_BYTES = 512 * 1024; // RFC 9309 minimum recommended cap

/**
 * Strips UTF-8 BOM, inline comments, and normalizes line endings.
 * @param {string} text
 * @returns {Array<{ field: string, value: string }>}
 */
function parseRobotsLines(text) {
  const cleaned = String(text || '').replace(/^\uFEFF/, '');
  const directives = [];

  for (const rawLine of cleaned.split(/\r\n|\r|\n/)) {
    const hashIdx = rawLine.indexOf('#');
    const line = (hashIdx === -1 ? rawLine : rawLine.slice(0, hashIdx)).trim();
    if (!line) continue;

    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;

    const field = line.slice(0, colonIdx).trim().toLowerCase();
    const value = line.slice(colonIdx + 1).trim();
    directives.push({ field, value });
  }

  return directives;
}

/**
 * Parses robots.txt content into user-agent rule groups following RFC 9309.
 * @param {string} text
 * @returns {Array<{ agents: string[], rules: Array<{ type: 'allow' | 'disallow', pattern: string }> }>}
 */
export function parseRobotsTxt(text) {
  const directives = parseRobotsLines(text);
  const groups = [];
  /** @type {{ agents: string[], rules: Array<{ type: 'allow' | 'disallow', pattern: string }> } | null} */
  let current = null;
  let seenRuleInGroup = false;

  for (const { field, value } of directives) {
    if (field === 'user-agent') {
      const agent = value.toLowerCase();
      if (!agent) continue;
      if (!current || seenRuleInGroup) {
        current = { agents: [agent], rules: [] };
        groups.push(current);
        seenRuleInGroup = false;
      } else {
        current.agents.push(agent);
      }
      continue;
    }

    if ((field === 'allow' || field === 'disallow') && current) {
      seenRuleInGroup = true;
      // Per RFC 9309, an empty Disallow matches nothing.
      if (value === '') continue;
      current.rules.push({ type: field, pattern: value });
    }
  }

  return groups;
}

/**
 * Converts a robots.txt path pattern (supporting `*` and trailing `$`) into a RegExp.
 * @param {string} pattern
 * @returns {RegExp}
 */
/**
 * Matches a robots.txt path pattern against a normalized URL path in linear time
 * (no RegExp backtracking / ReDoS risk). Supports `*` wildcards and trailing `$`.
 * @param {string} pattern
 * @param {string} normalizedPath
 * @returns {boolean}
 */
function matchesRobotsPattern(pattern, normalizedPath) {
  let pat = pattern.startsWith('/') ? pattern : `/${pattern}`;
  const endAnchored = pat.endsWith('$');
  if (endAnchored) {
    pat = pat.slice(0, -1);
  }

  let pi = 0;
  let ti = 0;
  let starIdx = -1;
  let matchIdx = 0;
  const pLen = pat.length;
  const tLen = normalizedPath.length;

  while (ti < tLen) {
    if (pi < pLen && pat[pi] === normalizedPath[ti]) {
      pi += 1;
      ti += 1;
    } else if (pi < pLen && pat[pi] === '*') {
      starIdx = pi;
      matchIdx = ti;
      pi += 1;
    } else if (starIdx !== -1) {
      // Unanchored prefix match: once the entire pattern after the last '*' matched, stop early
      pi = starIdx + 1;
      matchIdx += 1;
      ti = matchIdx;
    } else {
      return false;
    }

    // If not end-anchored and we finished the entire pattern, it is a valid prefix match
    if (!endAnchored && pi === pLen) {
      return true;
    }
  }

  while (pi < pLen && pat[pi] === '*') {
    pi += 1;
  }

  if (pi !== pLen) {
    return false;
  }

  return true;
}

/**
 * Selects the best matching rule groups for a given user-agent token per RFC 9309.
 * Specific agent prefix matches take priority over wildcard `*`.
 * @param {Array<{ agents: string[], rules: Array<{ type: 'allow' | 'disallow', pattern: string }> }>} groups
 * @param {string} agentToken
 */
function selectMatchingRules(groups, agentToken) {
  const token = agentToken.toLowerCase();
  let bestSpecificLen = 0;
  let specificRules = [];
  let wildcardRules = [];

  for (const group of groups) {
    let groupBestLen = 0;
    let matchesWildcard = false;

    for (const agent of group.agents) {
      if (agent === '*') {
        matchesWildcard = true;
      } else if (token.startsWith(agent) && agent.length > groupBestLen) {
        groupBestLen = agent.length;
      }
    }

    if (groupBestLen > 0) {
      if (groupBestLen > bestSpecificLen) {
        bestSpecificLen = groupBestLen;
        specificRules = [...group.rules];
      } else if (groupBestLen === bestSpecificLen) {
        specificRules.push(...group.rules);
      }
    } else if (matchesWildcard) {
      wildcardRules.push(...group.rules);
    }
  }

  return bestSpecificLen > 0 ? specificRules : wildcardRules;
}

/**
 * Decides whether a URL path (+ search) is allowed under parsed robots.txt text.
 * Uses RFC 9309 longest-match priority; ties prefer Allow.
 * @param {string} robotsTxt
 * @param {string} pathWithQuery
 * @param {string} [agentToken='repofinder']
 * @returns {{ allowed: boolean, matchedRule: string | null }}
 */
export function isPathAllowedByRobots(robotsTxt, pathWithQuery, agentToken = BOT_TOKEN) {
  const groups = parseRobotsTxt(robotsTxt);
  const rules = selectMatchingRules(groups, agentToken);

  const normalizedPath = pathWithQuery && pathWithQuery.startsWith('/')
    ? pathWithQuery
    : `/${pathWithQuery || ''}`;

  let bestLength = -1;
  let bestType = 'allow';
  let matchedRule = null;

  for (const rule of rules) {
    if (!matchesRobotsPattern(rule.pattern, normalizedPath)) continue;

    // RFC 9309 uses the octet/pattern length for specificity (trailing $ counts as literal length)
    const length = rule.pattern.length;
    if (length > bestLength || (length === bestLength && rule.type === 'allow')) {
      bestLength = length;
      bestType = rule.type;
      matchedRule = `${rule.type === 'allow' ? 'Allow' : 'Disallow'}: ${rule.pattern}`;
    }
  }

  return {
    allowed: bestType !== 'disallow',
    matchedRule,
  };
}

/**
 * Fetches and checks robots.txt for the target URL origin using safeFetch.
 * Follows RFC 9309 status handling:
 * - 2xx: enforce parsed rules
 * - 404 / 410 / unreachable non-auth 4xx: allowed
 * - 401 / 403 / 5xx: fail cautiously (disallowed)
 *
 * @param {URL} targetUrl
 * @param {object} [options]
 * @param {typeof safeFetch} [options.fetchFn]
 * @param {string} [options.userAgent]
 * @param {Map<string, { status: string, body: string }>} [options.cache]
 * @returns {Promise<{ allowed: boolean, status: 'allowed' | 'disallowed' | 'not_found' | 'unreachable_allow' | 'unavailable_block', matchedRule: string | null, robotsUrl: string }>}
 */
export async function checkRobotsTxt(targetUrl, options = {}) {
  const fetchFn = options.fetchFn || safeFetch;
  const userAgent = options.userAgent || DEFAULT_USER_AGENT;
  const cache = options.cache;
  const robotsUrl = new URL('/robots.txt', targetUrl.origin).href;
  const pathWithQuery = `${targetUrl.pathname || '/'}${targetUrl.search || ''}`;

  let cached = cache?.get(targetUrl.origin);
  if (!cached) {
    try {
      const response = await fetchFn(robotsUrl, {
        userAgent,
        accept: 'text/plain,*/*;q=0.5',
        maxBytes: MAX_ROBOTS_BYTES,
        allowNonOk: true,
        timeoutMs: 5000,
      });

      if (response.status >= 200 && response.status < 300) {
        cached = { status: 'ok', body: response.body };
      } else if (response.status === 404 || response.status === 410) {
        cached = { status: 'not_found', body: '' };
      } else if (response.status === 401 || response.status === 403 || response.status >= 500) {
        cached = { status: 'unavailable_block', body: '' };
      } else {
        cached = { status: 'unreachable_allow', body: '' };
      }
    } catch (err) {
      // Never bypass SSRF blocks when fetching robots.txt
      if (err instanceof SafeFetchError && err.code === 'BLOCKED_ADDRESS') {
        throw err;
      }
      // If robots.txt times out or fails to resolve, fail cautiously for 5xx/timeout-like server issues
      if (err instanceof SafeFetchError && err.code === 'DNS_ERROR') {
        throw err;
      }
      cached = { status: 'unavailable_block', body: '' };
    }

    cache?.set(targetUrl.origin, cached);
  }

  if (cached.status === 'not_found') {
    return { allowed: true, status: 'not_found', matchedRule: null, robotsUrl };
  }
  if (cached.status === 'unreachable_allow') {
    return { allowed: true, status: 'unreachable_allow', matchedRule: null, robotsUrl };
  }
  if (cached.status === 'unavailable_block') {
    return { allowed: false, status: 'unavailable_block', matchedRule: null, robotsUrl };
  }

  const verdict = isPathAllowedByRobots(cached.body, pathWithQuery, BOT_TOKEN);
  return {
    allowed: verdict.allowed,
    status: verdict.allowed ? 'allowed' : 'disallowed',
    matchedRule: verdict.matchedRule,
    robotsUrl,
  };
}
