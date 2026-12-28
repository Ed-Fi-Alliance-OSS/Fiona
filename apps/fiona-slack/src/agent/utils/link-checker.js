// SPDX-License-Identifier: Apache-2.0
// Licensed to the Ed-Fi Alliance under one or more agreements.
// The Ed-Fi Alliance licenses this file to you under the Apache License, Version 2.0.
// See the LICENSE and NOTICES files in the project root for more information.

/**
 * Checks that cited pages still exist (AI-227). Perplexity's index still holds
 * ed-fi.org pages that now return 404, so a retrieved source can be dead.
 *
 * Only 404 and 410 count as dead, and a HEAD that says so is confirmed with a
 * GET, since some servers answer HEAD with 404 for a page GET serves. Anything the check cannot confirm (a 5xx, a
 * timeout, a network error, another 4xx) is "unknown" and the caller keeps the
 * source: a slow or unreachable site must not strip every source from every
 * answer.
 *
 * Redirects are followed one hop at a time (at most 5), and each target must
 * also be an allowed host; a redirect off the allowlist is "unknown". A
 * redirect into a retired path (the caller's denylist) is "retired", and the
 * caller drops the source as it would a denylisted one.
 *
 * Imports nothing from the agent layer, so it can be tested on its own.
 */

export const LINK_CHECK_USER_AGENT = 'Fiona-LinkCheck/1.0 (+https://www.ed-fi.org/contact/)';

// Dead verdicts expire as fast as live ones, so a page that 404s for a moment
// (a docs deploy, a CDN blip) is back in answers within the hour.
const VERDICT_TTL_MS = 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 2000;
// Servers that refuse HEAD answer with one of these; GET gets the real status.
const HEAD_REFUSED = new Set([403, 405, 501]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

/** url -> { verdict, expiresAt }. Map keeps insertion order, so the first key is the oldest. */
const cache = new Map();
/**
 * url -> the verdict of a check still running. Overlapping batches (one
 * prefetch per search_results event, concurrent answers) wait on it instead of
 * fetching the URL again. The check runs under the budget of the batch that
 * started it: if that budget ends first, a batch sharing it gets "unknown".
 */
const inflight = new Map();

/** Empty the verdict cache. For tests. */
export function clearLinkCheckCache() {
  cache.clear();
  inflight.clear();
}

function remember(url, verdict, now) {
  if (verdict === 'unknown') return;
  cache.delete(url);
  cache.set(url, { verdict, expiresAt: now + VERDICT_TTL_MS });
  while (cache.size > MAX_CACHE_ENTRIES) {
    cache.delete(cache.keys().next().value);
  }
}

const bareHost = (host) => host.toLowerCase().replace(/^www\./, '');

const matchesBase = (host, base) => host === base || host.endsWith(`.${base}`);

/**
 * Split an excluded entry ("stage.ed-fi.org" or "ed-fi.org/blog") into a
 * lowercased host and an optional path prefix. Unlike the allowlist, the host
 * keeps a leading www.: stripping it would widen "-www.ed-fi.org" to every
 * ed-fi.org subdomain, docs included.
 *
 * @param {string} entry
 * @returns {{ base: string, path: string }}
 */
function parseExclusion(entry) {
  const slash = entry.indexOf('/');
  if (slash === -1) return { base: entry.toLowerCase(), path: '' };
  return { base: entry.slice(0, slash).toLowerCase(), path: entry.slice(slash) };
}

/**
 * @param {string} url
 * @param {{ allowed: string[], excluded: Array<{ base: string, path: string }> }} hosts - Allowlisted
 *   hosts already passed through bareHost, and exclusions already passed through parseExclusion (www. kept)
 */
function isAllowedHost(url, hosts) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = bareHost(parsed.hostname);
    if (!hosts.allowed.some((base) => matchesBase(host, base))) return false;
    // An exclusion wins over the allowlist, for its subdomains too, as in the
    // domain filter. It is matched against the full host, www. included.
    const fullHost = parsed.hostname.toLowerCase();
    return !hosts.excluded.some(
      ({ base, path }) => matchesBase(fullHost, base) && (!path || parsed.pathname.startsWith(path)),
    );
  } catch {
    return false;
  }
}

function verdictFor(status) {
  if (status === 404 || status === 410) return 'dead';
  if (status >= 200 && status < 400) return 'live';
  return 'unknown';
}

// finalStatus() result for a redirect into a retired path.
const RETIRED = 'retired';

/**
 * Fetch `url` and return the final status, following redirects by hand so
 * every hop is held to the allowlist: a page redirecting off the allowed hosts
 * (or looping) is never fetched, and returns null ("unknown"), as does a redirect
 * without a Location header. A redirect into
 * a retired path is not fetched either, and returns RETIRED.
 */
