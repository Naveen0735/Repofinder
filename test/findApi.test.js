import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';

import { findPossibleRepos, RepoFinderError } from '../lib/findRepos.js';
import { GitHubApiError } from '../lib/github.js';
import { SafeFetchError } from '../lib/safeFetch.js';
import { createFindHandler } from '../api/find.js';

function createMockRes() {
  const headers = new Map();
  let body = '';
  return {
    statusCode: 200,
    setHeader(key, val) {
      headers.set(key.toLowerCase(), val);
    },
    getHeader(key) {
      return headers.get(key.toLowerCase());
    },
    end(chunk) {
      if (chunk) body += String(chunk);
    },
    getJson() {
      return JSON.parse(body);
    },
  };
}

test('findPossibleRepos respects robots.txt (never fetches disallowed page) and falls back to domain-only GitHub API search', async () => {
  let fetchedTargetHtml = false;
  const result = await findPossibleRepos('https://cooltool.dev/private', {
    fetchPageFn: async (url) => {
      if (String(url).endsWith('/robots.txt')) {
        return { status: 200, url, body: 'User-agent: *\nDisallow: /private', headers: {}, redirectChain: [] };
      }
      fetchedTargetHtml = true;
      throw new Error('Must NOT fetch disallowed target page');
    },
    githubClient: {
      hasToken: false,
      getRateLimit: () => ({ remaining: 9, limit: 10, resetAt: null }),
      getCoreRateLimit: () => ({ remaining: 59, limit: 60, resetAt: null }),
      getRepo: async () => null,
      getOwnerRepos: async () => [],
      searchUsers: async () => [],
      searchRepositories: async () => [
        {
          fullName: 'coolorg/cooltool',
          name: 'cooltool',
          owner: 'coolorg',
          ownerType: 'Organization',
          htmlUrl: 'https://github.com/coolorg/cooltool',
          description: 'CoolTool developer CLI',
          homepage: 'https://cooltool.dev',
          topics: ['cli'],
          language: 'Go',
          stars: 2400,
          forks: 120,
          openIssues: 9,
          archived: false,
          isFork: false,
          defaultBranch: 'main',
          updatedAt: '2026-12-20T00:00:00Z',
          license: { key: 'mit', spdxId: 'MIT', name: 'MIT License' },
        },
      ],
    },
  });

  assert.equal(fetchedTargetHtml, false);
  assert.equal(result.scanMode, 'domain_only');
  assert.equal(result.robots.allowed, false);
  assert.equal(result.robots.status, 'disallowed');
  assert.ok(result.warnings.length >= 1);
  assert.equal(result.matches[0].fullName, 'coolorg/cooltool');
  assert.equal(result.matches[0].matchLabel, 'possible match');
});

test('findPossibleRepos still hard-blocks SSRF private/loopback addresses with zero GitHub calls', async () => {
  let githubCalled = false;
  await assert.rejects(
    findPossibleRepos('https://internal.example/', {
      fetchPageFn: async () => {
        throw new SafeFetchError('Blocked', 'BLOCKED_ADDRESS', 403);
      },
      githubClient: {
        hasToken: false,
        getRateLimit: () => ({ remaining: 60, limit: 60, resetAt: null }),
        getRepo: async () => { githubCalled = true; return null; },
        getOwnerRepos: async () => { githubCalled = true; return []; },
        searchUsers: async () => { githubCalled = true; return []; },
        searchRepositories: async () => { githubCalled = true; return []; },
      },
    }),
    (err) => err instanceof RepoFinderError && err.code === 'BLOCKED_ADDRESS' && err.statusCode === 403
  );
  assert.equal(githubCalled, false);
});

