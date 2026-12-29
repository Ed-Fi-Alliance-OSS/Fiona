# ADR-001: Check citation links live, alongside generation, not against a static list of known-dead URLs

**Status:** Accepted \
**Date:** 2026-12-28 \
**Deciders:** Robert Hunter (PR author) and the PR #120 reviewer, who raised the static-list alternative and accepted
this ADR on the PR. \
**Author:** Robert Hunter, with analysis and drafting assistance from Claude Code.

## Executive summary

Perplexity's index still holds Ed-Fi pages that now return `404`. Before AI-227, Fiona cited them as is. Broken links
were the most-repeated complaint in the 2026-08-26 SME review. When the cited page was the only support for a claim,
the claim went out anyway: "Is Colorado using Ed-Fi?" was answered "Yes" in 2 of 2 runs, citing only a blog post that
returns `404`.

PR #120 checks each answer's sources over HTTP before the answer is sent. During review, a reviewer worried that the
5–11s answers came from these checks. They proposed loading an array of known-bad URLs at startup instead, and noted
the drawback: someone has to notice and add each new bad URL. This ADR records the decision to keep live checking.

1. **Source links are checked live, and the checks overlap with generation.** They start when search results arrive
   mid-stream and usually finish before the answer does.
1. **No static list of known-dead URLs.** The one fixed list kept is a denylist of retired path *prefixes*, which the
   domain filter cannot express.
1. **The rewrite is the real latency cost.** It is bounded and announced to the user, and redirects at the source are
   the way to remove it.

## Context

### Scope

Citation validation in the Fiona Slack app: chat answers (assistant DMs, app mentions and `/fiona ask`) and
`/fiona search`. This ADR covers dead links only. Stale content that still loads is tracked in AI-242.

### How Fiona retrieves sources

Fiona calls Perplexity's Agent API with a forced web search, limited by a domain filter (by default `www.ed-fi.org`
and `docs.ed-fi.org`). The search runs server-side, so Fiona cannot remove a result before the model sees it. It can
only act after generation: drop the dead source, and rewrite the answer if it was cited. The domain filter is
domain-level and holds at most 20 entries, so it cannot exclude individual URLs.

### Measurements (2026-12-28)

These were measured for this decision against live Perplexity, the live ed-fi.org sites and a read-only query of the
conversation capture store. The full results are summarized on PR #120.

- **Latency A/B.** 18 prompts, 15 of them sampled from logged production questions, each run once with checking on
  and once off, in alternating order.
  - Median answer time: 3.6s with checking on, 2.8s off.
  - Median paired difference: +0.24s.
  - No run waited on the check after the stream ended, and no answer was rewritten.
  - The 5–11s is Perplexity's own search and generation.
- **Dead-URL sweep.** URLs came from 2,745 logged conversations (July to 23 December 2026). The 859 distinct questions
  were re-run through Perplexity's search with the production filter, which gave 2,321 unique URLs to check.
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

As soon as search results arrive in the response stream, Fiona starts checking every result. When the stream ends,
it reuses those verdicts and checks only URLs the early checks did not cover.

A check:

- treats only `404` and `410` as dead;
- follows redirects only to hosts the domain filter allows, with a small hop limit;
- treats anything inconclusive (timeouts, server errors, network errors, redirects off the allowlist) as `unknown`,
  and keeps those sources (fail-open);
- shares one short time budget per answer, enforced as a hard deadline;
- caches `live` and `dead` verdicts for a short time, and never caches `unknown`.

**Why:** the checks cost about 0.25s at the median, because they overlap with generation. In return they catch pages
the day they die, with nothing to maintain. Dead URLs arrive at 13–19 a month, and most still-indexed dead URLs had
never been seen in production. A list built from past answers would therefore miss most of what users hit next.

### Keep only a prefix denylist, not a URL list

A configurable denylist of retired path prefixes drops matching sources without fetching them. It applies even when
link checking is turned off or fails.

**Why:** it covers what the domain filter cannot express: a whole retired section, known in advance. It is not a list
of individual dead pages, and nothing has to be added to it as single pages die.

### Bound and announce the rewrite; fix the cause upstream

