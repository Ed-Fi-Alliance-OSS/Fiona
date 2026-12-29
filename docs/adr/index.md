# Architecture Decision Records

Architecture Decision Records (ADRs) record decisions that the code alone won't explain: what was decided, why, and
what was rejected. Read the relevant ADR before changing one of these areas, and add a new ADR when making a comparable
decision.

An ADR describes architecture and behavior, not code-level details. Leave out function names, line numbers and links
to specific commits, which drift as the code changes.

| ADR | Status | Summary |
| --- | --- | --- |
| [ADR-001: Check citation links live](adr-001-check-citation-links-live.md) | Accepted | Fiona checks answer sources over HTTP while the answer is generated, instead of keeping a static list of known-dead URLs. Only retired path prefixes are denylisted. |