test('findPossibleRepos preserves partial results on search rate limit and discovers orgs via searchUsers', async () => {
  const html = '<title>DemoTool</title><a href="https://github.com/demo/tool">GitHub</a>';
  const result = await findPossibleRepos('https://demotool.dev/', {
    fetchPageFn: async (url) => {
      if (String(url).endsWith('/robots.txt')) {
        return { status: 404, url, body: '', headers: {}, redirectChain: [] };
      }
      return { status: 200, url: 'https://demotool.dev/', body: html, headers: {}, redirectChain: [] };
    },
    githubClient: {
      hasToken: false,
      getRateLimit: () => ({ remaining: 0, limit: 10, resetAt: '2026-12-29T13:00:00Z' }),
      getCoreRateLimit: () => ({ remaining: 58, limit: 60, resetAt: '2026-12-29T13:00:00Z' }),
      getRepo: async () => ({
        fullName: 'demo/tool',
        name: 'tool',
        owner: 'demo',
        ownerType: 'Organization',
        htmlUrl: 'https://github.com/demo/tool',
        description: 'Demo developer utility',
        homepage: 'https://demotool.dev',
        topics: ['cli'],
        language: 'JavaScript',
        stars: 500,
        forks: 20,
        openIssues: 5,
        archived: false,
        isFork: false,
        defaultBranch: 'main',
        updatedAt: '2026-12-20T00:00:00Z',
        license: { key: 'mit', spdxId: 'MIT', name: 'MIT License' },
      }),
      getOwnerRepos: async () => [],
      searchUsers: async () => [],
      searchRepositories: async () => {
        throw new GitHubApiError('Rate limited', 'GITHUB_RATE_LIMITED', 429, { retryAfterSeconds: 60 });
      },
    },
  });

  assert.equal(result.partial, true);
  assert.equal(result.matches[0].fullName, 'demo/tool');
  assert.equal(result.matches[0].matchLabel, 'possible match');
  assert.match(result.disclaimer, /possible matches/i);

  // Also test searchUsers discovering an unlinked org when search returns empty
  const orgResult = await findPossibleRepos('https://spasite.dev/', {
    fetchPageFn: async (url) => {
      if (String(url).endsWith('/robots.txt')) {
        return { status: 404, url, body: '', headers: {}, redirectChain: [] };
      }
      return { status: 200, url: 'https://spasite.dev/', body: '<div id="root"></div>', headers: {}, redirectChain: [] };
    },
    githubClient: {
      hasToken: false,
      getRateLimit: () => ({ remaining: 6, limit: 10, resetAt: null }),
      getCoreRateLimit: () => ({ remaining: 58, limit: 60, resetAt: null }),
      getRepo: async () => null,
      searchRepositories: async () => [],
      searchUsers: async () => [{ login: 'spasite', type: 'Organization' }],
      getOwnerRepos: async (owner) => owner === 'spasite' ? [
        {
          fullName: 'spasite/web',
          name: 'web',
          owner: 'spasite',
          ownerType: 'Organization',
          htmlUrl: 'https://github.com/spasite/web',
          description: 'Frontend app',
          homepage: 'https://spasite.dev',
          topics: [],
          language: 'TypeScript',
          stars: 120,
          forks: 10,
          openIssues: 2,
          archived: false,
          isFork: false,
          defaultBranch: 'main',
          updatedAt: '2026-12-20T00:00:00Z',
          license: { key: 'mit', spdxId: 'MIT', name: 'MIT License' },
        },
      ] : [],
    },
  });
  assert.equal(orgResult.matches.length, 1);
  assert.equal(orgResult.matches[0].fullName, 'spasite/web');
});

