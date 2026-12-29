import { findPossibleRepos, RepoFinderError } from '../lib/findRepos.js';
import { SafeFetchError } from '../lib/safeFetch.js';

const MAX_BODY_BYTES = 16 * 1024;
const MAX_URL_LENGTH = 2048;
const DEFAULT_RATE_LIMIT_PER_MIN = 20;
const RATE_WINDOW_MS = 60_000;
const MAX_TRACKED_IPS = 1000;

/**
 * Extracts a client key for best-effort per-instance rate limiting.
 * @param {any} req
 * @returns {string}
 */
function getClientIp(req) {
  const fwd = req.headers?.['x-forwarded-for'] || req.headers?.['x-real-ip'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim().slice(0, 64);
  }
  return req.socket?.remoteAddress || 'unknown';
}

/**
 * Blocks obvious cross-site browser subresource embeds (e.g. <img src="/api/find?...">)
 * while permitting same-origin UI calls, direct browser navigations, and non-browser API clients.
 * @param {any} req
 * @returns {boolean}
 */
function isCrossSiteEmbed(req) {
  const site = String(req.headers?.['sec-fetch-site'] || '').toLowerCase();
  const dest = String(req.headers?.['sec-fetch-dest'] || '').toLowerCase();
  if (site === 'cross-site' && dest && dest !== 'document') {
    return true;
  }
  return false;
}

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  if (typeof res.setHeader === 'function') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body;
  }

  if (typeof req.body === 'string') {
    if (Buffer.byteLength(req.body, 'utf8') > MAX_BODY_BYTES) {
      throw new RepoFinderError('Request body too large.', 'BODY_TOO_LARGE', 413);
    }
    try {
      const parsed = JSON.parse(req.body);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Not an object');
      }
      return parsed;
    } catch {
      throw new RepoFinderError('Request body must be valid JSON.', 'INVALID_JSON', 400);
    }
  }

  if (Buffer.isBuffer(req.body)) {
    if (req.body.length > MAX_BODY_BYTES) {
      throw new RepoFinderError('Request body too large.', 'BODY_TOO_LARGE', 413);
    }
    try {
      const parsed = JSON.parse(req.body.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Not an object');
      }
      return parsed;
    } catch {
      throw new RepoFinderError('Request body must be valid JSON.', 'INVALID_JSON', 400);
    }
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new RepoFinderError('Request body too large.', 'BODY_TOO_LARGE', 413);
    }
    chunks.push(buf);
  }

  if (chunks.length === 0) {
    return {};
  }

  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Not an object');
    }
    return parsed;
  } catch {
    throw new RepoFinderError('Request body must be valid JSON.', 'INVALID_JSON', 400);
  }
}

async function extractParams(req) {
  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'GET') {
    const url = req.query && typeof req.query.url === 'string' ? req.query.url : '';
    const hint = req.query && typeof req.query.hint === 'string' ? req.query.hint : '';
    if (url || hint) {
      return { url, hint };
    }
    if (typeof req.url === 'string') {
      const parsed = new URL(req.url, 'http://localhost');
      return {
        url: parsed.searchParams.get('url') || '',
        hint: parsed.searchParams.get('hint') || '',
      };
    }
    return { url: '', hint: '' };
  }

  if (method === 'POST') {
    const body = await readJsonBody(req);
    return {
      url: typeof body.url === 'string' ? body.url : '',
      hint: typeof body.hint === 'string' ? body.hint : '',
    };
  }

  return { url: '', hint: '' };
}

export function createFindHandler(deps = {}) {
  const findFn = deps.findFn || findPossibleRepos;
  const maxPerMinute = deps.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT_PER_MIN;
  const buckets = new Map();

  function checkRateLimit(req) {
    if (!Number.isFinite(maxPerMinute) || maxPerMinute <= 0) {
      return { allowed: true, retryAfter: 0 };
    }
    const now = Date.now();
    // Periodically trim stale entries so the map stays bounded in memory
    if (buckets.size >= MAX_TRACKED_IPS) {
      for (const [key, entry] of buckets) {
        if (now >= entry.resetAt) buckets.delete(key);
      }
      if (buckets.size >= MAX_TRACKED_IPS) {
        buckets.clear();
      }
    }

    const ip = getClientIp(req);
    let bucket = buckets.get(ip);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + RATE_WINDOW_MS };
      buckets.set(ip, bucket);
    }

    bucket.count += 1;
    if (bucket.count > maxPerMinute) {
      return {
        allowed: false,
        retryAfter: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
      };
    }
    return { allowed: true, retryAfter: 0 };
  }

  return async function handler(req, res) {
    const method = String(req.method || 'GET').toUpperCase();

    if (method !== 'GET' && method !== 'POST') {
      if (typeof res.setHeader === 'function') {
        res.setHeader('Allow', 'GET, POST');
      }
      sendJson(res, 405, {
        error: 'Method not allowed. Use GET or POST.',
        code: 'METHOD_NOT_ALLOWED',
      });
      return;
    }

    if (isCrossSiteEmbed(req)) {
      sendJson(res, 403, {
        error: 'Cross-site embedded requests to this endpoint are not allowed.',
        code: 'CROSS_SITE_BLOCKED',
      });
      return;
    }

    const rate = checkRateLimit(req);
    if (!rate.allowed) {
      if (typeof res.setHeader === 'function') {
        res.setHeader('Retry-After', String(rate.retryAfter));
      }
      sendJson(res, 429, {
        error: 'Too many requests. Please wait a moment and try again.',
        code: 'RATE_LIMITED',
        meta: { retryAfterSeconds: rate.retryAfter },
      });
      return;
    }

    try {
      const { url: rawUrl, hint: rawHint } = await extractParams(req);
      if (!rawUrl || !rawUrl.trim()) {
        sendJson(res, 400, {
          error: 'Please provide a website URL (e.g. https://vite.dev).',
          code: 'MISSING_URL',
        });
        return;
      }

      const trimmedUrl = rawUrl.trim();
      if (trimmedUrl.length > MAX_URL_LENGTH) {
        sendJson(res, 400, {
          error: `URL is too long (maximum ${MAX_URL_LENGTH} characters).`,
          code: 'URL_TOO_LONG',
        });
        return;
      }

      const hint = rawHint ? rawHint.trim().slice(0, 120) : '';
      const result = hint
        ? await findFn(trimmedUrl, { hint })
        : await findFn(trimmedUrl);
      sendJson(res, 200, result);
    } catch (err) {
      if (err instanceof RepoFinderError) {
        if (err.statusCode === 429 && err.meta?.retryAfterSeconds && typeof res.setHeader === 'function') {
          res.setHeader('Retry-After', String(err.meta.retryAfterSeconds));
        }
        sendJson(res, err.statusCode, {
          error: err.message,
          code: err.code,
          ...(err.meta && Object.keys(err.meta).length > 0 ? { meta: err.meta } : {}),
        });
        return;
      }

      if (err instanceof SafeFetchError) {
        sendJson(res, err.statusCode, {
          error: err.message,
          code: err.code,
        });
        return;
      }

      sendJson(res, 500, {
        error: 'An unexpected error occurred while searching for possible matches.',
        code: 'INTERNAL_ERROR',
      });
    }
  };
}

export default createFindHandler();
