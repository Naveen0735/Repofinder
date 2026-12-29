import test from 'node:test';
import assert from 'node:assert/strict';

import { createGitHubClient, buildSearchQueries, normalizeRepo } from '../lib/github.js';
import { extractSignals } from '../lib/extractSignals.js';

function makeResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
  });
}

test('createGitHubClient calls only official GitHub API and never leaks token', async () => {
  const seenRequests = [];
  const fakeToken = 'ghp_SUPERSECRET_TEST_TOKEN_DO_NOT_LEAK';
  const client = createGitHubClient({
    token: fakeToken,
    fetchFn: async (url, init) => {
      seenRequests.push({ url: String(url), headers: new Headers(init.headers) });
      return makeResponse(
        200,
        {
          full_name: 'vitejs/vite',
          name: 'vite',
          owner: { login: 'vitejs', type: 'Organization' },
          html_url: 'https://github.com/vitejs/vite',
          description: 'Next generation frontend tooling.',
          homepage: 'https://vite.dev',
          stargazers_count: 70000,
          license: { key: 'mit', spdx_id: 'MIT', name: 'MIT License' },
        },
        {
          'x-ratelimit-remaining': '4999',
          'x-ratelimit-limit': '5000',
          'x-ratelimit-reset': '1900000000',
        }
      );
    },
  });

  const repo = await client.getRepo('vitejs', 'vite');
  assert.equal(repo.fullName, 'vitejs/vite');
  assert.equal(seenRequests[0].url, 'https://api.github.com/repos/vitejs/vite');
  assert.equal(seenRequests[0].headers.get('accept'), 'application/vnd.github+json');
  assert.equal(seenRequests[0].headers.get('x-github-api-version'), '2022-11-28');
  assert.equal(seenRequests[0].headers.get('authorization'), `Bearer ${fakeToken}`);

  const serialized = JSON.stringify({ repo, rateLimit: client.getRateLimit(), hasToken: client.hasToken });
  assert.equal(serialized.includes(fakeToken), false);
});

test('createGitHubClient returns null on 404 and raises structured rate limit error on 429', async () => {
  const client = createGitHubClient({
    token: '',
    fetchFn: async (url) => {
      if (String(url).includes('/repos/missing/repo')) {
        return makeResponse(404, { message: 'Not Found' });
      }
      return makeResponse(
        429,
        { message: 'Rate limit exceeded' },
        { 'x-ratelimit-remaining': '0', 'retry-after': '42' }
      );
    },
  });

  const missing = await client.getRepo('missing', 'repo');
  assert.equal(missing, null);

  await assert.rejects(
    client.searchRepositories('vite'),
    (err) => err.code === 'GITHUB_RATE_LIMITED' && err.statusCode === 429 && err.retryAfterSeconds === 42
  );
});

test('normalizeRepo omits private repositories', () => {
  assert.equal(normalizeRepo({ full_name: 'org/secret', private: true }), null);
});

test('buildSearchQueries builds prioritized wider queries including hint, alias, and topic', () => {
  const signals = extractSignals(
    '<title>Express — Web Framework</title><meta name="description" content="Minimalist framework">',
    'https://expressjs.com/',
    'middleware'
  );
  const queries = buildSearchQueries(signals, { maxQueries: 5 });
  assert.ok(queries.length >= 4 && queries.length <= 5);
  assert.equal(queries[0].kind, 'hint');
  assert.ok(queries.some((q) => q.kind === 'domain' && q.q.includes('expressjs.com')));
  assert.ok(queries.some((q) => q.kind === 'brand' && q.sort === 'stars'));
  assert.ok(queries.some((q) => q.kind === 'topic'));
});

test('createGitHubClient searchUsers returns normalized logins', async () => {
  const client = createGitHubClient({
    token: '',
    fetchFn: async (url) => {
      assert.ok(String(url).startsWith('https://api.github.com/search/users?'));
      return makeResponse(200, {
        items: [{ login: 'vitejs', type: 'Organization' }],
      });
    },
  });
  const users = await client.searchUsers('vitejs');
  assert.deepEqual(users, [{ login: 'vitejs', type: 'Organization' }]);
});