test('api/find handler supports GET/POST with optional hint, rejects bad methods/input, and hides internal errors', async () => {
  let seenHint = null;
  const handler = createFindHandler({
    findFn: async (url, opts) => {
      seenHint = opts?.hint || null;
      if (url === 'https://boom.example') throw new Error('secret token ghp_123');
      if (url === 'https://limited.example') {
        throw new RepoFinderError('Rate limit hit', 'GITHUB_RATE_LIMITED', 429, { retryAfterSeconds: 30 });
      }
      return { queryUrl: url, matches: [], disclaimer: 'possible match' };
    },
  });

  // GET with hint
  const getRes = createMockRes();
  await handler({ method: 'GET', url: '/api/find?url=https%3A%2F%2Fvite.dev&hint=bundler' }, getRes);
  assert.equal(getRes.statusCode, 200);
  assert.equal(getRes.getJson().queryUrl, 'https://vite.dev');
  assert.equal(seenHint, 'bundler');
  assert.equal(getRes.getHeader('cache-control'), 'no-store');

  // POST raw stream success with hint
  const postReq = Readable.from([Buffer.from(JSON.stringify({ url: 'https://astro.build', hint: 'ssg' }))]);
  postReq.method = 'POST';
  const postRes = createMockRes();
  await handler(postReq, postRes);
  assert.equal(postRes.statusCode, 200);
  assert.equal(postRes.getJson().queryUrl, 'https://astro.build');
  assert.equal(seenHint, 'ssg');

  // Method not allowed
  const putRes = createMockRes();
  await handler({ method: 'PUT', url: '/api/find' }, putRes);
  assert.equal(putRes.statusCode, 405);
  assert.equal(putRes.getHeader('allow'), 'GET, POST');

  // Missing URL
  const missingRes = createMockRes();
  await handler({ method: 'GET', url: '/api/find' }, missingRes);
  assert.equal(missingRes.statusCode, 400);
  assert.equal(missingRes.getJson().code, 'MISSING_URL');

  // Rate limit Retry-After header
  const limitRes = createMockRes();
  await handler({ method: 'GET', url: '/api/find?url=https://limited.example' }, limitRes);
  assert.equal(limitRes.statusCode, 429);
  assert.equal(limitRes.getHeader('retry-after'), '30');

  // Unexpected error does not leak internal details or token
  const boomRes = createMockRes();
  await handler({ method: 'GET', url: '/api/find?url=https://boom.example' }, boomRes);
  assert.equal(boomRes.statusCode, 500);
  assert.equal(boomRes.getJson().code, 'INTERNAL_ERROR');
  assert.equal(JSON.stringify(boomRes.getJson()).includes('ghp_123'), false);
});

test('api/find enforces URL length cap, blocks cross-site embeds, and applies per-IP rate limiting', async () => {
  const handler = createFindHandler({
    rateLimitPerMinute: 2,
    findFn: async (url) => ({ queryUrl: url, matches: [] }),
  });

  // Oversized URL rejected cheaply
  const tooLong = `https://example.com/${'a'.repeat(2100)}`;
  const longRes = createMockRes();
  await handler(
    { method: 'GET', url: `/api/find?url=${encodeURIComponent(tooLong)}`, headers: { 'x-forwarded-for': '203.0.113.10' } },
    longRes
  );
  assert.equal(longRes.statusCode, 400);
  assert.equal(longRes.getJson().code, 'URL_TOO_LONG');

  // Cross-site subresource embed (e.g. <img>) blocked
  const embedRes = createMockRes();
  await handler(
    {
      method: 'GET',
      url: '/api/find?url=https://vite.dev',
      headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'image' },
    },
    embedRes
  );
  assert.equal(embedRes.statusCode, 403);
  assert.equal(embedRes.getJson().code, 'CROSS_SITE_BLOCKED');

  // Rate limit triggers on 3rd request from same IP within window
  const ipHeaders = { 'x-forwarded-for': '198.51.100.42' };
  const r1 = createMockRes();
  await handler({ method: 'GET', url: '/api/find?url=https://vite.dev', headers: ipHeaders }, r1);
  assert.equal(r1.statusCode, 200);

  const r2 = createMockRes();
  await handler({ method: 'GET', url: '/api/find?url=https://vite.dev', headers: ipHeaders }, r2);
  assert.equal(r2.statusCode, 200);

  const r3 = createMockRes();
  await handler({ method: 'GET', url: '/api/find?url=https://vite.dev', headers: ipHeaders }, r3);
  assert.equal(r3.statusCode, 429);
  assert.equal(r3.getJson().code, 'RATE_LIMITED');
  assert.ok(Number(r3.getHeader('retry-after')) >= 1);
});
