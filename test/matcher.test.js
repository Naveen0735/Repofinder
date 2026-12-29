import test from 'node:test';
import assert from 'node:assert/strict';

import { extractSignals } from '../lib/extractSignals.js';
import { formatLicense, rankMatches, scoreRepository } from '../lib/matcher.js';

function makeRepo(overrides = {}) {
  return {
    fullName: 'acme/widget',
    name: 'widget',
    owner: 'acme',
    ownerType: 'Organization',
    htmlUrl: 'https://github.com/acme/widget',
    description: 'Fast widget builder toolkit',
    homepage: 'https://widget.dev',
    topics: ['widget', 'toolkit'],
    language: 'TypeScript',
    stars: 1200,
    forks: 80,
    openIssues: 12,
    archived: false,
    isFork: false,
    defaultBranch: 'main',
    updatedAt: '2026-12-01T00:00:00Z',
    license: { key: 'mit', spdxId: 'MIT', name: 'MIT License' },
    ...overrides,
  };
}

test('formatLicense categorizes permissive, copyleft, custom, and missing licenses', () => {
  assert.deepEqual(formatLicense({ key: 'mit', spdxId: 'MIT', name: 'MIT License' }), {
    spdxId: 'MIT',
    label: 'MIT',
    kind: 'permissive',
  });
  assert.equal(formatLicense({ key: 'gpl-3.0', spdxId: 'GPL-3.0-only', name: 'GPL 3' }).kind, 'copyleft');
  assert.equal(formatLicense({ key: 'gpl-3.0', spdxId: 'GPL-3.0', name: 'GPL 3' }).kind, 'copyleft');
  assert.equal(formatLicense({ key: 'lgpl-3.0', spdxId: 'LGPL-3.0', name: 'LGPL 3' }).kind, 'copyleft');
  assert.equal(formatLicense({ key: 'other', spdxId: 'NOASSERTION', name: 'Other' }).kind, 'custom');
  assert.equal(formatLicense(null).label, 'No license listed');
  assert.equal(formatLicense(null).kind, 'none');
});

test('rankMatches deduplicates candidates, ranks stronger signals first, and filters weak noise', () => {
  const signals = extractSignals(
    `<title>Widget — Fast Builder</title>
     <meta name="description" content="Widget toolkit for modern builders">
     <a href="https://github.com/acme/widget">Repo</a>`,
    'https://widget.dev/'
  );

  const primary = makeRepo();
  const forkNoise = makeRepo({
    fullName: 'random/widget-fork',
    name: 'widget-fork',
    owner: 'random',
    homepage: '',
    stars: 2,
    isFork: true,
    topics: [],
    description: 'Personal copy',
  });
  const nameOnlyNoise = makeRepo({
    fullName: 'someone/widget',
    name: 'widget',
    owner: 'someone',
    homepage: '',
    topics: [],
    description: 'Completely unrelated homework',
    stars: 1,
  });
  const unrelated = makeRepo({
    fullName: 'other/banana-recipe',
    name: 'banana-recipe',
    owner: 'other',
    homepage: 'https://bananas.example.org',
    description: 'Tasty bread instructions',
    topics: ['cooking'],
    stars: 50000,
  });

  const ranked = rankMatches(
    [
      { repo: primary, directSources: ['page_link'] },
      { repo: primary, directSources: ['shields_badge'] }, // duplicate should merge
      { repo: forkNoise },
      { repo: nameOnlyNoise },
      { repo: unrelated },
    ],
    signals
  );

  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].fullName, 'acme/widget');
  assert.equal(ranked[0].matchLabel, 'possible match');
  assert.equal(ranked[0].confidence, 'high');
  assert.ok(ranked[0].score >= 80);

  // Ensure neutral wording — never claiming ownership or copying
  const text = JSON.stringify(ranked[0].reasons).toLowerCase();
  assert.equal(/\b(owns|owned|ownership|copied|copying|official source|definitely)\b/.test(text), false);
});

test('scoreRepository favors exact homepage host over apex-only match and down-ranks forks', () => {
  const signals = extractSignals('<title>Docs — Widget</title>', 'https://docs.widget.dev/intro');
  const exact = scoreRepository(makeRepo({ homepage: 'https://docs.widget.dev/intro' }), signals);
  const apex = scoreRepository(makeRepo({ homepage: 'https://widget.dev' }), signals);
  const fork = scoreRepository(makeRepo({ homepage: '', isFork: true, archived: true }), signals);

  assert.ok(exact.score > apex.score);
  assert.ok(apex.score > fork.score);
});

test('scoreRepository rewards domain search hits, brand aliases, and hydration/data references', () => {
  const signals = extractSignals('<title>Express</title>', 'https://expressjs.com/', 'middleware');
  const aliasRepo = makeRepo({
    fullName: 'expressjs/express',
    name: 'express',
    owner: 'expressjs',
    homepage: '',
    description: 'Fast minimalist web framework with middleware',
    topics: ['nodejs'],
    stars: 65000,
  });

  const scored = scoreRepository(aliasRepo, signals, {
    searchSources: ['domain', 'topic'],
    directSources: ['hydration_json'],
  });
  assert.equal(scored.confidence, 'high');
  assert.ok(scored.score >= 70);
  assert.ok(scored.reasons.some((r) => /expressjs\.com/i.test(r)));
  assert.ok(scored.reasons.some((r) => /JSON data/i.test(r)));
});
