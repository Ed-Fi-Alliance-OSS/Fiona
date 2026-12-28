// SPDX-License-Identifier: Apache-2.0
// Licensed to the Ed-Fi Alliance under one or more agreements.
// The Ed-Fi Alliance licenses this file to you under the Apache License, Version 2.0.
// See the LICENSE and NOTICES files in the project root for more information.

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

// Every mock function is created once, here, and the factories only hand it out.
// Jest may evaluate a module-mock factory more than once in a worker that has
// already run another file mocking the same module (fiona.test.js does). A
// jest.fn() created inside the factory then exists twice: the code under test
// holds one instance and the test asserts on the other, so a call it really
// made reads as "0 calls". Hoisting keeps every importer on the same instance.
const mockRecordInteraction = jest.fn().mockResolvedValue(undefined);
const mockCallLLM = jest.fn().mockResolvedValue({ metadata: null, botText: '', systemPromptVersion: 'v1' });
const mockFinalizeMetadataEnvelope = jest.fn();
const mockHandleMetadataTimeout = jest.fn();
const mockSearchForSources = jest.fn().mockResolvedValue([]);
const mockCheckRateLimit = jest.fn().mockReturnValue({ allowed: true, retryAfterMs: 0 });
const mockRateLimitMessage = jest.fn((retryAfterMs) => {
  const minutes = Math.ceil(retryAfterMs / 60000);
  return `:no_entry: You've reached the request limit. Please wait ${minutes} minute${minutes !== 1 ? 's' : ''} before trying again.`;
});
// Simulate the real fallback behaviour: when history is empty, return [currentText as user message].
const mockBuildThreadHistory = jest
  .fn()
  .mockImplementation((_client, _channel, _ts, { currentText = null } = {}) =>
    Promise.resolve(currentText ? [{ role: 'user', content: currentText }] : []),
  );
const mockGenerateResponseId = jest.fn().mockReturnValue('C123:1234567890.000001');
const mockShouldFinalize = jest.fn().mockReturnValue(true);
const mockRollbackFinalization = jest.fn();
const mockCaptureConversation = jest.fn().mockResolvedValue(undefined);
const mockEscalateViaSay = jest.fn().mockResolvedValue(undefined);

// Mock the LLM caller and rate limiter before importing the module under test
jest.unstable_mockModule('../../../src/agent/interaction-store.js', () => ({
  recordInteraction: mockRecordInteraction,
}));

jest.unstable_mockModule('../../../src/agent/llm-caller.js', () => ({
  callLLM: mockCallLLM,
  finalizeMetadataEnvelope: mockFinalizeMetadataEnvelope,
  handleMetadataTimeout: mockHandleMetadataTimeout,
  searchForSources: mockSearchForSources,
  LLM_MODEL: 'sonar-pro',
  REWRITE_STATUS: 'double-checking sources...',
  SYSTEM_PROMPT_VERSION: 'v1',
  CITATION_POLICY: {
    METADATA_WAIT_TIMEOUT_MS: 2000,
  },
  MetadataLifecycleState: {
    STREAMING_TEXT: 'streaming_text',
    COLLECTING_METADATA: 'collecting_metadata',
    READY_TO_FINALIZE: 'ready_to_finalize',
    FINALIZED: 'finalized',
    DEGRADED_NO_METADATA: 'degraded_no_metadata',
  },
}));

jest.unstable_mockModule('../../../src/agent/rate-limiter.js', () => ({
  checkRateLimit: mockCheckRateLimit,
  rateLimitMessage: mockRateLimitMessage,
}));

jest.unstable_mockModule('../../../src/agent/thread-history.js', () => ({
  buildThreadHistory: mockBuildThreadHistory,
}));

jest.unstable_mockModule('../../../src/agent/utils/idempotent-finalize.js', () => ({
  generateResponseId: mockGenerateResponseId,
  shouldFinalize: mockShouldFinalize,
  rollbackFinalization: mockRollbackFinalization,
}));

jest.unstable_mockModule('../../../src/agent/conversation-capture-store.js', () => ({
  captureConversation: mockCaptureConversation,
}));

jest.unstable_mockModule('../../../src/agent/escalation.js', () => ({
  escalateViaSay: mockEscalateViaSay,
}));