async function finalStatus(url, method, signal, fetchImpl, hosts, isRetired) {
  const init = { method, redirect: 'manual', signal, headers: { 'User-Agent': LINK_CHECK_USER_AGENT } };
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetchImpl(current, init);
    // Only the status is needed; release the connection instead of reading the
    // page. Best effort: a failed release must not override the status.
    try {
      await response.body?.cancel?.();
    } catch {
      // Ignored: the status is already known.
    }
    if (!REDIRECT_STATUSES.has(response.status)) return response.status;
    // A redirect with nowhere to go says nothing about the page: unknown, not live.
    const location = response.headers?.get?.('location');
    if (!location) return null;
    current = new URL(location, current).href;
    if (!isAllowedHost(current, hosts)) return null;
    if (isRetired(current)) return RETIRED;
  }
  return null;
}

async function probe(url, signal, fetchImpl, hosts, isRetired) {
  let status = await finalStatus(url, 'HEAD', signal, fetchImpl, hosts, isRetired);
  // A refused HEAD gets the real status from GET; a dead one is confirmed by it.
  if (HEAD_REFUSED.has(status) || verdictFor(status) === 'dead') {
    status = await finalStatus(url, 'GET', signal, fetchImpl, hosts, isRetired);
  }
  if (status === RETIRED) return 'retired';
  return status === null ? 'unknown' : verdictFor(status);
}

/**
 * Check each URL once, in parallel, within one shared time budget.
 *
 * @param {string[]} urls
 * @param {Object} options
 * @param {number} options.timeoutMs - Budget for the whole batch, a hard deadline; checks still running when it ends are "unknown"
 * @param {string[]} options.allowedHosts - Only these hosts and their subdomains are fetched (a leading www. is ignored), redirect targets included; others are "unknown"
 * @param {string[]} [options.excludedHosts] - Hosts (and their subdomains), optionally with a path prefix
 *   ("ed-fi.org/blog"), never fetched even when allowlisted, redirect targets included; they are "unknown"
 * @param {(url: string) => boolean} [options.isRetired] - True for a retired page (the caller's denylist); a URL
 *   that redirects to one is "retired", and the redirect target is not fetched
 * @param {typeof fetch} [options.fetchImpl]
 * @param {() => number} [options.now]
 * @returns {Promise<Map<string, 'live' | 'dead' | 'retired' | 'unknown'>>}
 */
export async function checkUrls(
  urls,
  {
    timeoutMs,
    allowedHosts,
    excludedHosts = [],
    isRetired = () => false,
    fetchImpl = globalThis.fetch,
    now = Date.now,
  },
) {
  const verdicts = new Map();
  const hosts = { allowed: allowedHosts.map(bareHost), excluded: excludedHosts.map(parseExclusion) };
  const controller = new AbortController();
  // The budget is a hard deadline: when it ends, requests are aborted and the
  // batch returns at once, even if a request ignores the abort.
  let endBudget;
  const budgetEnded = new Promise((resolve) => {
    endBudget = resolve;
  });
  const timer = setTimeout(() => {
    controller.abort();
    endBudget();
  }, timeoutMs);
  timer.unref?.();

  let returned = false;
  const checking = [];
  const pending = [];
  for (const url of new Set(urls)) {
    if (!isAllowedHost(url, hosts)) {
      verdicts.set(url, 'unknown');
      continue;
    }
    const hit = cache.get(url);
    if (hit && hit.expiresAt > now()) {
      verdicts.set(url, hit.verdict);
      continue;
    }
    checking.push(url);
    let probing = inflight.get(url);
    if (!probing) {
      // Bounded by this batch's deadline, even if a request ignores the abort:
      // then it settles as "unknown" and leaves `inflight`, so a batch sharing
      // it never caches a verdict reached after the deadline, and a later
      // answer starts a fresh check instead of waiting on a stuck one.
      const shared = Promise.race([
        probe(url, controller.signal, fetchImpl, hosts, isRetired).catch(() => 'unknown'),
        budgetEnded.then(() => 'unknown'),
      ]);
      inflight.set(url, shared);
      shared.then(() => {
        if (inflight.get(url) === shared) inflight.delete(url);
      });
      probing = shared;
    }
    pending.push(
      probing.then((verdict) => {
        // A check that finishes after the budget ended is ignored: the caller
        // already has "unknown" for it, and the cache must not hold a verdict
        // reached outside the budget either, so a later answer retries it.
        if (returned) return;
        remember(url, verdict, now());
        verdicts.set(url, verdict);
      }),
    );
  }

  try {
    await Promise.race([Promise.all(pending), budgetEnded]);
  } finally {
    clearTimeout(timer);
  }
  returned = true;
  for (const url of checking) {
    if (!verdicts.has(url)) verdicts.set(url, 'unknown');
  }
  return verdicts;
}
