const MULTI_PART_TLDS = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk',
  'com.au', 'net.au', 'org.au', 'edu.au',
  'co.nz', 'co.jp', 'ne.jp', 'or.jp',
  'co.in', 'net.in', 'org.in', 'ac.in',
  'com.br', 'org.br', 'co.za', 'com.mx',
  'com.sg', 'com.hk', 'co.kr', 'com.tr',
  'eu.org', 'github.io', 'gitlab.io', 'vercel.app', 'netlify.app', 'pages.dev', 'web.app',
  'js.org', 'is-a.dev', 'readthedocs.io',
]);

const GENERIC_SUBDOMAINS = new Set([
  'www', 'docs', 'doc', 'api', 'app', 'apps', 'web', 'blog', 'dev', 'beta',
  'alpha', 'staging', 'stage', 'demo', 'playground', 'try', 'learn', 'guide',
  'guides', 'help', 'support', 'status', 'm', 'mobile', 'en', 'news', 'home',
  'get', 'go', 'use', 'my', 'portal', 'studio', 'cloud', 'hub',
]);

const GITHUB_RESERVED_OWNERS = new Set([
  'about', 'account', 'apps', 'blog', 'business', 'categories', 'codespaces',
  'collections', 'contact', 'copilot', 'customer-stories', 'dashboard', 'developer',
  'education', 'enterprise', 'events', 'explore', 'features', 'gist', 'git-guides',
  'github-copilot', 'issues', 'join', 'login', 'logout', 'marketplace', 'new',
  'nonprofit', 'notifications', 'open-source', 'organizations', 'orgs', 'pricing',
  'pulls', 'readme', 'releases', 'search', 'security', 'sessions', 'settings',
  'signup', 'site', 'solutions', 'sponsors', 'stars', 'team', 'topics', 'trending',
  'trust-center', 'users', 'watching', 'wiki', 'advisories', 'sponsors',
]);

const GITHUB_NON_REPO_PATHS = new Set([
  'followers', 'following', 'packages', 'people', 'projects', 'repositories',
  'sponsors', 'stars', 'tab', 'teams', 'achievements',
]);

const BRAND_PREFIXES = ['get', 'use', 'try', 'go', 'my', 'hey', 'meet', 'join'];
const BRAND_SUFFIXES = ['js', 'ts', 'py', 'rs', 'go', 'css', 'ui', 'hq', 'app', 'dev', 'io', 'db', 'orm', 'sdk', 'cli', 'api', 'kit', 'hub', 'lab', 'labs'];

export const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'build', 'by', 'can', 'cloud',
  'code', 'com', 'data', 'dev', 'developer', 'developers', 'docs', 'documentation',
  'easy', 'fast', 'for', 'free', 'from', 'get', 'github', 'guide', 'help', 'home',
  'how', 'http', 'https', 'in', 'into', 'io', 'is', 'it', 'its', 'just', 'like',
  'made', 'make', 'modern', 'more', 'new', 'next', 'not', 'of', 'official', 'on',
  'one', 'online', 'open', 'or', 'our', 'page', 'platform', 'powered', 'project',
  'projects', 'read', 'run', 'simple', 'site', 'software', 'source', 'start',
  'that', 'the', 'their', 'this', 'to', 'tool', 'tools', 'use', 'using', 'via',
  'web', 'website', 'welcome', 'what', 'with', 'work', 'world', 'www', 'you', 'your',
]);

export function decodeHtmlEntities(input) {
  if (!input) return '';
  return String(input)
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&middot;/gi, '·')
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function stripTags(html) {
  return decodeHtmlEntities(String(html || '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function parseAttributes(attrString) {
  const attrs = {};
  const attrRegex = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = attrRegex.exec(attrString)) !== null) {
    const key = match[1].toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[key] = decodeHtmlEntities(val).trim();
  }
  return attrs;
}

export function tokenize(input) {
  if (!input) return [];
  const expanded = String(input)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase();
  const rawTokens = expanded.match(/[a-z0-9]+/g) || [];
  return rawTokens.filter((token) => token.length >= 2 && !STOPWORDS.has(token));
}

