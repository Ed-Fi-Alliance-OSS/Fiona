// SPDX-License-Identifier: Apache-2.0
// Licensed to the Ed-Fi Alliance under one or more agreements.
// The Ed-Fi Alliance licenses this file to you under the Apache License, Version 2.0.
// See the LICENSE and NOTICES files in the project root for more information.

// The domain filter's exclusions must reach the live link check (AI-227): an
// excluded host is never fetched, even under an allowlisted parent domain, and
// neither is a redirect into one. The filter is read when llm-caller.js loads,
// so this needs its own file.

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.unstable_mockModule('../../src/agent/utils/citation-telemetry.js', () => ({
  recordMetadataWaitDuration: jest.fn(),
  recordSourceCount: jest.fn(),
  incrementDegradedNoMetadataCount: jest.fn(),
  incrementTotalResponseCount: jest.fn(),
}));

const mockCreate = jest.fn();
jest.unstable_mockModule('@perplexity-ai/perplexity_ai', () => ({
  default: jest.fn().mockImplementation(() => ({
    responses: { create: mockCreate },
    search: { create: jest.fn() },
  })),
}));

process.env.PERPLEXITY_API_KEY = 'test-key';
process.env.PERPLEXITY_DOMAIN_FILTER = 'ed-fi.org,-stage.ed-fi.org';

const { callPerplexityChat } = await import('../../src/agent/llm-caller.js');
const { clearLinkCheckCache } = await import('../../src/agent/utils/link-checker.js');

const LIVE = 'https://docs.ed-fi.org/live/';
const STAGE = 'https://stage.ed-fi.org/page/';
const MOVED = 'https://docs.ed-fi.org/moved/';

function makeStream(text, results) {
  const events = [
    { type: 'response.output_text.delta', delta: text },
    { type: 'response.reasoning.search_results', results },
    { type: 'response.completed', response: { status: 'completed' } },
  ];
  return {
    [Symbol.asyncIterator]() {
      let i = 0;
      return { next: async () => (i >= events.length ? { done: true } : { done: false, value: events[i++] }) };
    },
  };
}

function makeStreamer() {
  return {
    __citation_metadata: { sources: [], source_index_map: Object.create(null), search_results: [] },
    append: jest.fn(async () => {}),
  };
}

const results = (urls) => urls.map((url, i) => ({ id: i + 1, url, title: `T${i + 1}`, snippet: `S${i + 1}` }));

beforeEach(() => {
  clearLinkCheckCache();
  mockCreate.mockReset();
  delete process.env.CITATION_LINK_CHECK_ENABLED;
});

describe('link check: domain-filter exclusions', () => {
  it('never fetches a result on an excluded host, and keeps it as unknown', async () => {
    globalThis.fetch = jest.fn(async () => ({ status: 200 }));
    mockCreate.mockResolvedValueOnce(makeStream('Answer [1] [2].', results([LIVE, STAGE])));
    const streamer = makeStreamer();

    await callPerplexityChat(streamer, [{ role: 'user', content: 'q' }]);

    const fetched = globalThis.fetch.mock.calls.map(([url]) => url);
    expect(fetched).toContain(LIVE);
    expect(fetched).not.toContain(STAGE);
    const metadata = streamer.__citation_metadata;
    expect(metadata.sources.map((s) => s.url)).toEqual([LIVE, STAGE]);
    expect(metadata.link_check).toEqual(expect.objectContaining({ checked: 2, dead: 0, unknown: 1 }));
  });

  it('does not follow a redirect into an excluded host, and keeps the source as unknown', async () => {
    globalThis.fetch = jest.fn(async (url) =>
      url === MOVED
        ? { status: 301, headers: new Headers({ location: STAGE }), body: { cancel: async () => {} } }
        : { status: 200 },
    );
    mockCreate.mockResolvedValueOnce(makeStream('Answer [1].', results([MOVED])));
    const streamer = makeStreamer();

    await callPerplexityChat(streamer, [{ role: 'user', content: 'q' }]);

    expect(globalThis.fetch.mock.calls.map(([url]) => url)).not.toContain(STAGE);
    expect(streamer.__citation_metadata.link_check).toEqual(expect.objectContaining({ unknown: 1, dead: 0 }));
  });
});