const { appMentionCallback } = await import('../../../src/listeners/events/app_mention.js');
const escalateViaSay = mockEscalateViaSay;
const callLLM = mockCallLLM;
const finalizeMetadataEnvelope = mockFinalizeMetadataEnvelope;
const checkRateLimit = mockCheckRateLimit;
const buildThreadHistory = mockBuildThreadHistory;
const shouldFinalize = mockShouldFinalize;
const rollbackFinalization = mockRollbackFinalization;
const recordInteraction = mockRecordInteraction;
const captureConversation = mockCaptureConversation;

describe('appMentionCallback', () => {
  let mockSay;
  let mockLogger;
  let mockStreamer;
  let mockClient;
  let mockEvent;

  beforeEach(() => {
    jest.clearAllMocks();
    shouldFinalize.mockReturnValue(true);

    mockSay = jest.fn().mockResolvedValue(undefined);
    mockLogger = { error: jest.fn(), info: jest.fn() };
    mockStreamer = {
      append: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn().mockResolvedValue(undefined),
    };
    mockClient = {
      assistant: {
        threads: {
          setStatus: jest.fn().mockResolvedValue(undefined),
        },
      },
      chat: {
        postEphemeral: jest.fn().mockResolvedValue(undefined),
      },
      chatStream: jest.fn().mockReturnValue(mockStreamer),
    };
    mockEvent = {
      channel: 'C123',
      team: 'T123',
      user: 'U456',
      ts: '1234567890.000001',
      text: '<@BOT123> Hello world',
    };
  });

  it('calls checkRateLimit with the user ID', async () => {
    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });
    expect(checkRateLimit).toHaveBeenCalledWith('U456');
  });

  it('sends a rate limit message and returns early when user is rate limited', async () => {
    checkRateLimit.mockReturnValueOnce({ allowed: false, retryAfterMs: 90000 });

    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

    expect(mockSay).toHaveBeenCalledTimes(1);
    const [{ text: msg, thread_ts }] = mockSay.mock.calls[0];
    expect(msg).toContain('request limit');
    expect(thread_ts).toBe('1234567890.000001');
    expect(callLLM).not.toHaveBeenCalled();

    expect(recordInteraction).toHaveBeenCalledTimes(1);
    expect(recordInteraction).toHaveBeenCalledWith(
      expect.objectContaining({
        rateLimited: true,
        status: 'error',
        errorType: 'rate_limited',
      }),
    );
    // recordInteraction is fired before say() but not awaited — say() is not blocked on the Cosmos write
    expect(recordInteraction.mock.invocationCallOrder[0]).toBeLessThan(mockSay.mock.invocationCallOrder[0]);
  });

  it('calls callLLM when user is within rate limit', async () => {
    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });
    expect(callLLM).toHaveBeenCalledTimes(1);
  });

  it('strips Slack mention tokens from the text before calling LLM', async () => {
    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

    const [, prompts] = callLLM.mock.calls[0];
    expect(prompts[0].content).toBe('Hello world');
  });

  it('calls streamer.stop after the LLM responds', async () => {
    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });
    expect(mockStreamer.stop).toHaveBeenCalledTimes(1);
  });

  it('uses event.thread_ts as thread_ts when present', async () => {
    mockEvent.thread_ts = '1234567890.000000';
    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });
    expect(mockClient.chatStream).toHaveBeenCalledWith(expect.objectContaining({ thread_ts: '1234567890.000000' }));
  });

  it('falls back to event.ts as thread_ts when thread_ts is absent', async () => {
    delete mockEvent.thread_ts;
    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });
    expect(mockClient.chatStream).toHaveBeenCalledWith(expect.objectContaining({ thread_ts: '1234567890.000001' }));
  });

  it('sends a warning and logs error when an exception occurs', async () => {
    const error = new Error('LLM failure');
    callLLM.mockRejectedValueOnce(error);

    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

    expect(mockLogger.error).toHaveBeenCalled();
    expect(mockSay).toHaveBeenCalledWith({
      text: expect.stringContaining(':warning:'),
      thread_ts: '1234567890.000001',
    });
  });

  // Without thread_ts Slack posts these to the parent channel, away from the
  // thread the user asked in.
  it('sends the rate limit message into the thread when the mention is inside one', async () => {
    checkRateLimit.mockReturnValueOnce({ allowed: false, retryAfterMs: 90000 });
    mockEvent.thread_ts = '1234567890.000000';

    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

    expect(mockSay).toHaveBeenCalledWith(expect.objectContaining({ thread_ts: '1234567890.000000' }));
  });

  it('sends the warning into the thread when the mention is inside one', async () => {
    callLLM.mockRejectedValueOnce(new Error('LLM failure'));
    mockEvent.thread_ts = '1234567890.000000';

    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

    expect(mockSay).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining(':warning:'), thread_ts: '1234567890.000000' }),
    );
  });

  it('includes plural "minutes" for retryAfterMs >= 2 minutes', async () => {
    checkRateLimit.mockReturnValueOnce({ allowed: false, retryAfterMs: 120000 });

    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

    const [{ text: msg }] = mockSay.mock.calls[0];
    expect(msg).toContain('minutes');
  });

  it('includes singular "minute" for retryAfterMs < 2 minutes', async () => {
    checkRateLimit.mockReturnValueOnce({ allowed: false, retryAfterMs: 60000 });

    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

    const [{ text: msg }] = mockSay.mock.calls[0];
    expect(msg).toMatch(/\bminute\b/);
  });

  describe('thread history integration', () => {
    it('passes the stripped text as currentText to buildThreadHistory', async () => {
      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });
      expect(buildThreadHistory).toHaveBeenCalledWith(
        mockClient,
        'C123',
        expect.any(String),
        expect.objectContaining({ currentText: 'Hello world' }),
      );
    });

    it('passes the logger to buildThreadHistory', async () => {
      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });
      expect(buildThreadHistory).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.any(String),
        expect.objectContaining({ logger: mockLogger }),
      );
    });

    it('uses full thread history when available', async () => {
      buildThreadHistory.mockResolvedValueOnce([
        { role: 'user', content: 'Prior question' },
        { role: 'assistant', content: 'Prior answer' },
        { role: 'user', content: 'Hello world' },
      ]);

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      const [, prompts] = callLLM.mock.calls[0];
      expect(prompts).toHaveLength(3);
      expect(prompts[prompts.length - 1]).toEqual({ role: 'user', content: 'Hello world' });
    });
  });

  it('sends an introduction when the mention has no text after stripping tokens', async () => {
    mockEvent.text = '<@BOT123>';

    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

    expect(mockSay).toHaveBeenCalledTimes(1);
    expect(mockSay.mock.calls[0][0].text).toContain("I'm Fiona");
    // Ed-Fi terminology guidelines (AI-225): never "Ed-Fi" on its own.
    expect(mockSay.mock.calls[0][0].text).toContain(
      "the Ed-Fi Data Standard, the Ed-Fi Technology Suite, or the Ed-Fi Alliance's documentation",
    );
    expect(mockSay.mock.calls[0][0].thread_ts).toBe('1234567890.000001');
    expect(callLLM).not.toHaveBeenCalled();
  });

  it('sends the introduction into the thread when the mention is inside one', async () => {
    mockEvent.text = '<@BOT123>';
    mockEvent.thread_ts = '1234567890.000000';

    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

    expect(mockSay).toHaveBeenCalledWith(expect.objectContaining({ thread_ts: '1234567890.000000' }));
  });

  it('sends an introduction when the mention text is empty', async () => {
    mockEvent.text = '';

    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

    expect(mockSay).toHaveBeenCalledTimes(1);
    expect(mockSay.mock.calls[0][0].text).toContain("I'm Fiona");
    // Ed-Fi terminology guidelines (AI-225): never "Ed-Fi" on its own.
    expect(mockSay.mock.calls[0][0].text).toContain(
      "the Ed-Fi Data Standard, the Ed-Fi Technology Suite, or the Ed-Fi Alliance's documentation",
    );
    expect(mockSay.mock.calls[0][0].thread_ts).toBe('1234567890.000001');
    expect(callLLM).not.toHaveBeenCalled();
  });

  describe('Sources block', () => {
    const readyMetadata = () => ({
      finalize_state: 'ready_to_finalize',
      sources: [
        { url: 'https://docs.ed-fi.org/a', title: 'A' },
        { url: 'https://docs.ed-fi.org/b', title: 'B' },
      ],
      source_index_map: { 'https://docs.ed-fi.org/a': 1, 'https://docs.ed-fi.org/b': 2 },
      citation_index: { 1: 'https://docs.ed-fi.org/a', 2: 'https://docs.ed-fi.org/b' },
    });
    const sectionBlocks = (blocks) => blocks.filter((block) => block.type === 'section');

    it('renders the numbered Sources block before the feedback block', async () => {
      callLLM.mockResolvedValueOnce({ metadata: readyMetadata(), botText: 'A [1] B [2]', systemPromptVersion: 'v1' });

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      const { blocks } = mockStreamer.stop.mock.calls[0][0];
      expect(blocks.map((block) => block.type)).toEqual(['section', 'context_actions']);
      expect(blocks[0].text.text).toBe(
        '*Sources*\n*[1]* <https://docs.ed-fi.org/a|A>\n*[2]* <https://docs.ed-fi.org/b|B>',
      );
    });

    it('posts the answer without a Sources block when metadata degraded', async () => {
      callLLM.mockResolvedValueOnce({
        metadata: { ...readyMetadata(), finalize_state: 'degraded_no_metadata' },
        botText: 'answer',
        systemPromptVersion: 'v1',
      });

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      const { blocks } = mockStreamer.stop.mock.calls[0][0];
      expect(sectionBlocks(blocks)).toHaveLength(0);
      expect(blocks.map((block) => block.type)).toEqual(['context_actions']);
    });

    it('posts the answer without a Sources block when there are no sources', async () => {
      callLLM.mockResolvedValueOnce({ metadata: null, botText: 'answer', systemPromptVersion: 'v1' });

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      const { blocks } = mockStreamer.stop.mock.calls[0][0];
      expect(blocks.map((block) => block.type)).toEqual(['context_actions']);
    });

    it('renders the Sources block only once when the same response is delivered twice', async () => {
      callLLM.mockResolvedValue({ metadata: readyMetadata(), botText: 'A [1]', systemPromptVersion: 'v1' });
      shouldFinalize.mockReturnValueOnce(true).mockReturnValueOnce(false);

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });
      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(mockStreamer.stop).toHaveBeenCalledTimes(1);
      expect(sectionBlocks(mockStreamer.stop.mock.calls[0][0].blocks)).toHaveLength(1);
    });
  });

  it('skips streamer.stop when shouldFinalize returns false', async () => {
    shouldFinalize.mockReturnValueOnce(false);

    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

    expect(mockStreamer.stop).not.toHaveBeenCalled();
  });

  it('logs citation state and source count when metadata is present', async () => {
    callLLM.mockResolvedValueOnce({
      metadata: {
        finalize_state: 'ready_to_finalize',
        sources: [{ url: 'https://a.com' }],
        source_index_map: { 'https://a.com': 1 },
      },
      botText: 'test response',
      systemPromptVersion: 'v1',
    });

    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

    expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining('[citations]'));
    expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining('state=ready_to_finalize'));
  });

  it('logs when the answer was declined for having no sources', async () => {
    callLLM.mockResolvedValueOnce({
      metadata: {
        finalize_state: 'ready_to_finalize',
        sources: [],
        source_index_map: {},
        grounding: 'declined_no_results',
      },
      botText: 'declined',
      systemPromptVersion: 'v3',
    });

    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

    expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining('grounding=declined_no_results'));
  });

  it('shows a status during a rewrite, and logs and captures the link-check outcome', async () => {
    // The handler shows a status while the rewrite runs.
    callLLM.mockImplementationOnce(async (_streamer, _prompts, _logger, options) => {
      await options.onRewrite();
      return {
        metadata: {
          finalize_state: 'ready_to_finalize',
          sources: [{ url: 'https://a.com' }],
          source_index_map: { 'https://a.com': 1 },
          grounding: 'regenerated_dead_sources',
          link_check: { checked: 3, dead: 2, unknown: 0, denylisted: 0, regenerated: true, ms: 40 },
        },
        botText: 'rewritten',
        systemPromptVersion: 'v3',
      };
    });

    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

    expect(mockLogger.info).toHaveBeenCalledWith(
      expect.stringContaining('checked=3 dead=2 unknown=0 denylisted=0 regenerated=true link_check_ms=40'),
    );
    expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining('grounding=regenerated_dead_sources'));
  });

  it('calls finalizeMetadataEnvelope after streamer.stop', async () => {
    const metadata = {
      finalize_state: 'ready_to_finalize',
      sources: [{ url: 'https://docs.ed-fi.org', title: 'Ed-Fi Docs' }],
      source_index_map: { 'https://docs.ed-fi.org': 1 },
    };
    callLLM.mockResolvedValueOnce({ metadata, botText: 'test response', systemPromptVersion: 'v1' });

    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

    expect(finalizeMetadataEnvelope).toHaveBeenCalledWith(metadata);
  });

  it('passes logger to shouldFinalize', async () => {
    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

    expect(shouldFinalize).toHaveBeenCalledWith(expect.any(String), mockLogger);
  });

  it('rolls back finalization when streamer.stop throws', async () => {
    shouldFinalize.mockReturnValueOnce(true);
    mockStreamer.stop.mockRejectedValueOnce(new Error('stop failed'));

    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

    expect(rollbackFinalization).toHaveBeenCalledWith('C123:1234567890.000001');
    expect(mockLogger.error).toHaveBeenCalled();
  });

  it('does not roll back when shouldFinalize returns false (no slot was claimed)', async () => {
    shouldFinalize.mockReturnValueOnce(false);

    await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

    expect(rollbackFinalization).not.toHaveBeenCalled();
  });

  describe('conversation capture', () => {
    beforeEach(() => {
      captureConversation.mockClear();
      callLLM.mockResolvedValue({
        metadata: {
          finalize_state: 'ready_to_finalize',
          sources: [{ url: 'https://a.com' }],
          source_index_map: {},
          provider: 'perplexity',
        },
        botText: 'Bot answer here.',
        systemPromptVersion: 'v1',
      });
    });

    it('calls captureConversation with correct fields after a successful LLM response', async () => {
      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(captureConversation).toHaveBeenCalledTimes(1);
      const call = captureConversation.mock.calls[0][0];
      expect(call.userId).toBe(mockEvent.user);
      expect(call.channelId).toBe(mockEvent.channel);
      expect(call.entryPoint).toBe('app_mention');
      expect(call.botResponse).toBe('Bot answer here.');
      expect(call.llmProvider).toBe('perplexity');
      expect(call.teamId).toBeDefined();
      expect(call.llmModel).toBeDefined();
      expect(call.systemPromptVersion).toBe('v1');
    });

    it('does not call captureConversation when callLLM throws', async () => {
      callLLM.mockRejectedValueOnce(new Error('LLM failure'));

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(captureConversation).not.toHaveBeenCalled();
    });

    it('does not call captureConversation when shouldFinalize returns false', async () => {
      shouldFinalize.mockReturnValueOnce(false);

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(captureConversation).not.toHaveBeenCalled();
    });
  });

  describe('keyword command routing', () => {
    // Escalation defaults to off (AI-217). The escalate cases below cover the
    // feature-on path; the fall-through case clears the flag itself.
    beforeEach(() => {
      process.env.ESCALATION_ENABLED = 'true';
    });

    afterEach(() => {
      delete process.env.ESCALATION_ENABLED;
    });

    it('answers "help" ephemerally, not in the channel', async () => {
      mockEvent.text = '<@UFIONA> help';

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(mockClient.chat.postEphemeral).toHaveBeenCalledTimes(1);
      const payload = mockClient.chat.postEphemeral.mock.calls[0][0];
      expect(payload).toMatchObject({ channel: 'C123', user: 'U456' });
      expect(payload.text).toContain('Available commands');
      // A top-level mention has no thread yet; an ephemeral aimed at one is never shown.
      expect(payload).not.toHaveProperty('thread_ts');
      expect(mockSay).not.toHaveBeenCalled();
      expect(callLLM).not.toHaveBeenCalled();
    });

    it('keeps the help reply in-thread when the mention occurs inside a thread', async () => {
      mockEvent.text = '<@UFIONA> help';
      mockEvent.thread_ts = '1234567890.000000';

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(mockClient.chat.postEphemeral).toHaveBeenCalledWith(
        expect.objectContaining({ channel: 'C123', user: 'U456', thread_ts: '1234567890.000000' }),
      );
      expect(mockSay).not.toHaveBeenCalled();
    });

    it('does not call setStatus (thinking) when routing to help command', async () => {
      mockEvent.text = '<@UFIONA> help';

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(mockClient.assistant.threads.setStatus).not.toHaveBeenCalled();
    });

    it('passes "@fiona help me with X" to the LLM, not treated as command', async () => {
      mockEvent.text = '<@UFIONA> help me understand the ODS API';

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(callLLM).toHaveBeenCalled();
    });

    it('answers "ask <question>" ephemerally, not in the channel', async () => {
      mockEvent.text = '<@UFIONA> ask how do I set up ODS?';

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(callLLM).toHaveBeenCalledTimes(1);
      expect(mockClient.chat.postEphemeral).toHaveBeenCalledTimes(1);
      expect(mockClient.chat.postEphemeral).toHaveBeenCalledWith(
        expect.objectContaining({ channel: 'C123', user: 'U456' }),
      );
      expect(mockSay).not.toHaveBeenCalled();
    });

    it('skips a duplicate ask retry before calling the LLM', async () => {
      shouldFinalize.mockReturnValueOnce(false);
      mockEvent.text = '<@UFIONA> ask how do I set up ODS?';

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(callLLM).not.toHaveBeenCalled();
      expect(mockClient.chat.postEphemeral).not.toHaveBeenCalled();
    });

    it('strips the "ask" keyword before prompting the LLM', async () => {
      mockEvent.text = '<@UFIONA> ask how do I set up ODS?';

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      const [, prompts] = callLLM.mock.calls[0];
      expect(prompts).toEqual([{ role: 'user', content: 'how do I set up ODS?' }]);
    });

    // The question is shown back ("You asked:") and stored with feedback, so a
    // mention inside it keeps its place as a neutral marker rather than leaving
    // a hole. No user or channel id is kept.
    it.each([
      ['a user', '<@UFIONA> ask Can <@UALICE> help with ODS?', 'Can @someone help with ODS?'],
      ['a user group', '<@UFIONA> ask Is <!subteam^S123|@ods-team> the right group?', 'Is @someone the right group?'],
      ['a channel', '<@UFIONA> ask Should I post in <#C999|ods-help>?', 'Should I post in #a-channel?'],
      ['@here', '<@UFIONA> ask Does <!here> need to know?', 'Does @here need to know?'],
      ['@channel', '<@UFIONA> ask Does <!channel> need to know?', 'Does @channel need to know?'],
      ['@everyone with a label', '<@UFIONA> ask Does <!everyone|@everyone> know?', 'Does @everyone know?'],
      [
        'a date, by its label',
        '<@UFIONA> ask Is <!date^1700000000^{date}|Nov 14> the release?',
        'Is Nov 14 the release?',
      ],
      ['a token with no label', '<@UFIONA> ask Is <!date^1700000000^{date}> the release?', 'Is the release?'],
    ])('keeps the place of %s mentioned inside an ask question', async (_label, text, question) => {
      mockEvent.text = text;

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      const [, prompts] = callLLM.mock.calls[0];
      expect(prompts).toEqual([{ role: 'user', content: question }]);
      const [{ blocks }] = mockClient.chat.postEphemeral.mock.calls[0];
      expect(blocks[0].elements[0].text).toBe(`You asked: ${question}`);
    });

    it('keeps the indentation of a pasted snippet', async () => {
      const snippet = ['```', 'services:', '    api:', '        image: ods', '```'].join('\n');
      mockEvent.text = `<@UFIONA> ask why does this fail?\n${snippet}`;

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      const [, prompts] = callLLM.mock.calls[0];
      expect(prompts[0].content).toBe(`why does this fail?\n${snippet}`);
    });

    it('removes Fiona’s own mention from the middle of the question rather than marking it', async () => {
      mockEvent.text = '<@UFIONA> ask can <@UFIONA|fiona> or <@UALICE> help?';

      await appMentionCallback({
        event: mockEvent,
        client: mockClient,
        context: { botUserId: 'UFIONA' },
        logger: mockLogger,
        say: mockSay,
      });

      const [, prompts] = callLLM.mock.calls[0];
      expect(prompts).toEqual([{ role: 'user', content: 'can or @someone help?' }]);
    });

    it('keeps the markers when a mention comes before the keyword', async () => {
      mockEvent.text = '<@UFIONA> <!here> ask Can <@UALICE> help?';

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      const [, prompts] = callLLM.mock.calls[0];
      expect(prompts).toEqual([{ role: 'user', content: 'Can @someone help?' }]);
    });

    // A question made only of mentions is a bare `ask`, which gets help rather
    // than a public LLM answer.
    it.each([
      ['a user', '<@UFIONA> ask <@UALICE>'],
      ['a channel and @here', '<@UFIONA> ask <#C999|ods-help> <!here>'],
    ])('answers an ask made only of %s with help, not the LLM', async (_label, text) => {
      mockEvent.text = text;

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(callLLM).not.toHaveBeenCalled();
      expect(mockClient.chat.postEphemeral).toHaveBeenCalledWith(
        expect.objectContaining({ user: 'U456', text: expect.stringContaining('Available commands') }),
      );
    });

    it('still removes mentions entirely from an ordinary question', async () => {
      mockEvent.text = '<@UFIONA> can <@UALICE> help with ODS?';

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      const prompts = callLLM.mock.calls[0][1];
      expect(prompts.at(-1)).toEqual({ role: 'user', content: 'can  help with ODS?' });
    });

    it('keeps the ask answer in-thread when the mention occurs inside a thread', async () => {
      mockEvent.text = '<@UFIONA> ask how do I set up ODS?';
      mockEvent.thread_ts = '1234567890.000000';

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(mockClient.chat.postEphemeral).toHaveBeenCalledWith(
        expect.objectContaining({ thread_ts: '1234567890.000000' }),
      );
    });

    // AI-250. The length check runs before the rate limit, so a question that
    // will be declined anyway does not spend the user's budget.
    it('declines an over-long ask privately without touching the rate limit', async () => {
      mockEvent.text = `<@UFIONA> ask ${'x'.repeat(3001)}`;

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(checkRateLimit).not.toHaveBeenCalled();
      expect(callLLM).not.toHaveBeenCalled();
      expect(mockSay).not.toHaveBeenCalled();
      expect(mockClient.chat.postEphemeral).toHaveBeenCalledWith(
        expect.objectContaining({ user: 'U456', text: expect.stringContaining('too long') }),
      );
      expect(recordInteraction).toHaveBeenCalledWith(
        expect.objectContaining({ interactionType: 'app_mention', status: 'error', errorType: 'question_too_long' }),
      );
    });

    describe('when the ephemeral ask answer cannot be posted', () => {
      beforeEach(() => {
        mockEvent.text = '<@UFIONA> ask how do I set up ODS?';
        callLLM.mockResolvedValueOnce({ metadata: null, botText: 'answer', systemPromptVersion: 'v1' });
        mockClient.chat.postEphemeral.mockRejectedValueOnce(
          Object.assign(new Error('invalid_blocks'), { name: 'SlackAPIError' }),
        );
      });

      it('records post_failed for the turn', async () => {
        await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

        expect(recordInteraction).toHaveBeenCalledTimes(1);
        expect(recordInteraction).toHaveBeenCalledWith(
          expect.objectContaining({ interactionType: 'app_mention', status: 'error', errorType: 'post_failed' }),
        );
      });

      it('posts no public warning, only a private delivery-failure notice', async () => {
        await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

        expect(mockSay).not.toHaveBeenCalled();
        expect(mockClient.chat.postEphemeral).toHaveBeenCalledTimes(2);
        expect(mockClient.chat.postEphemeral.mock.calls[1][0]).toEqual(
          expect.objectContaining({ user: 'U456', text: expect.stringContaining("couldn't deliver") }),
        );
      });

      it('does not capture the undelivered answer', async () => {
        await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

        expect(captureConversation).not.toHaveBeenCalled();
      });

      it('releases the response slot so a retry runs the pipeline again', async () => {
        await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });
        await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

        expect(rollbackFinalization).toHaveBeenCalledWith('C123:1234567890.000001');
        expect(callLLM).toHaveBeenCalledTimes(2);
      });
    });

    it('captures a delivered ask answer', async () => {
      mockEvent.text = '<@UFIONA> ask how do I set up ODS?';
      callLLM.mockResolvedValueOnce({ metadata: null, botText: 'answer', systemPromptVersion: 'v1' });

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(captureConversation).toHaveBeenCalledWith(
        expect.objectContaining({ entryPoint: 'app_mention', botResponse: 'answer' }),
      );
    });

    // A bare `ask` used to reach the LLM as the question "ask", answered in the
    // channel for everyone, on the keyword that promises a private answer.
    it.each([
      'ask',
      'ASK',
      'ask   ',
      'fiona ask',
    ])('answers a bare "@fiona %s" with help, not the LLM', async (text) => {
      mockEvent.text = `<@UFIONA> ${text}`;

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(callLLM).not.toHaveBeenCalled();
      expect(mockClient.chat.postEphemeral).toHaveBeenCalledTimes(1);
      expect(mockClient.chat.postEphemeral.mock.calls[0][0].text).toContain('Available commands');
      expect(mockSay).not.toHaveBeenCalled();
    });

    it('responds with search results when mention text starts with "search "', async () => {
      mockEvent.text = '<@UFIONA> search Data Standard 6.0';

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(mockClient.chat.postEphemeral).toHaveBeenCalledTimes(1);
      const payload = mockClient.chat.postEphemeral.mock.calls[0][0];
      expect(payload).toMatchObject({
        channel: 'C123',
        user: 'U456',
      });
      expect(payload).not.toHaveProperty('thread_ts');
      expect(mockSay).not.toHaveBeenCalled();
      expect(callLLM).not.toHaveBeenCalled();
    });

    it('keeps search results in-thread when the app mention occurs inside a thread', async () => {
      mockEvent.text = '<@UFIONA> search Data Standard 6.0';
      mockEvent.thread_ts = '1234567890.000000';

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(mockClient.chat.postEphemeral).toHaveBeenCalledTimes(1);
      expect(mockClient.chat.postEphemeral).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: 'C123',
          user: 'U456',
          thread_ts: '1234567890.000000',
        }),
      );
      expect(mockSay).not.toHaveBeenCalled();
      expect(callLLM).not.toHaveBeenCalled();
    });

    it('responds with help text when mention text is "fiona help"', async () => {
      mockEvent.text = '<@UFIONA> fiona help';

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(mockClient.chat.postEphemeral).toHaveBeenCalledTimes(1);
      expect(mockClient.chat.postEphemeral.mock.calls[0][0].text).toContain('Available commands');
      expect(callLLM).not.toHaveBeenCalled();
    });

    it('keyword command response does not invoke the LLM', async () => {
      mockEvent.text = '<@UFIONA> help';

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(mockClient.chat.postEphemeral).toHaveBeenCalledTimes(1);
      expect(callLLM).not.toHaveBeenCalled();
      // Telemetry recording via the handleInteractionWithTelemetry finally block
      // is covered in tests/agent/interaction-telemetry.test.js.
    });

    it('answers "@fiona fiona ask <question>" ephemerally too', async () => {
      mockEvent.text = '<@UFIONA> fiona ask how do I set up ODS?';

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(callLLM).toHaveBeenCalledTimes(1);
      expect(mockClient.chat.postEphemeral).toHaveBeenCalledTimes(1);
      expect(mockSay).not.toHaveBeenCalled();
    });

    // AI-217: with escalation off the keyword is no longer a command, so the
    // mention is answered by the LLM like any other question.
    it('answers "escalate" with the LLM instead of escalating when escalation is off', async () => {
      delete process.env.ESCALATION_ENABLED;
      mockEvent.text = '<@UFIONA> escalate';

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(escalateViaSay).not.toHaveBeenCalled();
      expect(callLLM).toHaveBeenCalled();
    });

    it('escalates via escalateViaSay when mention is exactly "escalate"', async () => {
      mockEvent.text = '<@UFIONA> escalate';

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(escalateViaSay).toHaveBeenCalledTimes(1);
      expect(escalateViaSay).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'mention_escalate',
          channelId: 'C123',
          userId: 'U456',
          threadTs: '1234567890.000001',
          messageTs: '1234567890.000001',
          say: expect.any(Function),
        }),
      );
      expect(callLLM).not.toHaveBeenCalled();
    });

    // say is bound to the thread once, at the top of the callback (AI-198), so
    // every keyword path receives the wrapper rather than Bolt's raw say().
    it('hands keyword handlers a say() that posts into the thread', async () => {
      mockEvent.text = '<@UFIONA> escalate';
      mockEvent.thread_ts = '1234567890.000000';

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      const { say } = escalateViaSay.mock.calls[0][0];
      await say('plain');
      await say({ text: 'object', blocks: [] });
      expect(mockSay).toHaveBeenNthCalledWith(1, { text: 'plain', thread_ts: '1234567890.000000' });
      expect(mockSay).toHaveBeenNthCalledWith(2, { text: 'object', blocks: [], thread_ts: '1234567890.000000' });
    });

    it('does not escalate a rate-limited user mentioning "escalate"', async () => {
      checkRateLimit.mockReturnValueOnce({ allowed: false, retryAfterMs: 60000 });
      mockEvent.text = '<@UFIONA> escalate';

      await appMentionCallback({ event: mockEvent, client: mockClient, logger: mockLogger, say: mockSay });

      expect(escalateViaSay).not.toHaveBeenCalled();
    });
  });
});
