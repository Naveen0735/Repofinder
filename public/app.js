(() => {
  'use strict';

  const LOADING_STEPS = [
    'Checking robots.txt permission…',
    'Validating host & fetching HTML safely…',
    'Extracting links, JSON-LD, badges & hydration data…',
    'Running multi-strategy official GitHub API searches…',
    'Checking matching GitHub accounts & scoring…',
  ];

  const ERROR_TIPS = {
    INVALID_URL: 'Enter a complete public web address starting with https:// or http://.',
    MISSING_URL: 'Paste a website URL like https://vite.dev and try again.',
    UNSUPPORTED_PROTOCOL: 'RepoFinder only fetches public http:// and https:// pages.',
    CREDENTIALS_NOT_ALLOWED: 'Remove usernames or passwords from the URL before trying again.',
    BLOCKED_ADDRESS: 'Localhost, private network, and internal metadata addresses are blocked for security.',
    GITHUB_RATE_LIMITED: 'Wait a minute for the GitHub API rate limit to reset, or set GITHUB_TOKEN on the server.',
    GITHUB_FORBIDDEN: 'GitHub temporarily throttled requests. Wait briefly and try again.',
    TIMEOUT: 'The remote server took too long to respond. Try again or check if the site is reachable.',
  };

  const LICENSE_TOOLTIPS = {
    permissive: 'Permissive license — generally allows reuse with attribution/license notice.',
    copyleft: 'Copyleft license — derivatives generally must keep the same license.',
    custom: 'Custom license detected — inspect the LICENSE file inside the repository.',
    none: 'No license listed — public code without a license is copyrighted by default.',
    other: 'Check the LICENSE file in the repository for exact terms.',
  };

  const form = document.getElementById('search-form');
  const urlInput = document.getElementById('url-input');
  const hintInput = document.getElementById('hint-input');
  const clearBtn = document.getElementById('clear-btn');
  const submitBtn = document.getElementById('submit-btn');
  const inlineValidation = document.getElementById('inline-validation');

  const loadingState = document.getElementById('loading-state');
  const loadingStep = document.getElementById('loading-step');
  const cancelBtn = document.getElementById('cancel-btn');

  const errorState = document.getElementById('error-state');
  const errorTitle = document.getElementById('error-title');
  const errorCode = document.getElementById('error-code');
  const errorMessage = document.getElementById('error-message');
  const errorTip = document.getElementById('error-tip');
  const retryBtn = document.getElementById('retry-btn');
  const resetBtn = document.getElementById('reset-btn');

  const resultsSection = document.getElementById('results-section');
  const resultsHeading = document.getElementById('results-heading');
  const scanModeBadge = document.getElementById('scan-mode-badge');
  const resultsSubtitle = document.getElementById('results-subtitle');
  const confidenceFilter = document.getElementById('confidence-filter');
  const licenseFilter = document.getElementById('license-filter');
  const sortSelect = document.getElementById('sort-select');
  const warningsBanner = document.getElementById('warnings-banner');
  const signalsPanel = document.getElementById('signals-panel');
  const signalsBadge = document.getElementById('signals-badge');
  const signalsBody = document.getElementById('signals-body');
  const emptyState = document.getElementById('empty-state');
  const emptyTitle = document.getElementById('empty-title');
  const emptyText = document.getElementById('empty-text');
  const resultsList = document.getElementById('results-list');

  let activeController = null;
  let stepTimer = null;
  let lastUrl = '';
  let lastHint = '';
  let lastPayload = null;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function safeExternalUrl(raw) {
    if (!raw || typeof raw !== 'string') return null;
    try {
      const parsed = new URL(raw);
      return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null;
    } catch {
      return null;
    }
  }

  function normalizeClientUrl(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return { error: 'Please paste a website URL (e.g. https://vite.dev).' };
    const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
    const candidate = hasScheme ? trimmed : `https://${trimmed}`;

    let parsed;
    try {
      parsed = new URL(candidate);
    } catch {
      return { error: 'That does not look like a valid URL. Example: https://vite.dev' };
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { error: 'Only http:// and https:// website URLs are supported.' };
    }
    return { url: parsed.href };
  }

  function formatCompactNumber(value) {
    const n = Number(value) || 0;
    if (n >= 1000000) return `${(n / 1000000).toFixed(1).replace(/\.0$/, '')}m`;
    if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
    return String(n);
  }

  function formatRelativeDate(isoString) {
    if (!isoString) return null;
    const date = new Date(isoString);
    if (Number.isNaN(date.getTime())) return null;
    const diffDays = Math.max(0, Math.floor((Date.now() - date.getTime()) / (1000 * 60 * 60 * 24)));
    if (diffDays === 0) return 'Updated today';
    if (diffDays === 1) return 'Updated yesterday';
    if (diffDays < 30) return `Updated ${diffDays}d ago`;
    const diffMonths = Math.floor(diffDays / 30);
    if (diffMonths < 12) return `Updated ${diffMonths}mo ago`;
    const diffYears = Math.floor(diffMonths / 12);
    return `Updated ${diffYears}y ago`;
  }

  function scoreWidthClass(score) {
    const rounded = Math.max(0, Math.min(100, Math.round(score / 10) * 10));
    return `w-${rounded}`;
  }

  function updateClearButton() {
    clearBtn.hidden = urlInput.value.length === 0;
  }

  function setInlineError(msg) {
    if (!msg) {
      inlineValidation.hidden = true;
      inlineValidation.textContent = '';
      urlInput.removeAttribute('aria-invalid');
      return;
    }
    inlineValidation.textContent = msg;
    inlineValidation.hidden = false;
    urlInput.setAttribute('aria-invalid', 'true');
  }

  function stopLoadingTimer() {
    if (stepTimer) {
      clearInterval(stepTimer);
      stepTimer = null;
    }
  }

  function showLoading() {
    setInlineError('');
    errorState.hidden = true;
    resultsSection.hidden = true;
    loadingState.hidden = false;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Searching…';

    let stepIndex = 0;
    loadingStep.textContent = LOADING_STEPS[0];
    stopLoadingTimer();
    stepTimer = setInterval(() => {
      stepIndex = Math.min(stepIndex + 1, LOADING_STEPS.length - 1);
      loadingStep.textContent = LOADING_STEPS[stepIndex];
    }, 950);
  }

  function hideLoading() {
    stopLoadingTimer();
    loadingState.hidden = true;
    submitBtn.disabled = false;
    submitBtn.textContent = 'Find possible matches';
  }

  function showError(payload, fallbackTitle = 'Could not complete lookup') {
    hideLoading();
    resultsSection.hidden = true;
    const code = payload?.code || 'ERROR';
    const message = payload?.error || 'An unexpected error occurred while searching.';
    errorTitle.textContent = fallbackTitle;
    errorCode.textContent = code;
    errorMessage.textContent = message;
    let tip = ERROR_TIPS[code] || 'Check the URL and try again in a moment.';
    if (code === 'GITHUB_RATE_LIMITED' && payload?.meta?.resetAt) {
      const resetTime = new Date(payload.meta.resetAt);
      if (!Number.isNaN(resetTime.getTime())) {
        tip += ` Limit resets around ${resetTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`;
      }
    }
    errorTip.textContent = tip;
    errorState.hidden = false;
  }

  function renderSignals(data) {
    signalsBody.textContent = '';
    const site = data.site || {};
    const scanned = site.candidatesScanned || 0;
    const queryCount = (site.queriesRun || []).length;
    signalsBadge.textContent = `${scanned} scanned · ${queryCount} quer${queryCount === 1 ? 'y' : 'ies'} · robots: ${data.robots?.status || 'ok'}`;

    const addRow = (key, value, isChips = false, full = false) => {
      const row = el('div', full ? 'signal-row signal-row-full' : 'signal-row');
      row.appendChild(el('span', 'signal-key', key));
      if (isChips && Array.isArray(value)) {
        const wrap = el('div', 'signal-chips');
        for (const item of value) {
          wrap.appendChild(el('span', 'signal-chip', item));
        }
        row.appendChild(wrap);
      } else {
        row.appendChild(el('span', 'signal-val', value));
      }
      signalsBody.appendChild(row);
    };

    addRow('Final URL', data.finalUrl || data.queryUrl || '—');
    addRow(
      'Scan mode & robots.txt',
      `${data.scanMode === 'domain_only' ? 'domain-only fallback' : 'full page scan'} · robots: ${data.robots?.status || 'checked'}`
    );
    if (site.title) addRow('Page title', site.title);
    if (site.generator) addRow('Detected stack / generator', site.generator);
    if (site.userHint) addRow('Custom --hint keywords', site.userHint);
    if (site.detectedGitHubLinks?.length) {
      addRow('GitHub repo links / refs found', site.detectedGitHubLinks, true, true);
    }
    if (site.detectedGitHubOwners?.length) {
      addRow('GitHub accounts referenced', site.detectedGitHubOwners, true, true);
    }
    if (site.keywords?.length) {
      addRow('Top keywords extracted', site.keywords, true, true);
    }
    if (site.queriesRun?.length) {
      addRow('Official GitHub API queries run', site.queriesRun, true, true);
    }

    signalsPanel.open = false;
  }

  function applyFiltersAndSort(matches) {
    const conf = confidenceFilter.value;
    const lic = licenseFilter.value;
    const sortBy = sortSelect.value;

    const filtered = matches.filter((m) => {
      if (conf === 'high' && m.confidence !== 'high') return false;
      if (conf === 'medium' && m.confidence === 'low') return false;
      const licKind = m.license?.kind || 'none';
      if (lic !== 'all' && licKind !== lic) return false;
      return true;
    });

    if (sortBy === 'stars') {
      filtered.sort((a, b) => (b.stars || 0) - (a.stars || 0) || (b.score || 0) - (a.score || 0));
    } else if (sortBy === 'updated') {
      filtered.sort((a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime());
    } else {
      filtered.sort((a, b) => (b.score || 0) - (a.score || 0) || (b.stars || 0) - (a.stars || 0));
    }
    return filtered;
  }

  function buildRepoCard(match) {
    const card = el('article', 'repo-card');

    const top = el('div', 'repo-top');
    const titleGroup = el('div', 'repo-title-group');
    const repoHref = safeExternalUrl(match.htmlUrl);

    if (repoHref) {
      const link = el('a', 'repo-link', match.fullName);
      link.href = repoHref;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      titleGroup.appendChild(link);
    } else {
      titleGroup.appendChild(el('span', 'repo-link', match.fullName));
    }

    titleGroup.appendChild(el('span', 'match-tag', 'possible match'));

    const conf = match.confidence === 'high' || match.confidence === 'medium' ? match.confidence : 'low';
    const scoreWrap = el('div', 'score-wrap');
    const confLabel = conf === 'high' ? 'High' : conf === 'medium' ? 'Medium' : 'Low';
    const confBadge = el('span', `badge badge-${conf} mono`, `${confLabel} · ${match.score}/100`);
    confBadge.title = 'Heuristic confidence score for a possible match (not proof of ownership or copying).';
    scoreWrap.appendChild(confBadge);

    const bar = el('div', 'score-bar');
    bar.setAttribute('aria-hidden', 'true');
    bar.appendChild(el('div', `score-fill score-fill-${conf} ${scoreWidthClass(match.score)}`));
    scoreWrap.appendChild(bar);

    top.appendChild(titleGroup);
    top.appendChild(scoreWrap);
    card.appendChild(top);

    if (match.description) {
      card.appendChild(el('p', 'repo-desc', match.description));
    } else {
      card.appendChild(el('p', 'repo-desc repo-desc-empty', 'No repository description provided.'));
    }

    if (Array.isArray(match.reasons) && match.reasons.length > 0) {
      const reasonsBox = el('div', 'reasons-box');
      reasonsBox.appendChild(el('span', 'reasons-label', 'Why it may match'));
      const list = el('ul', 'reasons-list');
      for (const reason of match.reasons) {
        list.appendChild(el('li', '', reason));
      }
      reasonsBox.appendChild(list);
      card.appendChild(reasonsBox);
    }

    if (Array.isArray(match.topics) && match.topics.length > 0) {
      const topicsRow = el('div', 'topics-row');
      for (const topic of match.topics.slice(0, 6)) {
        topicsRow.appendChild(el('span', 'topic-pill', topic));
      }
      card.appendChild(topicsRow);
    }

    const meta = el('div', 'repo-meta');
    const license = match.license || { label: 'No license listed', kind: 'none' };
    const licenseBadge = el('span', `badge badge-license-${license.kind || 'other'} mono`, license.label);
    licenseBadge.title = LICENSE_TOOLTIPS[license.kind] || LICENSE_TOOLTIPS.other;
    meta.appendChild(licenseBadge);

    if (match.language) {
      const langItem = el('span', 'meta-item');
      langItem.appendChild(el('span', 'lang-dot'));
      langItem.appendChild(el('span', '', match.language));
      meta.appendChild(langItem);
    }

    meta.appendChild(el('span', 'meta-item mono', `★ ${formatCompactNumber(match.stars)}`));
    if (match.forks > 0) {
      meta.appendChild(el('span', 'meta-item mono', `⑂ ${formatCompactNumber(match.forks)}`));
    }

    const updatedText = formatRelativeDate(match.updatedAt);
    if (updatedText) {
      meta.appendChild(el('span', 'meta-item', updatedText));
    }

    if (match.archived) {
      meta.appendChild(el('span', 'badge badge-status mono', 'Archived'));
    }
    if (match.isFork) {
      meta.appendChild(el('span', 'badge badge-status mono', 'Fork'));
    }

    card.appendChild(meta);

    const actions = el('div', 'repo-actions');
    if (repoHref) {
      const openBtn = el('a', 'action-btn', 'View on GitHub ↗');
      openBtn.href = repoHref;
      openBtn.target = '_blank';
      openBtn.rel = 'noopener noreferrer';
      actions.appendChild(openBtn);

      const copyClone = el('button', 'action-btn', 'Copy git clone');
      copyClone.type = 'button';
      copyClone.addEventListener('click', async () => {
        const cloneCmd = `git clone ${repoHref.replace(/\/$/, '')}.git`;
        try {
          await navigator.clipboard.writeText(cloneCmd);
          copyClone.textContent = 'Copied command!';
          copyClone.classList.add('action-btn-copied');
          setTimeout(() => {
            copyClone.textContent = 'Copy git clone';
            copyClone.classList.remove('action-btn-copied');
          }, 1800);
        } catch {
          copyClone.textContent = 'Copy unavailable';
          setTimeout(() => {
            copyClone.textContent = 'Copy git clone';
          }, 1800);
        }
      });
      actions.appendChild(copyClone);
    }

    const homeHref = safeExternalUrl(match.homepage);
    if (homeHref) {
      const homeLink = el('a', 'action-btn', 'Homepage ↗');
      homeLink.href = homeHref;
      homeLink.target = '_blank';
      homeLink.rel = 'noopener noreferrer';
      actions.appendChild(homeLink);
    }

    card.appendChild(actions);
    return card;
  }

  function renderResultsList() {
    if (!lastPayload) return;
    const allMatches = Array.isArray(lastPayload.matches) ? lastPayload.matches : [];
    const shown = applyFiltersAndSort(allMatches);
    resultsList.textContent = '';

    if (allMatches.length === 0) {
      emptyTitle.textContent = 'No strong possible matches found';
      emptyText.textContent =
        'RepoFinder checked public metadata and ran multiple searches on the official GitHub API, but no public repositories met the minimum threshold.';
      emptyState.hidden = false;
      return;
    }

    if (shown.length === 0) {
      emptyTitle.textContent = 'No matches match your current filters';
      emptyText.textContent = `Showing 0 of ${allMatches.length} possible matches. Switch confidence or license filters back to "All" to view them.`;
      emptyState.hidden = false;
      return;
    }

    emptyState.hidden = true;
    const fragment = document.createDocumentFragment();
    for (const match of shown) {
      fragment.appendChild(buildRepoCard(match));
    }
    resultsList.appendChild(fragment);
  }

  function renderResponse(data) {
    hideLoading();
    errorState.hidden = true;
    lastPayload = data;
    confidenceFilter.value = 'all';
    licenseFilter.value = 'all';

    const count = Array.isArray(data.matches) ? data.matches.length : 0;
    const host = data.site?.hostname || data.finalUrl || '';
    resultsHeading.textContent =
      count === 0
        ? `No possible matches found for ${host}`
        : `${count} possible match${count === 1 ? '' : 'es'} for ${host}`;

    if (data.scanMode === 'domain_only') {
      scanModeBadge.textContent = 'domain-only search';
      scanModeBadge.className = 'mode-badge mode-badge-fallback mono';
      scanModeBadge.hidden = false;
    } else {
      scanModeBadge.textContent = 'full page scan';
      scanModeBadge.className = 'mode-badge mono';
      scanModeBadge.hidden = false;
    }

    const parts = [];
    if (data.site?.siteName) parts.push(`site: ${data.site.siteName}`);
    if (data.site?.candidatesScanned) parts.push(`scanned: ${data.site.candidatesScanned}`);
    if (data.rateLimit?.remaining !== null && data.rateLimit?.remaining !== undefined) {
      const limitLabel = data.rateLimit.limit ? `/${data.rateLimit.limit}` : '';
      parts.push(`GitHub API: ${data.rateLimit.remaining}${limitLabel}`);
    }
    resultsSubtitle.textContent = parts.join(' · ');

    if (Array.isArray(data.warnings) && data.warnings.length > 0) {
      warningsBanner.textContent = data.warnings.join(' ');
      warningsBanner.hidden = false;
    } else {
      warningsBanner.hidden = true;
      warningsBanner.textContent = '';
    }

    renderSignals(data);
    renderResultsList();
    resultsSection.hidden = false;
  }

  async function runSearch(rawUrl, rawHint) {
    const check = normalizeClientUrl(rawUrl);
    if (check.error) {
      setInlineError(check.error);
      urlInput.focus();
      return;
    }

    const targetUrl = check.url;
    const hint = typeof rawHint === 'string' ? rawHint.trim().slice(0, 120) : '';
    urlInput.value = targetUrl;
    lastUrl = targetUrl;
    lastHint = hint;
    updateClearButton();

    if (activeController) {
      activeController.abort();
    }
    activeController = new AbortController();
    showLoading();

    try {
      const params = new URLSearchParams({ url: targetUrl });
      if (hint) params.set('hint', hint);

      const response = await fetch(`/api/find?${params.toString()}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: activeController.signal,
      });

      let payload;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }

      if (!response.ok) {
        showError(
          payload || { error: `Server returned HTTP ${response.status}.`, code: 'HTTP_ERROR' },
          response.status === 403 ? 'Access restricted' : 'Could not complete lookup'
        );
        return;
      }

      if (!payload || !Array.isArray(payload.matches)) {
        showError({ error: 'Received an unexpected response format from the server.', code: 'BAD_RESPONSE' });
        return;
      }

      renderResponse(payload);
    } catch (err) {
      if (err?.name === 'AbortError') {
        hideLoading();
        return;
      }
      showError(
        {
          error: 'Could not reach the RepoFinder API. Check your connection and try again.',
          code: 'NETWORK_ERROR',
        },
        'Network error'
      );
    } finally {
      activeController = null;
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    runSearch(urlInput.value, hintInput.value);
  });

  urlInput.addEventListener('input', () => {
    updateClearButton();
    if (!inlineValidation.hidden) setInlineError('');
  });

  clearBtn.addEventListener('click', () => {
    urlInput.value = '';
    updateClearButton();
    setInlineError('');
    urlInput.focus();
  });

  cancelBtn.addEventListener('click', () => {
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
    hideLoading();
  });

  retryBtn.addEventListener('click', () => {
    if (lastUrl) runSearch(lastUrl, lastHint);
  });

  resetBtn.addEventListener('click', () => {
    errorState.hidden = true;
    urlInput.focus();
    urlInput.select();
  });

  confidenceFilter.addEventListener('change', renderResultsList);
  licenseFilter.addEventListener('change', renderResultsList);
  sortSelect.addEventListener('change', renderResultsList);

  document.querySelectorAll('[data-example]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const sample = chip.getAttribute('data-example');
      if (sample) {
        hintInput.value = '';
        runSearch(sample, '');
      }
    });
  });

  updateClearButton();
})();
