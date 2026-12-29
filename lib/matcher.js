import { normalizeSlug, tokenize } from './extractSignals.js';

const MIN_SCORE_THRESHOLD = 18;
const MAX_RESULTS = 24;

function parseHomepage(rawHomepage) {
  if (!rawHomepage || typeof rawHomepage !== 'string') return null;
  let candidate = rawHomepage.trim();
  if (!candidate) return null;
  if (!/^https?:\/\//i.test(candidate)) {
    candidate = `https://${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const hostname = parsed.hostname.toLowerCase().replace(/^www\./, '').replace(/\.+$/, '');
    const path = parsed.pathname.replace(/\/+$/, '').toLowerCase();
    return { hostname, path, full: `${hostname}${path}` };
  } catch {
    return null;
  }
}

export function formatLicense(license) {
  if (!license || (!license.spdxId && !license.name)) {
    return {
      spdxId: null,
      label: 'No license listed',
      kind: 'none',
    };
  }
  if (license.spdxId === 'NOASSERTION') {
    return {
      spdxId: 'NOASSERTION',
      label: 'Custom license (check repo)',
      kind: 'custom',
    };
  }
  const spdx = license.spdxId || license.name || 'Unknown';
  const permissive = new Set([
    'MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'BSD-3-Clause-Clear',
    'ISC', '0BSD', 'Unlicense', 'CC0-1.0', 'Zlib',
  ]);
  const copyleft = new Set([
    'GPL-2.0', 'GPL-2.0-only', 'GPL-2.0-or-later',
    'GPL-3.0', 'GPL-3.0-only', 'GPL-3.0-or-later',
    'AGPL-3.0', 'AGPL-3.0-only', 'AGPL-3.0-or-later',
    'LGPL-2.1', 'LGPL-2.1-only', 'LGPL-2.1-or-later',
    'LGPL-3.0', 'LGPL-3.0-only', 'LGPL-3.0-or-later',
    'MPL-2.0', 'EPL-1.0', 'EPL-2.0',
  ]);

  let kind = 'other';
  if (permissive.has(spdx)) kind = 'permissive';
  else if (copyleft.has(spdx)) kind = 'copyleft';

  return {
    spdxId: spdx,
    label: spdx,
    kind,
  };
}

export function getConfidenceLevel(score) {
  if (score >= 60) return 'high';
  if (score >= 34) return 'medium';
  return 'low';
}

function matchesApexDomain(repoHost, siteApex) {
  if (!repoHost || !siteApex) return false;
  return repoHost === siteApex || repoHost.endsWith(`.${siteApex}`);
}

export function scoreRepository(repo, signals, context = {}) {
  let score = 0;
  const reasons = [];
  const directSources = new Set(context.directSources || []);
  const searchSources = new Set(context.searchSources || []);

  // 1. Direct links / references discovered in public HTML / structured data / asset URLs
  let linkScore = 0;
  if (directSources.has('github_pages')) {
    linkScore = Math.max(linkScore, 42);
    reasons.push('Target URL matches a GitHub Pages address for this repository');
  }
  if (directSources.has('jsonld_sameas')) {
    linkScore = Math.max(linkScore, 40);
    reasons.push('Structured page metadata (JSON-LD sameAs) links to this repository');
  }
  if (directSources.has('go_import_meta')) {
    linkScore = Math.max(linkScore, 40);
    reasons.push('Page go-import metadata references this repository');
  }
  if (directSources.has('page_link')) {
    linkScore = Math.max(linkScore, 38);
    reasons.push('Page HTML includes a link pointing to this repository');
  }
  if (directSources.has('hydration_json')) {
    linkScore = Math.max(linkScore, 34);
    reasons.push('Embedded page JSON data references this repository');
  }
  if (directSources.has('data_attribute')) {
    linkScore = Math.max(linkScore, 32);
    reasons.push('Page HTML data attribute references this repository');
  }
  if (directSources.has('shields_badge')) {
    linkScore = Math.max(linkScore, 30);
    reasons.push('Page embeds a shields.io badge referencing this repository');
  }
  if (directSources.has('asset_reference')) {
    linkScore = Math.max(linkScore, 28);
    reasons.push('Page references a GitHub-hosted asset or CDN path for this repository');
  }
  score += linkScore;

  // 2. Repository homepage field matching the target website domain
  const siteHost = signals.hostname.replace(/^www\./, '');
  const siteApex = signals.apexDomain.replace(/^www\./, '');
  const sitePath = new URL(signals.finalUrl).pathname.replace(/\/+$/, '').toLowerCase();
  const repoHome = parseHomepage(repo.homepage);

  let homepageMatched = false;
  if (repoHome) {
    if (repoHome.hostname === siteHost) {
      homepageMatched = true;
      score += 38;
      if (repoHome.path && sitePath && (repoHome.path === sitePath || sitePath.startsWith(`${repoHome.path}/`))) {
        score += 6;
        reasons.push(`Repository homepage matches ${repoHome.hostname}${repoHome.path}`);
      } else {
        reasons.push(`Repository homepage matches host ${repoHome.hostname}`);
      }
    } else if (matchesApexDomain(repoHome.hostname, siteApex)) {
      homepageMatched = true;
      score += 26;
      reasons.push(`Repository homepage shares domain ${siteApex}`);
    }
  }

  // 3. GitHub search hit on the exact domain name (e.g. README mentions domain even without homepage field)
  if (searchSources.has('domain') && !homepageMatched) {
    score += 18;
    reasons.push(`GitHub search matched "${signals.apexDomain}" in repository metadata or README`);
  }

  // 4. Linked GitHub owner/org match (or discovered org match)
  const repoOwnerLower = repo.owner.toLowerCase();
  if (context.fromLinkedOwner || signals.githubOwners.includes(repoOwnerLower)) {
    score += 12;
    reasons.push(`Belongs to GitHub account "${repo.owner}" referenced on the page`);
  } else if (context.fromMatchedUser) {
    score += 8;
    reasons.push(`Belongs to GitHub account "${repo.owner}" discovered via account search`);
  }

  // 5. Name & owner similarity against brand candidates and derived aliases
  const primaryBrandSlugs = new Set(
    [signals.brandLabel, signals.siteName, ...(signals.brandCandidates || [])]
      .map(normalizeSlug)
      .filter((s) => s.length >= 2)
  );
  const aliasSlugs = new Set(
    (signals.brandAliases || [])
      .map(normalizeSlug)
      .filter((s) => s.length >= 3 && !primaryBrandSlugs.has(s))
  );

  const repoNameSlug = normalizeSlug(repo.name);
  const ownerSlug = normalizeSlug(repo.owner);

  let exactNameMatch = false;
  if (repoNameSlug && primaryBrandSlugs.has(repoNameSlug)) {
    exactNameMatch = true;
    score += 16;
    reasons.push(`Repository name closely matches "${signals.brandLabel || signals.siteName}"`);
  } else if (repoNameSlug && aliasSlugs.has(repoNameSlug)) {
    exactNameMatch = true;
    score += 15;
    reasons.push(`Repository name matches an alias of "${signals.brandLabel || signals.siteName}"`);
  } else if (
    repoNameSlug.length >= 3 &&
    [...primaryBrandSlugs, ...aliasSlugs].some(
      (b) => b.length >= 3 && (repoNameSlug.includes(b) || b.includes(repoNameSlug))
    )
  ) {
    score += 10;
    reasons.push(`Repository name contains a term similar to "${signals.brandLabel || signals.siteName}"`);
  }

  if (ownerSlug && (primaryBrandSlugs.has(ownerSlug) || aliasSlugs.has(ownerSlug)) && !exactNameMatch) {
    score += 10;
    reasons.push(`GitHub account name resembles "${signals.brandLabel || signals.siteName}"`);
  } else if (ownerSlug && (primaryBrandSlugs.has(ownerSlug) || aliasSlugs.has(ownerSlug)) && exactNameMatch) {
    score += 6;
  }

  // 6. Topic match against brand / alias
  const topicSlugs = new Set(repo.topics.map(normalizeSlug).filter(Boolean));
  const topicMatched = [...primaryBrandSlugs, ...aliasSlugs].find((slug) => slug.length >= 3 && topicSlugs.has(slug));
  if (topicMatched && searchSources.has('topic')) {
    score += 8;
    reasons.push(`Repository includes topic "${topicMatched}"`);
  }

  // 7. Description & topic token overlap with page keywords/title/description (never double-counting repo.name)
  const siteTokens = new Set([
    ...signals.keywords,
    ...tokenize(signals.siteName),
    ...tokenize(signals.title),
    ...tokenize(signals.description),
    ...tokenize(signals.userHint || ''),
  ]);
  const repoTokens = new Set([
    ...tokenize(repo.description),
    ...repo.topics.flatMap((t) => tokenize(t)),
  ]);

  const sharedTerms = [];
  for (const token of siteTokens) {
    if (token.length >= 3 && repoTokens.has(token)) {
      sharedTerms.push(token);
    }
  }

  if (sharedTerms.length > 0) {
    const overlapPoints = Math.min(16, sharedTerms.length * 4);
    score += overlapPoints;
    const preview = sharedTerms.slice(0, 4).join(', ');
    reasons.push(`Shared keywords in description/topics: ${preview}`);
  }

  // 8. Modest hint search bonus when user explicitly supplied search terms
  if (searchSources.has('hint')) {
    score += 8;
    reasons.push(`Matched custom search hint "${signals.userHint}"`);
  }

  // 9. Small prominence tie-in for well-adopted repos that already matched a real signal
  if (score >= 16 && repo.stars >= 1000 && !repo.isFork) {
    score += 4;
  } else if (score >= 16 && repo.stars >= 100 && !repo.isFork) {
    score += 2;
  }

  // 10. Quality adjustments (down-rank unlinked forks/archived repos)
  if (repo.isFork) {
    if (!linkScore && !homepageMatched) score -= 10;
    reasons.push('Repository is a fork');
  }
  if (repo.archived) {
    if (!linkScore && !homepageMatched) score -= 4;
    reasons.push('Repository is archived');
  }

  const boundedScore = Math.max(0, Math.min(100, Math.round(score)));
  const confidence = getConfidenceLevel(boundedScore);

  return {
    fullName: repo.fullName,
    name: repo.name,
    owner: repo.owner,
    htmlUrl: repo.htmlUrl,
    description: repo.description,
    homepage: repo.homepage || null,
    language: repo.language,
    topics: repo.topics.slice(0, 8),
    stars: repo.stars,
    forks: repo.forks,
    openIssues: repo.openIssues,
    archived: repo.archived,
    isFork: repo.isFork,
    updatedAt: repo.updatedAt,
    license: formatLicense(repo.license),
    score: boundedScore,
    confidence,
    matchLabel: 'possible match',
    reasons,
  };
}

export function rankMatches(candidates, signals, options = {}) {
  const minScore = options.minScore ?? MIN_SCORE_THRESHOLD;
  const limit = options.limit ?? MAX_RESULTS;

  const merged = new Map();

  for (const entry of candidates) {
    if (!entry?.repo?.fullName) continue;
    const key = entry.repo.fullName.toLowerCase();
    const existing = merged.get(key);
    if (existing) {
      for (const src of entry.directSources || []) existing.directSources.add(src);
      for (const src of entry.searchSources || []) existing.searchSources.add(src);
      existing.fromLinkedOwner = existing.fromLinkedOwner || Boolean(entry.fromLinkedOwner);
      existing.fromMatchedUser = existing.fromMatchedUser || Boolean(entry.fromMatchedUser);
    } else {
      merged.set(key, {
        repo: entry.repo,
        directSources: new Set(entry.directSources || []),
        searchSources: new Set(entry.searchSources || []),
        fromLinkedOwner: Boolean(entry.fromLinkedOwner),
        fromMatchedUser: Boolean(entry.fromMatchedUser),
      });
    }
  }

  return [...merged.values()]
    .map((item) =>
      scoreRepository(item.repo, signals, {
        directSources: [...item.directSources],
        searchSources: [...item.searchSources],
        fromLinkedOwner: item.fromLinkedOwner,
        fromMatchedUser: item.fromMatchedUser,
      })
    )
    .filter((scored) => scored.score >= minScore && scored.reasons.length > 0)
    .sort((a, b) => b.score - a.score || b.stars - a.stars || a.fullName.localeCompare(b.fullName))
    .slice(0, limit);
}