export function normalizeSlug(input) {
  return String(input || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Derives reasonable brand aliases from a label (e.g. "expressjs" -> ["expressjs", "express"],
 * "tailwindcss" -> ["tailwindcss", "tailwind"], "getbootstrap" -> ["getbootstrap", "bootstrap"]).
 * @param {string} rawLabel
 * @returns {string[]}
 */
export function deriveBrandAliases(rawLabel) {
  const clean = String(rawLabel || '').trim().toLowerCase();
  if (clean.length < 2) return [];
  const aliases = new Set([clean]);
  const slug = normalizeSlug(clean);
  if (slug.length >= 2) aliases.add(slug);

  for (const prefix of BRAND_PREFIXES) {
    if (slug.startsWith(prefix) && slug.length - prefix.length >= 4) {
      aliases.add(slug.slice(prefix.length));
    }
  }
  for (const suffix of BRAND_SUFFIXES) {
    if (slug.endsWith(suffix) && slug.length - suffix.length >= 3) {
      aliases.add(slug.slice(0, slug.length - suffix.length));
    }
  }

  return [...aliases];
}

export function analyzeDomain(url) {
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  const parts = hostname.split('.').filter(Boolean);

  let githubPages = null;
  if (parts.length === 3 && parts[1] === 'github' && parts[2] === 'io') {
    const owner = parts[0];
    if (!GITHUB_RESERVED_OWNERS.has(owner)) {
      const pathParts = url.pathname.split('/').filter(Boolean);
      const repoCandidate = pathParts[0] ? pathParts[0].replace(/\.git$/i, '') : null;
      const validRepo = repoCandidate && /^[a-zA-Z0-9._-]+$/.test(repoCandidate) ? repoCandidate : null;
      githubPages = { owner, repo: validRepo };
    }
  }

  let apexDomain = hostname;
  let brandLabel = parts[0] || hostname;
  let subdomainLabel = '';

  if (parts.length >= 3) {
    const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
    if (MULTI_PART_TLDS.has(lastTwo) && parts.length >= 3) {
      apexDomain = `${parts[parts.length - 3]}.${lastTwo}`;
      brandLabel = parts[parts.length - 3];
      const subParts = parts.slice(0, parts.length - 3).filter((p) => !GENERIC_SUBDOMAINS.has(p));
      subdomainLabel = subParts.join(' ');
    } else {
      apexDomain = lastTwo;
      brandLabel = parts[parts.length - 2];
      const subParts = parts.slice(0, parts.length - 2).filter((p) => !GENERIC_SUBDOMAINS.has(p));
      subdomainLabel = subParts.join(' ');
    }
  } else if (parts.length === 2) {
    apexDomain = hostname;
    brandLabel = parts[0];
  }

  const brandCandidates = new Set();
  const brandAliases = new Set();

  const addBrand = (val, includeAliases = true) => {
    const clean = String(val || '').trim().toLowerCase();
    if (!clean || clean.length < 2 || GENERIC_SUBDOMAINS.has(clean)) return;
    brandCandidates.add(clean);
    if (includeAliases) {
      for (const alias of deriveBrandAliases(clean)) {
        brandAliases.add(alias);
      }
    }
  };

  if (githubPages) {
    if (githubPages.repo) addBrand(githubPages.repo);
    addBrand(githubPages.owner);
  } else {
    addBrand(brandLabel);
    if (subdomainLabel) addBrand(subdomainLabel);
  }

  return {
    hostname,
    apexDomain,
    brandLabel: githubPages?.repo || brandLabel,
    brandCandidates: [...brandCandidates],
    brandAliases: [...brandAliases],
    githubPages,
  };
}

export function parseGitHubReference(rawUrl, baseUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  let parsed;
  try {
    parsed = new URL(rawUrl, baseUrl);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') return null;

  const segments = parsed.pathname
    .split('/')
    .map((s) => {
      try {
        return decodeURIComponent(s).trim();
      } catch {
        return s.trim();
      }
    })
    .filter(Boolean);

  if (segments.length === 0) return null;

  const owner = segments[0];
  const ownerLower = owner.toLowerCase();

  if (ownerLower === 'orgs' && segments.length >= 2) {
    const orgName = segments[1];
    if (!GITHUB_RESERVED_OWNERS.has(orgName.toLowerCase()) && /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/.test(orgName)) {
      return { type: 'owner', owner: orgName };
    }
    return null;
  }

  if (GITHUB_RESERVED_OWNERS.has(ownerLower)) return null;
  if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/.test(owner)) return null;

  if (segments.length === 1) {
    return { type: 'owner', owner };
  }

  const rawRepo = segments[1].replace(/\.git$/i, '');
  const repoLower = rawRepo.toLowerCase();
  if (GITHUB_NON_REPO_PATHS.has(repoLower)) {
    return { type: 'owner', owner };
  }
  if (!/^[a-zA-Z0-9._-]{1,100}$/.test(rawRepo) || rawRepo === '.' || rawRepo === '..') {
    return { type: 'owner', owner };
  }

  return {
    type: 'repo',
    owner,
    repo: rawRepo,
    fullName: `${owner}/${rawRepo}`,
  };
}

/**
 * Extracts GitHub owner/repo references from auxiliary public CDN/badge/asset URLs:
 * - img.shields.io/github/<metric>/<owner>/<repo>
 * - raw.githubusercontent.com/<owner>/<repo>/...
 * - cdn.jsdelivr.net/gh/<owner>/<repo>...
 * - opengraph.githubassets.com/<hash>/<owner>/<repo>
 */
function parseAuxiliaryGitHubAsset(rawSrc, baseUrl) {
  if (!rawSrc) return null;
  let parsed;
  try {
    parsed = new URL(rawSrc, baseUrl);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const parts = parsed.pathname.split('/').filter(Boolean);

  let owner;
  let repo;
  let source = 'shields_badge';

  if (host.endsWith('shields.io') && parts[0]?.toLowerCase() === 'github') {
    const singleMetric = new Set([
      'stars', 'forks', 'issues', 'issues-pr', 'license', 'watchers',
      'contributors', 'last-commit', 'repo-size', 'tag', 'commit-activity', 'downloads',
    ]);
    if (singleMetric.has(parts[1]?.toLowerCase()) && parts.length >= 4) {
      owner = parts[2];
      repo = parts[3];
    } else if (
      (parts[1]?.toLowerCase() === 'v' || parts[1]?.toLowerCase() === 'actions') &&
      parts.length >= 5
    ) {
      owner = parts[3];
      repo = parts[4];
    } else {
      return null;
    }
  } else if (host === 'raw.githubusercontent.com' && parts.length >= 3) {
    owner = parts[0];
    repo = parts[1];
    source = 'asset_reference';
  } else if (host === 'cdn.jsdelivr.net' && parts[0] === 'gh' && parts.length >= 3) {
    owner = parts[1];
    repo = parts[2].split('@')[0];
    source = 'asset_reference';
  } else if (host === 'opengraph.githubassets.com' && parts.length >= 3) {
    owner = parts[1];
    repo = parts[2];
    source = 'asset_reference';
  } else {
    return null;
  }

  repo = String(repo || '').replace(/\.(svg|png|json)$/i, '').replace(/\.git$/i, '');
  if (
    !owner ||
    !repo ||
    GITHUB_RESERVED_OWNERS.has(owner.toLowerCase()) ||
    !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/.test(owner) ||
    !/^[a-zA-Z0-9._-]{1,100}$/.test(repo)
  ) {
    return null;
  }

  return { owner, repo, fullName: `${owner}/${repo}`, source };
}

function walkJsonLd(node, acc) {
  if (!node) return;
  if (Array.isArray(node)) {
    for (const item of node) walkJsonLd(item, acc);
    return;
  }
  if (typeof node !== 'object') return;

  const obj = node;
  if (typeof obj.name === 'string' && obj.name.trim()) acc.names.add(obj.name.trim());
  if (typeof obj.alternateName === 'string' && obj.alternateName.trim()) acc.names.add(obj.alternateName.trim());
  if (typeof obj.description === 'string' && obj.description.trim()) acc.descriptions.add(obj.description.trim());

  if (typeof obj.sameAs === 'string') {
    acc.sameAs.add(obj.sameAs.trim());
  } else if (Array.isArray(obj.sameAs)) {
    for (const entry of obj.sameAs) {
      if (typeof entry === 'string') acc.sameAs.add(entry.trim());
    }
  }

  if (typeof obj.codeRepository === 'string' && obj.codeRepository.trim()) {
    acc.sameAs.add(obj.codeRepository.trim());
  }

  if (obj['@graph']) walkJsonLd(obj['@graph'], acc);
  if (obj.publisher) walkJsonLd(obj.publisher, acc);
  if (obj.author) walkJsonLd(obj.author, acc);
  if (obj.mainEntity) walkJsonLd(obj.mainEntity, acc);
}

/**
 * Extracts explicit GitHub URLs embedded inside hydration JSON script tags
 * (e.g., Next.js __NEXT_DATA__, Nuxt/Remix/Astro JSON scripts).
 * Ordinary inline JS <script> blocks are intentionally ignored.
 */
function extractRefsFromJsonScript(jsonText, baseUrl, addRepo, githubOwners) {
  let text = String(jsonText || '');
  if (text.length > 250_000) return; // safety cap
  // Unescape JSON-escaped forward slashes (e.g. https:\/\/github.com\/org\/repo)
  text = text.replace(/\\\//g, '/');

  const urlRegex = /https?:\/\/(?:www\.)?github\.com\/[a-zA-Z0-9._-]{1,40}(?:\/[a-zA-Z0-9._-]{1,100})?/gi;
  let match;
  let found = 0;
  while ((match = urlRegex.exec(text)) !== null && found < 15) {
    const ref = parseGitHubReference(match[0], baseUrl);
    if (ref?.type === 'repo') {
      addRepo(ref.owner, ref.repo, 'hydration_json');
      found += 1;
    } else if (ref?.type === 'owner') {
      githubOwners.add(ref.owner.toLowerCase());
      found += 1;
    }
  }
}

/**
 * Builds domain-only signals when the target webpage itself was not fetched
 * (for example, when robots.txt disallows fetching the webpage or the site blocks automated reads).
 */
export function buildDomainOnlySignals(finalUrlString, hint = '') {
  const finalUrl = new URL(finalUrlString);
  const domain = analyzeDomain(finalUrl);
  const directRepos = [];
  const githubOwners = [];

  if (domain.githubPages?.repo) {
    directRepos.push({
      owner: domain.githubPages.owner,
      repo: domain.githubPages.repo,
      fullName: `${domain.githubPages.owner}/${domain.githubPages.repo}`,
      sources: ['github_pages'],
    });
    githubOwners.push(domain.githubPages.owner.toLowerCase());
  } else if (domain.githubPages?.owner) {
    githubOwners.push(domain.githubPages.owner.toLowerCase());
  }

  const hintTokens = tokenize(hint);
  const keywords = [...new Set([...tokenize(domain.brandLabel), ...hintTokens])].slice(0, 12);

  return {
    finalUrl: finalUrl.href,
    canonicalUrl: '',
    hostname: domain.hostname,
    apexDomain: domain.apexDomain,
    brandLabel: domain.brandLabel,
    brandCandidates: domain.brandCandidates,
    brandAliases: domain.brandAliases,
    githubPages: domain.githubPages,
    title: '',
    siteName: domain.brandLabel,
    description: '',
    generator: '',
    author: '',
    twitterHandle: '',
    headings: [],
    keywords,
    userHint: String(hint || '').trim(),
    directRepos,
    githubOwners,
  };
}

export function extractSignals(html, finalUrlString, hint = '') {
  const finalUrl = new URL(finalUrlString);
  const domain = analyzeDomain(finalUrl);
  const source = String(html || '');

  const directRepos = new Map();
  const githubOwners = new Set();

  const addRepo = (owner, repo, reasonSource) => {
    const key = `${owner}/${repo}`.toLowerCase();
    const existing = directRepos.get(key);
    if (existing) {
      existing.sources.add(reasonSource);
    } else {
      directRepos.set(key, {
        owner,
        repo,
        fullName: `${owner}/${repo}`,
        sources: new Set([reasonSource]),
      });
    }
    githubOwners.add(owner.toLowerCase());
  };

  if (domain.githubPages?.repo) {
    addRepo(domain.githubPages.owner, domain.githubPages.repo, 'github_pages');
  } else if (domain.githubPages?.owner) {
    githubOwners.add(domain.githubPages.owner.toLowerCase());
  }

  // 1. JSON-LD structured data
  const jsonLdAcc = {
    names: new Set(),
    descriptions: new Set(),
    sameAs: new Set(),
  };
  const jsonLdRegex = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let jsonMatch;
  while ((jsonMatch = jsonLdRegex.exec(source)) !== null) {
    try {
      const parsed = JSON.parse(jsonMatch[1].trim());
      walkJsonLd(parsed, jsonLdAcc);
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  }

  for (const refUrl of jsonLdAcc.sameAs) {
    const ref = parseGitHubReference(refUrl, finalUrl.href);
    if (ref?.type === 'repo') {
      addRepo(ref.owner, ref.repo, 'jsonld_sameas');
    } else if (ref?.type === 'owner') {
      githubOwners.add(ref.owner.toLowerCase());
    }
  }

  // 2. Hydration JSON scripts (__NEXT_DATA__ and application/json blocks only, never executable JS)
  const hydrationRegex = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let scriptMatch;
  while ((scriptMatch = hydrationRegex.exec(source)) !== null) {
    const attrs = parseAttributes(scriptMatch[1]);
    const type = (attrs.type || '').toLowerCase();
    const id = (attrs.id || '').toLowerCase();
    if (type === 'application/json' || id === '__next_data__') {
      extractRefsFromJsonScript(scriptMatch[2], finalUrl.href, addRepo, githubOwners);
    }
  }

  // 3. Remove comments, scripts, and styles before tag extraction
  const sanitized = source
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');

  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(sanitized);
  const title = titleMatch ? stripTags(titleMatch[1]).slice(0, 200) : '';

  let description = '';
  let siteName = '';
  let ogTitle = '';
  let ogDescription = '';
  let appName = '';
  let generator = '';
  let author = '';
  let twitterHandle = '';
  let canonicalUrl = '';
  const metaKeywords = [];

  const metaRegex = /<meta\b([^>]*)>/gi;
  let metaMatch;
  while ((metaMatch = metaRegex.exec(sanitized)) !== null) {
    const attrs = parseAttributes(metaMatch[1]);
    const name = (attrs.name || attrs.property || '').toLowerCase();
    const content = attrs.content || '';
    if (!content) continue;

    if (name === 'description' && !description) description = content.slice(0, 400);
    else if (name === 'og:description' && !ogDescription) ogDescription = content.slice(0, 400);
    else if (name === 'og:site_name' && !siteName) siteName = content.slice(0, 120);
    else if (name === 'og:title' && !ogTitle) ogTitle = content.slice(0, 200);
    else if ((name === 'application-name' || name === 'apple-mobile-web-app-title') && !appName) {
      appName = content.slice(0, 100);
    } else if (name === 'generator' && !generator) generator = content.slice(0, 100);
    else if (name === 'author' && !author) author = content.slice(0, 120);
    else if ((name === 'twitter:site' || name === 'twitter:creator') && !twitterHandle) {
      twitterHandle = content.replace(/^@/, '').trim().slice(0, 60);
    } else if (name === 'keywords') {
      metaKeywords.push(
        ...content
          .split(',')
          .map((k) => k.trim())
          .filter((k) => k.length >= 2)
      );
    } else if (name === 'go-import') {
      const parts = content.split(/\s+/);
      if (parts.length >= 3) {
        const ref = parseGitHubReference(parts[2], finalUrl.href);
        if (ref?.type === 'repo') {
          addRepo(ref.owner, ref.repo, 'go_import_meta');
        }
      }
    } else if (name === 'og:image' || name === 'twitter:image') {
      const assetRef = parseAuxiliaryGitHubAsset(content, finalUrl.href);
      if (assetRef) addRepo(assetRef.owner, assetRef.repo, assetRef.source);
    }
  }

  // 4. <link> tags
  const linkRegex = /<link\b([^>]*)>/gi;
  let linkMatch;
  while ((linkMatch = linkRegex.exec(sanitized)) !== null) {
    const attrs = parseAttributes(linkMatch[1]);
    const rel = (attrs.rel || '').toLowerCase();
    const href = attrs.href || '';
    if (!href) continue;

    if (rel === 'canonical' && !canonicalUrl) {
      canonicalUrl = href;
    } else {
      const ref = parseGitHubReference(href, finalUrl.href);
      if (ref?.type === 'repo') {
        addRepo(ref.owner, ref.repo, 'page_link');
      } else if (ref?.type === 'owner') {
        githubOwners.add(ref.owner.toLowerCase());
      } else {
        const assetRef = parseAuxiliaryGitHubAsset(href, finalUrl.href);
        if (assetRef) addRepo(assetRef.owner, assetRef.repo, assetRef.source);
      }
    }
  }

  // 5. <a href="..."> links (including *.github.io links)
  const anchorRegex = /<a\b([^>]*)>/gi;
  let anchorMatch;
  while ((anchorMatch = anchorRegex.exec(sanitized)) !== null) {
    const attrs = parseAttributes(anchorMatch[1]);
    const href = attrs.href || '';
    if (!href) continue;

    const ref = parseGitHubReference(href, finalUrl.href);
    if (ref?.type === 'repo') {
      addRepo(ref.owner, ref.repo, 'page_link');
    } else if (ref?.type === 'owner') {
      githubOwners.add(ref.owner.toLowerCase());
    }
  }

  // 6. <img src="..."> shields.io badges & GitHub asset refs
  const imgRegex = /<img\b([^>]*)>/gi;
  let imgMatch;
  while ((imgMatch = imgRegex.exec(sanitized)) !== null) {
    const attrs = parseAttributes(imgMatch[1]);
    const src = attrs.src || '';
    const assetRef = parseAuxiliaryGitHubAsset(src, finalUrl.href);
    if (assetRef) {
      addRepo(assetRef.owner, assetRef.repo, assetRef.source);
    }
  }

  // 7. Explicit data-repo / data-github attributes
  const dataAttrRegex = /\bdata-(?:repo|github|repository)=["']([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})\/[a-zA-Z0-9._-]{1,100})["']/gi;
  let dataMatch;
  while ((dataMatch = dataAttrRegex.exec(sanitized)) !== null) {
    const [owner, rawRepo] = dataMatch[1].split('/');
    const repo = rawRepo.replace(/\.git$/i, '');
    if (owner && repo && !GITHUB_RESERVED_OWNERS.has(owner.toLowerCase())) {
      addRepo(owner, repo, 'data_attribute');
    }
  }

  // 8. Headings (h1, h2)
  const headings = [];
  const headingRegex = /<h[12]\b[^>]*>([\s\S]*?)<\/h[12]>/gi;
  let hMatch;
  while ((hMatch = headingRegex.exec(sanitized)) !== null && headings.length < 6) {
    const text = stripTags(hMatch[1]).slice(0, 140);
    if (text) headings.push(text);
  }

  const bestDescription = description || ogDescription || [...jsonLdAcc.descriptions][0] || '';
  const titleHead = title ? title.split(/\s[|—–·:-]\s/)[0].trim() : '';
  const bestSiteName =
    siteName ||
    appName ||
    [...jsonLdAcc.names][0] ||
    titleHead ||
    ogTitle ||
    domain.brandLabel;

  // Merge domain brand candidates with site name, app name, and Twitter handle
  const brandCandidates = new Set(domain.brandCandidates);
  const brandAliases = new Set(domain.brandAliases);
  const addExtraBrand = (raw) => {
    const val = String(raw || '').trim();
    if (!val || val.length < 2 || val.length > 40) return;
    const words = val.split(/\s+/);
    if (words.length <= 3) {
      brandCandidates.add(val.toLowerCase());
      for (const alias of deriveBrandAliases(val)) {
        if (alias.length >= 2 && alias.length <= 30) brandAliases.add(alias);
      }
    }
  };
  addExtraBrand(siteName);
  addExtraBrand(appName);
  addExtraBrand(titleHead);
  for (const name of jsonLdAcc.names) addExtraBrand(name);
  if (twitterHandle && twitterHandle.length >= 3) {
    brandAliases.add(twitterHandle.toLowerCase());
  }

  // Build deduplicated high-signal keywords from metadata, headings, and optional user hint
  const tokenCounts = new Map();
  const addTokens = (text, weight) => {
    for (const token of tokenize(text)) {
      if (token.length < 2) continue;
      tokenCounts.set(token, (tokenCounts.get(token) || 0) + weight);
    }
  };

  addTokens(domain.brandLabel, 4);
  addTokens(bestSiteName, 3);
  addTokens(title, 2);
  addTokens(bestDescription, 2);
  for (const h of headings) addTokens(h, 1);
  for (const kw of metaKeywords) addTokens(kw, 2);
  if (hint) addTokens(hint, 5);

  const keywords = [...tokenCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([token]) => token)
    .slice(0, 18);

  return {
    finalUrl: finalUrl.href,
    canonicalUrl,
    hostname: domain.hostname,
    apexDomain: domain.apexDomain,
    brandLabel: domain.brandLabel,
    brandCandidates: [...brandCandidates],
    brandAliases: [...brandAliases],
    githubPages: domain.githubPages,
    title,
    siteName: bestSiteName,
    description: bestDescription,
    generator,
    author,
    twitterHandle,
    headings,
    keywords,
    userHint: String(hint || '').trim(),
    directRepos: [...directRepos.values()].map((item) => ({
      owner: item.owner,
      repo: item.repo,
      fullName: item.fullName,
      sources: [...item.sources],
    })),
    githubOwners: [...githubOwners],
  };
}
