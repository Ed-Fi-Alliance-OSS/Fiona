// SPDX-License-Identifier: Apache-2.0
// Licensed to the Ed-Fi Alliance under one or more agreements.
// The Ed-Fi Alliance licenses this file to you under the Apache License, Version 2.0.
// See the LICENSE and NOTICES files in the project root for more information.

import { afterEach, describe, expect, it, jest } from '@jest/globals';

// The link check's host allowlist is read from PERPLEXITY_DOMAIN_FILTER at
// import, so this filter, with an exclusion and a path entry, needs its own file.
process.env.PERPLEXITY_DOMAIN_FILTER = '-reddit.com,docs.ed-fi.org/reference';
process.env.PERPLEXITY_API_KEY = 'test-key';

const mockSearchCreate = jest.fn();
jest.unstable_mockModule('@perplexity-ai/perplexity_ai', () => ({
  default: jest.fn().mockImplementation(() => ({
    responses: { create: jest.fn() },
    search: { create: mockSearchCreate },
  })),
}));

const { searchForSources } = await import('../../src/agent/llm-caller.js');

const DOCS = 'https://docs.ed-fi.org/reference/gone/';
const OTHER = 'https://example.com/page/';

afterEach(() => {
  globalThis.fetch = () => Promise.reject(new Error('Unexpected network call in a unit test; mock globalThis.fetch'));
});

describe('link check hosts from PERPLEXITY_DOMAIN_FILTER', () => {
  it('checks hosts named with a path, and never fetches the excluded or unnamed ones', async () => {
    mockSearchCreate.mockResolvedValueOnce({
      results: [
        { url: DOCS, title: 'Gone' },
        { url: OTHER, title: 'Other' },
      ],
    });
    globalThis.fetch = jest.fn(async () => ({ status: 404 }));

    const sources = await searchForSources('q', { maxSources: 5 });

    // docs.ed-fi.org is checked (HEAD, then the GET confirming the 404) and dropped.
    expect(globalThis.fetch.mock.calls.map(([url]) => url)).toEqual([DOCS, DOCS]);
    expect(sources.map((s) => s.url)).toEqual([OTHER]);
  });
});
