# ADR-001: Check citation links live, alongside generation, not against a static list of known-dead URLs

**Status:** Accepted \
**Date:** 2026-12-28 \
**Deciders:** Robert Hunter (PR author) and the PR #120 reviewer, who raised the static-list alternative. The reviewer's
sign-off on PR #120 is pending. \
**Author:** Robert Hunter, with analysis and drafting assistance from Claude Code.

## Executive summary

Perplexity's index still holds Ed-Fi pages that now return `404`. Before
[AI-227](https://edfi.atlassian.net/browse/AI-227), Fiona cited them as is. Broken links were the most-repeated
complaint in the 2026-08-26 SME review. When the cited page was the only support for a claim, the claim went out
anyway: "Is Colorado using Ed-Fi?" was answered "Yes" in 2 of 2 runs, citing only a blog post that returns `404`.

PR #120 checks each answer's sources over HTTP before the answer is sent. During review, a reviewer worried that the
5–11s answers came from these checks. They proposed loading an array of known-bad URLs at startup instead, and noted
the drawback: someone has to notice and add each new bad URL. This ADR records the decision to keep live checking.

1. **Source links are checked live, and the checks overlap with generation.** They start when search results arrive
   mid-stream and usually finish before the answer does ([Decision](#check-sources-live-while-the-answer-is-generated)).
2. **No static list of known-dead URLs.** The one fixed list kept is `CITATION_PATH_DENYLIST`, for retired path
   *prefixes* that the domain filter cannot express ([Decision](#keep-only-a-prefix-denylist-not-a-url-list)).
3. **The rewrite is the real latency cost.** It is bounded and announced to the user, and redirects at the source are
   the way to remove it ([Decision](#bound-and-announce-the-rewrite-fix-the-cause-upstream)).

Code-level details beyond those named below are left out. The implementation at the pinned commit is the source of
truth for them.

## Context

### Scope

Citation validation in `apps/fiona-slack`: chat answers (`callPerplexityChat`, used by the assistant DM, app mention
and `/fiona ask` paths) and `/fiona search` (`searchForSources`). This ADR covers dead links only. Stale content that
still loads is tracked in [AI-242](https://edfi.atlassian.net/browse/AI-242).

### How Fiona retrieves sources

Fiona calls Perplexity's Agent API with a forced `web_search` tool, limited by `PERPLEXITY_DOMAIN_FILTER` (default
`www.ed-fi.org,docs.ed-fi.org`). The search runs server-side, so Fiona cannot remove a result before the model sees it.
It can only act after generation: drop the dead source, and rewrite the answer if it was cited. The domain filter is
domain-level and holds at most 20 entries, so it cannot exclude individual URLs.

### Measurements (2026-12-28)

> [!NOTE]
> These were measured for this decision with throwaway scripts against live Perplexity, the live ed-fi.org sites and a
> read-only query of the conversation capture store. The scripts are not in the repository. The results are summarized
> on PR #120 (issue comment 8165769376) and in the spec's latency section.

- **Latency A/B.** 18 prompts: 15 sampled from logged production questions, plus Q-001, Q-011 and Colorado. Each ran
  once with `CITATION_LINK_CHECK_ENABLED` on and once off, in alternating order.
  - Median answer time: 3.6s with checking on, 2.8s off.
  - Median paired difference: +0.24s.
  - The post-stream `link_check.ms` was `0` on every run, and no answer was rewritten.
  - The 5–11s is Perplexity's own search and generation.
- **Dead-URL sweep.** URLs came from 2,745 logged conversations (July to 23 December 2026). The 859 distinct questions
  were re-run through Perplexity's search API with the production filter, which gave 2,321 unique URLs to check.
  - 184 returned `404`.
  - 112 of those are still returned by Perplexity search, and 87 of the 112 had never appeared in a production
    answer.
  - 18% of questions get at least one dead URL in the top 15 results, the number of results an answer gets.
- **Arrival rate.** 13–19 previously unseen dead URLs appeared in production each month, mostly from docs.ed-fi.org
  restructures.
- **Rewrite frequency.** 0–1% of production answers each month since October linked a page that is dead now (3% in
  August, 5% in September).
- **Rewrite cost.** A rewrite took 1.4–3.6s in the spikes and evals.

## Decision

### Check sources live while the answer is generated

When a `response.reasoning.search_results` event arrives, `prefetchLinkChecks` starts checking every result
([`llm-caller.js` L562–L572](https://github.com/Ed-Fi-Alliance-OSS/Fiona/blob/b2a7e6b/apps/fiona-slack/src/agent/llm-caller.js#L562-L572),
started at
[L847–L851](https://github.com/Ed-Fi-Alliance-OSS/Fiona/blob/b2a7e6b/apps/fiona-slack/src/agent/llm-caller.js#L847-L851)).
After the stream ends, `applyLinkCheck`
([L658–L744](https://github.com/Ed-Fi-Alliance-OSS/Fiona/blob/b2a7e6b/apps/fiona-slack/src/agent/llm-caller.js#L658-L744))
reuses those verdicts, `unknown` included. It checks only URLs that the early checks did not cover.

`checkUrls`
([`link-checker.js` L165–L243](https://github.com/Ed-Fi-Alliance-OSS/Fiona/blob/b2a7e6b/apps/fiona-slack/src/agent/utils/link-checker.js#L165-L243)):

- sends `HEAD`, falls back to `GET` on `403`, `405` or `501`, and confirms a `HEAD` `404` or `410` with `GET`;
- follows redirects by hand, at most 5 hops, each held to the hosts in the domain filter (exclusions included);
- treats only `404` and `410` as dead;
- treats timeouts, `5xx`, network errors, off-allowlist redirects and a `3xx` without `Location` as `unknown`, and
  keeps those sources (fail-open);
- shares one budget per batch (`CITATION_LINK_CHECK_TIMEOUT_MS`, default `2000`), enforced as a hard deadline;
- caches `live` and `dead` verdicts for 1 hour (`VERDICT_TTL_MS`), up to 2,000 entries (`MAX_CACHE_ENTRIES`), and
  never caches `unknown`;
- sends `User-Agent: Fiona-LinkCheck/1.0 (+https://www.ed-fi.org/contact/)`.

**Why:** the checks cost about 0.25s at the median, because they overlap with generation. In return they catch pages
the day they die, with nothing to maintain. Dead URLs arrive at 13–19 a month, and most still-indexed dead URLs had
never been seen in production. A list built from past answers would therefore miss most of what users hit next.

### Keep only a prefix denylist, not a URL list

`CITATION_PATH_DENYLIST` (default `www.ed-fi.org/what-is-ed-fi-old/`) drops retired path prefixes without fetching
them. It applies even with `CITATION_LINK_CHECK_ENABLED=false`, and when link checking throws.

**Why:** it covers what the domain filter cannot express: a whole retired section, known in advance. It is not a list
of individual dead pages, and nothing has to be added to it as single pages die.

### Bound and announce the rewrite; fix the cause upstream

Fiona rewrites an answer only when it *cited* a dead source, through an `[n]` marker or a direct link to the URL. The
rewrite is one call with no search tool, limited by `CITATION_REGENERATE_TIMEOUT_MS` (default `10000`, down from
`20000`) and with no SDK retries. While it runs, the thread status reads `double-checking sources...`
(`REWRITE_STATUS`), set through `callLLM`'s `onRewrite` option. If the rewrite fails, Fiona sends
`DEAD_SOURCES_DECLINE_TEXT` and lists up to 5 live pages, with `grounding: 'declined_dead_sources'`.

**Why:** the rewrite, not the check, is the visible cost (+2–3s). A static list would not remove it: an answer that
cites a known-dead page still has to be rewritten or declined. Only a redirect at the source makes the page live again.
The 2026-12-28 dead-URL lists went to [AI-237](https://edfi.atlassian.net/browse/AI-237) (www.ed-fi.org, comment
101232) and [DOC-315](https://edfi.atlassian.net/browse/DOC-315) (docs.ed-fi.org, comment 101231).

## Alternatives considered

| Alternative | Outcome | Reason |
| --- | --- | --- |
| Static array of known-dead URLs loaded at startup, instead of live checks | Rejected | Saves about 0.25s, but goes stale at 13–19 new dead URLs a month. It would miss most still-indexed dead URLs, 87 of 112 of which had never appeared in production, and it does not remove the rewrite. |
| Static list as a seed alongside live checks | Rejected for now | Small gain: a seeded URL would be dropped even when its check times out. Cost: the list needs maintenance, and a page that later gets a redirect stays wrongly dropped until someone edits the list. |
| Exclude dead paths through `PERPLEXITY_DOMAIN_FILTER` | Rejected | The filter is domain-level and capped at 20 entries. Dead pages are scattered through live sections such as `docs.ed-fi.org/reference/`, so prefixes cannot isolate them. |
| Search first (`POST /search`), filter, then generate without tools | Not pursued | It would avoid rewrites entirely, but it gives up the Agent API's own search step and is a larger change than AI-227. It would be a separate decision. |
| Remove sentences that cite dead sources instead of rewriting | Rejected (2026-09-24 spike) | An uncited "Yes." survived in the Colorado case, and Q-001 was left with a dangling reference. |
| Live checks overlapped with generation, a prefix denylist, a bounded and announced rewrite, and redirects upstream | **Chosen** | Measured overhead of about 0.25s. Catches new dead pages with no maintenance, and leaves the remaining cost to be removed at its source. |

## Consequences

- **Answer latency:** about +0.25s at the median compared with no checking. When a cited source is dead, the rewrite
  adds 1.4–3.6s, and the user sees `double-checking sources...` during it. Before this change, a rewrite showed no
  status and could wait up to 20s. It now waits at most 10s.
- **Dead links:** a source confirmed dead (`404`/`410`) no longer appears in an answer or its Sources block. A source
  whose check could not finish (`unknown`) is still shown, and counted in `link_check.unknown`.
- **Failed rewrite:** before, the user got `NO_SOURCES_DECLINE_TEXT` ("I couldn't find this…") with no Sources block.
  Now they get `DEAD_SOURCES_DECLINE_TEXT` followed by up to 5 live pages.
- **Observability:** the `[citations]` log line carries `checked= dead= unknown= denylisted= regenerated=
  link_check_ms=`, plus `link_check_error=true` when checking threw. Captured conversations store `grounding` and
  `linkCheck`.
- **Outbound traffic:** up to about 15 `HEAD` requests per answer on a cold cache go to www.ed-fi.org and
  docs.ed-fi.org, fewer once cached. The web team was told on AI-237.
- **What would change this decision:** if redirects (AI-237, DOC-315) bring the dead-URL rate near zero, live checking
  could become a safety net with a smaller budget. If the check overhead grows, for example through a slow host or more
  results per answer, revisit the seed-list alternative.
- **Unaffected:** answers with no dead sources are byte-identical to the unchecked path. The escalation summary is not
  checked.

## Known limitations

- **Fail-open.** An `unknown` source is kept, so a slow or blocking host can let a dead link through. This was
  accepted, so that an unreachable site never strips answers. AI-227's acceptance criterion 1 was reworded to match.
- **Model-written URLs.** Only search-result URLs are checked. A URL the model writes from memory goes out unchecked.
  The sweep found 10 docs.ed-fi.org paths that appeared only in model-written text. Tracked in
  [AI-271](https://edfi.atlassian.net/browse/AI-271).
- **Cache scope.** The verdict cache is per process and in memory. It is lost on restart, so the first answers after a
  deploy pay the full check budget at most.
- **Rewrite quality.** A rewrite has only the live sources' titles and snippets to work from, and has not been checked
  beyond the eval prompts. An SME spot-check is tracked in AI-271.

## Tests

- `tests/agent/utils/link-checker.test.js` (`checkUrls verdicts`, `host allowlist`, `redirects`, `time budget`,
  `cache`) covers the verdict mapping, including `301` without `Location` as `unknown`. It also covers the `HEAD`/`GET`
  rules, the 5-hop redirect limit, allowlist and exclusion handling, the shared deadline, and that `unknown` is never
  cached.
- `tests/agent/llm-caller.link-check.test.js` covers the post-stream path:
  - `link check: timing` › "starts checking when search results arrive, before the stream ends, and fetches each URL
    once" pins the overlap with generation.
  - `link check: a cited source is dead` covers the rewrite and every decline, including `DEAD_SOURCES_DECLINE_TEXT`.
  - `link check: the rewrite status hook` covers `onRewrite`.
  - `link check: the denylist with the kill switch off` covers the denylist.
  - `regenerateFromSources` › "makes one bounded attempt: its own timeout and no SDK retries" pins the `10000` timeout.
- `tests/agent/llm-caller.link-check-exclusions.test.js` checks that domain-filter exclusions reach the live check.
- `tests/agent/search-caller.test.js` (`searchForSources link checking (AI-227)`) covers `/fiona search`, including
  the denylist when checking throws.

## References

- [AI-227](https://edfi.atlassian.net/browse/AI-227): dead/outdated citations (this decision's ticket).
- [PR #120](https://github.com/Ed-Fi-Alliance-OSS/Fiona/pull/120): the implementation. The review (issue comment
  8162435206) raised the latency concern, and the response (issue comment 8165769376) holds the measurements.
- [Design spec](../docs/superpowers/specs/2026-09-24-ai227-dead-link-validation-design.md): §3.10 Latency records the
  same measurements.
- [PRD §2.2.2](../docs/fiona-slack-prd.md): dead-link behavior as users see it.
- [AI-237](https://edfi.atlassian.net/browse/AI-237) and [DOC-315](https://edfi.atlassian.net/browse/DOC-315):
  redirects at the source.
- [AI-271](https://edfi.atlassian.net/browse/AI-271): deferred review follow-ups, including model-written URLs.
