import test from 'node:test';
import assert from 'node:assert/strict';

import {
  analyzeDomain,
  deriveBrandAliases,
  parseGitHubReference,
  buildDomainOnlySignals,
  extractSignals,
} from '../lib/extractSignals.js';

test('analyzeDomain handles multi-part TLDs and GitHub Pages URLs', () => {
  const uk = analyzeDomain(new URL('https://docs.mytool.co.uk/guide'));
  assert.equal(uk.apexDomain, 'mytool.co.uk');
  assert.equal(uk.brandLabel, 'mytool');
  assert.equal(uk.githubPages, null);

  const pages = analyzeDomain(new URL('https://octocat.github.io/hello-world/docs/'));
  assert.deepEqual(pages.githubPages, { owner: 'octocat', repo: 'hello-world' });
  assert.equal(pages.brandLabel, 'hello-world');
});

test('parseGitHubReference normalizes repos, org URLs, and ignores reserved GitHub paths', () => {
  assert.deepEqual(
    parseGitHubReference('https://github.com/vitejs/vite/tree/main/packages', 'https://vite.dev'),
    { type: 'repo', owner: 'vitejs', repo: 'vite', fullName: 'vitejs/vite' }
  );
  assert.deepEqual(
    parseGitHubReference('https://github.com/honojs/hono.git', 'https://hono.dev'),
    { type: 'repo', owner: 'honojs', repo: 'hono', fullName: 'honojs/hono' }
  );
  assert.deepEqual(
    parseGitHubReference('https://github.com/orgs/vercel/repositories', 'https://vercel.com'),
    { type: 'owner', owner: 'vercel' }
  );
  assert.deepEqual(
    parseGitHubReference('https://github.com/vercel/repositories', 'https://vercel.com'),
    { type: 'owner', owner: 'vercel' }
  );
  assert.equal(parseGitHubReference('https://github.com/pricing', 'https://example.com'), null);
  assert.equal(parseGitHubReference('https://github.com/topics/react', 'https://example.com'), null);
  assert.equal(parseGitHubReference('https://github.com/features/copilot', 'https://example.com'), null);
});

test('extractSignals captures links, JSON-LD, badges, go-import, and ignores comments/scripts', () => {
  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <title>SparkDB — Embedded SQL Engine</title>
        <meta name="description" content="Fast SQLite-compatible embedded database &amp; CLI tool.">
        <meta name="generator" content="VitePress">
        <meta name="go-import" content="sparkdb.dev/core git https://github.com/sparkdb/core">
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@type": "SoftwareApplication",
            "name": "SparkDB",
            "sameAs": ["https://github.com/sparkdb/sparkdb", "https://twitter.com/sparkdb"]
          }
        </script>
        <script type="application/ld+json">{ invalid json }</script>
        <script>const fake = "https://github.com/evil/fake-in-script";</script>
      </head>
      <body>
        <!-- <a href="https://github.com/evil/commented-out">nope</a> -->
        <h1>SparkDB SQL Engine</h1>
        <a href="https://github.com/sparkdb/sparkdb">GitHub</a>
        <a href="https://github.com/sparkdb">Org</a>
        <a href="https://github.com/topics/database">Topics</a>
        <img src="https://img.shields.io/github/stars/sparkdb/cli.svg" alt="stars">
        <img src="https://img.shields.io/github/v/release/sparkdb/sdk" alt="release">
      </body>
    </html>
  `;

  const signals = extractSignals(html, 'https://docs.sparkdb.dev/');
  assert.equal(signals.apexDomain, 'sparkdb.dev');
  assert.equal(signals.siteName, 'SparkDB');
  assert.equal(signals.generator, 'VitePress');
  assert.equal(signals.description, 'Fast SQLite-compatible embedded database & CLI tool.');

  const repoNames = signals.directRepos.map((r) => r.fullName).sort();
  assert.deepEqual(repoNames, ['sparkdb/cli', 'sparkdb/core', 'sparkdb/sdk', 'sparkdb/sparkdb']);

  const mainRepo = signals.directRepos.find((r) => r.fullName === 'sparkdb/sparkdb');
  assert.ok(mainRepo.sources.includes('jsonld_sameas'));
  assert.ok(mainRepo.sources.includes('page_link'));

  assert.ok(signals.keywords.includes('sparkdb'));
  assert.ok(signals.keywords.includes('embedded'));
  assert.ok(!repoNames.includes('evil/fake-in-script'));
  assert.ok(!repoNames.includes('evil/commented-out'));
});

test('deriveBrandAliases strips common prefixes and suffixes sensibly', () => {
  assert.ok(deriveBrandAliases('getbootstrap').includes('bootstrap'));
  assert.ok(deriveBrandAliases('expressjs').includes('express'));
  assert.ok(deriveBrandAliases('tailwindcss').includes('tailwind'));
});

test('extractSignals detects hydration JSON, CDN asset refs, data-repo attributes, and hints', () => {
  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta name="application-name" content="AcmeKit">
        <meta name="twitter:site" content="@acmekit">
        <meta property="og:image" content="https://opengraph.githubassets.com/abc123/acme/og-repo">
        <script id="__NEXT_DATA__" type="application/json">
          {"props":{"repo":"https:\\/\\/github.com\\/acme\\/next-repo"}}
        </script>
      </head>
      <body>
        <div data-repo="acme/widget-ui"></div>
        <img src="https://raw.githubusercontent.com/acme/raw-assets/main/logo.svg" alt="logo">
        <script src="https://cdn.jsdelivr.net/gh/acme/cdn-pkg@1.0.0/dist/index.js"></script>
        <link rel="preload" as="image" href="https://cdn.jsdelivr.net/gh/acme/cdn-pkg@1.0.0/img.png">
      </body>
    </html>
  `;

  const signals = extractSignals(html, 'https://acmekit.dev/', 'ui components');
  const names = signals.directRepos.map((r) => r.fullName).sort();
  assert.deepEqual(names, ['acme/cdn-pkg', 'acme/next-repo', 'acme/og-repo', 'acme/raw-assets', 'acme/widget-ui']);
  assert.ok(signals.brandAliases.includes('acmekit'));
  assert.ok(signals.keywords.includes('components'));

  const domainOnly = buildDomainOnlySignals('https://getbootstrap.com/', 'css grid');
  assert.ok(domainOnly.brandAliases.includes('bootstrap'));
  assert.ok(domainOnly.keywords.includes('grid'));
});
