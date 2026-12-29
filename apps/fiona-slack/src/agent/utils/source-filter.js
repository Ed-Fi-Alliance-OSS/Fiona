// SPDX-License-Identifier: Apache-2.0
// Licensed to the Ed-Fi Alliance under one or more agreements.
// The Ed-Fi Alliance licenses this file to you under the Apache License, Version 2.0.
// See the LICENSE and NOTICES files in the project root for more information.

/**
 * Drops sources Fiona must not cite (AI-227): pages the link check found dead,
 * and retired paths named in CITATION_PATH_DENYLIST. The search domain filter
 * is domain-level only (and capped at 20 entries), so retired paths are
 * excluded here, after retrieval.
 */

/**
 * Loose comparison key: ignores the scheme, host case, a leading www. and
 * trailing slashes. Path, query and fragment keep their case, since paths are
 * case-sensitive.
 *
 * @param {string} url
 * @returns {string}
 */
export function urlKey(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    return `${host}${parsed.pathname.replace(/\/+$/, '')}${parsed.search}${parsed.hash}`;
  } catch {
    return url;
  }
}

/** The page a URL points to: its urlKey without the #fragment. */
export const pageKey = (url) => urlKey(url).split('#')[0];

const URL_IN_TEXT = /https?:\/\/[^\s<>[\]]+/g;
// Never part of a URL as written (a quote or backtick must be percent-encoded).
const TRAILING_PUNCTUATION = /[.,;:!?"`]+$/;
// Can end a real URL path (".../page_"), so they are trimmed only when the same
// character opens a wrapper earlier on the line, as in `*https://...*` or
// `_see https://..._`.
const WRAPPERS = new Set(['*', '_', "'"]);
// Where a wrapper can open: at the start of the line or after a space or an
// opening bracket, never inside a word (the `_` in `[old_guide](...)`).
const OPENS_AFTER = /[\s([{>]/;

const count = (text, char) => text.split(char).length - 1;

/** True when `char` opens a wrapper (emphasis or a quote) somewhere in `before`. */
function opensWrapper(before, char) {
  for (let i = before.indexOf(char); i !== -1; i = before.indexOf(char, i + 1)) {
    if (i === 0 || OPENS_AFTER.test(before[i - 1])) return true;
  }
  return false;
}

/**
 * A URL as matched in text, without the punctuation or markdown after it. A
 * closing parenthesis stays only when the URL opened it, as in `/old_(guide)`;
 * one that closes a markdown link or an aside is dropped.
 *
 * @param {string} match - The matched URL text
 * @param {string} before - The text on the same line before the match
 */
function trimUrl(match, before) {
  let url = match;
  let previous;
  do {
    previous = url;
    url = url.replace(TRAILING_PUNCTUATION, '');
    const last = url.at(-1);
    if (WRAPPERS.has(last) && opensWrapper(before, last)) url = url.slice(0, -1);
    if (url.endsWith(')') && count(url, ')') > count(url, '(')) url = url.slice(0, -1);
  } while (url !== previous);
  return url;
}

/**
 * Every URL written in the text, as a markdown link or bare, in order.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function urlsInText(text) {
  return [...text.matchAll(URL_IN_TEXT)].map(({ 0: match, index }) =>
    trimUrl(match, text.slice(text.lastIndexOf('\n', index) + 1, index)),
  );
}

/**
 * Parse CITATION_PATH_DENYLIST: comma-separated URL prefixes, with or without a
 * scheme. Returns them as urlKey-style keys.
 *
 * @param {string} raw
 * @returns {string[]}
 */
export function parseDenylist(raw) {
  return (raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => urlKey(/^https?:\/\//i.test(entry) ? entry : `https://${entry}`));
}

/**
 * True when the URL is a denylisted prefix or sits below one. A prefix ends at
 * a path boundary (/, ?, or #), so ".../what-is-ed-fi-old" does not match
 * ".../what-is-ed-fi-older". Query strings and fragments are treated as boundaries.
 *
 * @param {string} url
 * @param {string[]} denylist - From parseDenylist
 * @returns {boolean}
 */
export function isDenylisted(url, denylist) {
  const key = urlKey(url);
  return denylist.some((prefix) => {
    if (key === prefix) return true;
    const nextChar = key.charAt(prefix.length);
    return ['/', '?', '#'].includes(nextChar) && key.startsWith(prefix);
  });
}

/**
 * Split sources into those Fiona may cite and those it must drop. Order and
 * original ids are preserved, because inline [n] markers refer to those ids.
 * A source with no verdict, or an "unknown" one, is kept. A "retired" verdict
 * (the page redirects into a denylisted path) counts as denylisted.
 *
 * @param {Array<{url: string, id?: number}>} sources
 * @param {Map<string, 'live' | 'dead' | 'retired' | 'unknown'>} verdicts
 * @param {string[]} denylist - From parseDenylist
 * @returns {{ kept: Array<Object>, removed: Array<{ url: string, id?: number, reason: 'dead' | 'denylisted' }> }}
 */
export function filterSources(sources, verdicts, denylist) {
  const kept = [];
  const removed = [];
  for (const source of sources) {
    if (isDenylisted(source.url, denylist) || verdicts.get(source.url) === 'retired') {
      removed.push({ url: source.url, id: source.id, reason: 'denylisted' });
    } else if (verdicts.get(source.url) === 'dead') {
      removed.push({ url: source.url, id: source.id, reason: 'dead' });
    } else {
      kept.push(source);
    }
  }
  return { kept, removed };
}
