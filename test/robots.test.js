import test from 'node:test';
import assert from 'node:assert/strict';

import { parseRobotsTxt, isPathAllowedByRobots, checkRobotsTxt } from '../lib/robots.js';
import { SafeFetchError } from '../lib/safeFetch.js';

test('parseRobotsTxt strips BOM, comments, and groups consecutive user-agents', () => {
  const txt = `\uFEFF# comment\nUser-agent: FooBot\nUser-agent: RepoFinder\nDisallow: /private/ # secret\nAllow: /private/public/\n`;
  const groups = parseRobotsTxt(txt);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].agents, ['foobot', 'repofinder']);
  assert.equal(groups[0].rules.length, 2);
});

test('isPathAllowedByRobots respects longest match, Allow tie-break, wildcards, and $', () => {
  const txt = `
User-agent: *
Disallow: /admin
Allow: /docs/
Disallow: /docs/*.pdf$
Allow: /admin/public
Disallow: /
Allow: /public$
`;

  assert.equal(isPathAllowedByRobots(txt, '/admin/panel').allowed, false);
  assert.equal(isPathAllowedByRobots(txt, '/admin/public').allowed, true);
  assert.equal(isPathAllowedByRobots(txt, '/docs/manual.pdf').allowed, false);
  assert.equal(isPathAllowedByRobots(txt, '/docs/manual.pdf?v=1').allowed, true);
  assert.equal(isPathAllowedByRobots(txt, '/public').allowed, true);
  assert.equal(isPathAllowedByRobots(txt, '/other').allowed, false);
});

test('isPathAllowedByRobots prefers specific RepoFinder group over wildcard', () => {
  const txt = `
User-agent: *
Disallow: /

User-agent: RepoFinder
Disallow: /secret
`;
  assert.equal(isPathAllowedByRobots(txt, '/').allowed, true);
  assert.equal(isPathAllowedByRobots(txt, '/secret/page').allowed, false);
});

test('isPathAllowedByRobots treats empty Disallow as allow all', () => {
  const txt = `User-agent: *\nDisallow:\n`;
  assert.equal(isPathAllowedByRobots(txt, '/anything').allowed, true);
});

test('checkRobotsTxt handles 200, 404, 403/500, caching, and rethrows SSRF blocks', async () => {
  let calls = 0;
  const cache = new Map();
  const url = new URL('https://example.com/docs');

  const okFetch = async () => {
    calls += 1;
    return { status: 200, body: 'User-agent: *\nDisallow: /private' };
  };

  const first = await checkRobotsTxt(url, { fetchFn: okFetch, cache });
  const second = await checkRobotsTxt(new URL('https://example.com/private/x'), { fetchFn: okFetch, cache });
  assert.equal(first.allowed, true);
  assert.equal(second.allowed, false);
  assert.equal(calls, 1);

  const notFound = await checkRobotsTxt(url, {
    fetchFn: async () => ({ status: 404, body: '' }),
  });
  assert.equal(notFound.allowed, true);
  assert.equal(notFound.status, 'not_found');

  const serverErr = await checkRobotsTxt(url, {
    fetchFn: async () => ({ status: 503, body: '' }),
  });
  assert.equal(serverErr.allowed, false);
  assert.equal(serverErr.status, 'unavailable_block');

  await assert.rejects(
    checkRobotsTxt(url, {
      fetchFn: async () => {
        throw new SafeFetchError('Blocked', 'BLOCKED_ADDRESS', 403);
      },
    }),
    { code: 'BLOCKED_ADDRESS' }
  );
});

test('isPathAllowedByRobots resists catastrophic backtracking (ReDoS) on wildcard-heavy rules', () => {
  const evilRule = `User-agent: *\nDisallow: /${'a*'.repeat(30)}b$\n`;
  const evilPath = `/${'a'.repeat(5000)}c`;
  const start = performance.now();
  const verdict = isPathAllowedByRobots(evilRule, evilPath);
  const elapsedMs = performance.now() - start;

  assert.equal(verdict.allowed, true);
  assert.ok(elapsedMs < 100, `Expected linear-time match, took ${elapsedMs}ms`);
});