Fiona rewrites an answer only when it *cited* a dead source, through a citation marker or a direct link. The rewrite is
a single attempt with no search and its own timeout, shorter than before this change. While it runs, the user sees a
"double-checking sources" status. If the rewrite fails, Fiona declines, says the sources it found are no longer
available, and lists live pages instead.

**Why:** the rewrite, not the check, is the visible cost (+2–3s). A static list would not remove it: an answer that
cites a known-dead page still has to be rewritten or declined. Only a redirect at the source makes the page live again,
so the dead-URL lists were sent to the owners of `www.ed-fi.org` (AI-237) and `docs.ed-fi.org` (DOC-315).

## Alternatives considered

| Alternative | Outcome | Reason |
| --- | --- | --- |
| Static array of known-dead URLs loaded at startup, instead of live checks | Rejected | Saves about 0.25s, but goes stale at 13–19 new dead URLs a month. It would miss most still-indexed dead URLs, 87 of 112 of which had never appeared in production, and it does not remove the rewrite. |
| Static list as a seed alongside live checks | Rejected for now | Small gain: a seeded URL would be dropped even when its check times out. Cost: the list needs maintenance, and a page that later gets a redirect stays wrongly dropped until someone edits the list. |
| Exclude dead paths through the search domain filter | Rejected | The filter is domain-level and capped at 20 entries. Dead pages are scattered through live sections such as `docs.ed-fi.org/reference/`, so prefixes cannot isolate them. |
| Search first, filter, then generate without tools | Not pursued | It would avoid rewrites entirely, but it gives up the Agent API's own search step and is a larger change than AI-227. It would be a separate decision. |
| Remove sentences that cite dead sources instead of rewriting | Rejected (2026-09-24 spike) | An uncited "Yes." survived in the Colorado case, and another answer was left with a dangling reference. |
| Live checks overlapped with generation, a prefix denylist, a bounded and announced rewrite, and redirects upstream | **Chosen** | Measured overhead of about 0.25s. Catches new dead pages with no maintenance, and leaves the remaining cost to be removed at its source. |

## Consequences

- **Answer latency:** about +0.25s at the median compared with no checking. When a cited source is dead, the rewrite
  adds 1.4–3.6s, and the user sees a status message during it. Before this change, a rewrite showed no status and
  could take twice as long to time out.
- **Dead links:** a source confirmed dead no longer appears in an answer or its Sources block. A source whose check
  could not finish is still shown, and counted.
- **Failed rewrite:** before, the user got a generic "I couldn't find this" decline with no sources. Now they get a
  decline that explains the sources are gone, followed by live pages.
- **Observability:** each answer logs how many sources were checked, dead, unknown and denylisted, whether it was
  rewritten, and how long the check took. Captured conversations record the outcome.
- **Outbound traffic:** up to about 15 lightweight requests per answer on a cold cache go to `www.ed-fi.org` and
  `docs.ed-fi.org`, fewer once cached. The web team was told on AI-237.
- **What would change this decision:** if redirects (AI-237, DOC-315) bring the dead-URL rate near zero, live checking
  could become a safety net with a smaller budget. If the check overhead grows, for example through a slow host or more
  results per answer, revisit the seed-list alternative.
- **Unaffected:** answers with no dead sources are identical to the unchecked path. The escalation summary is not
  checked.

## Known limitations

- **Fail-open.** An `unknown` source is kept, so a slow or blocking host can let a dead link through. This was
  accepted, so that an unreachable site never strips answers. AI-227's acceptance criterion 1 was reworded to match.
- **Model-written URLs.** Only search-result URLs are checked. A URL the model writes from memory goes out unchecked.
  The sweep found 10 docs.ed-fi.org paths that appeared only in model-written text. Tracked in AI-271.
- **Cache scope.** The verdict cache is per process and in memory. It is lost on restart, so the first answers after a
  deploy pay the full check budget at most.
- **Rewrite quality.** A rewrite has only the live sources' titles and snippets to work from, and has not been checked
  beyond the eval prompts. An SME spot-check is tracked in AI-271.

## References

- AI-227: dead/outdated citations (this decision's ticket).
- PR #120: the implementation, the review that raised the latency concern, and the measurements.
- [Fiona Slack PRD](../fiona-slack-prd.md), §2.2.2: dead-link behavior as users see it.
- AI-237 and DOC-315: redirects at the source.
- AI-271: deferred review follow-ups, including model-written URLs.
