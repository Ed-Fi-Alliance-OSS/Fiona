// SPDX-License-Identifier: Apache-2.0
// Licensed to the Ed-Fi Alliance under one or more agreements.
// The Ed-Fi Alliance licenses this file to you under the Apache License, Version 2.0.
// See the LICENSE and NOTICES files in the project root for more information.

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

// Mock the LLM caller and rate limiter before importing the module under test.
// Every mock is created out here, not inside its factory: a worker that already
// ran another file mocking the same module re-evaluates the factory, and an
// inline jest.fn() would then exist twice, so the test would see 0 calls (CI only).
const mockRecordInteraction = jest.fn().mockResolvedValue(undefined);
const mockCallLLM = jest.fn().mockResolvedValue({ metadata: null, botText: '', systemPromptVersion: 'v1' });
const mockFinalizeMetadataEnvelope = jest.fn();
const mockCaptureConversation = jest.fn().mockResolvedValue(undefined);
const mockCheckRateLimit = jest.fn().mockReturnValue({ allowed: true, retryAfterMs: 0 });
const mockBuildThreadHistory = jest
  .fn()
  .mockImplementation((_client, _channel, _ts, { currentText = null } = {}) =>
    Promise.resolve(currentText ? [{ role: 'user', content: currentText }] : []),
  );
const mockShouldFinalize = jest.fn().mockReturnValue(true);
const mockRollbackFinalization = jest.fn();
const mockEscalateViaSay = jest.fn().mockResolvedValue(undefined);

jest.unstable_mockModule('../../../src/agent/interaction-store.js', () => ({
  recordInteraction: mockRecordInteraction,
}));

jest.unstable_mockModule('../../../src/agent/llm-caller.js', () => ({
  callLLM: mockCallLLM,
  finalizeMetadataEnvelope: mockFinalizeMetadataEnvelope,
  handleMetadataTimeout: jest.fn(),
  searchForSources: jest.fn().mockResolvedValue([]),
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

jest.unstable_mockModule('../../../src/agent/conversation-capture-store.js', () => ({
  captureConversation: mockCaptureConversation,
}));

jest.unstable_mockModule('../../../src/agent/rate-limiter.js', () => ({
  checkRateLimit: mockCheckRateLimit,
  rateLimitMessage: jest.fn((retryAfterMs) => {
    const minutes = Math.ceil(retryAfterMs / 60000);
    return `:no_entry: You've reached the request limit. Please wait ${minutes} minute${minutes !== 1 ? 's' : ''} before trying again.`;
  }),
}));

// Simulate the real fallback behaviour: when history is empty, return [currentText as user message].
jest.unstable_mockModule('../../../src/agent/thread-history.js', () => ({
  buildThreadHistory: mockBuildThreadHistory,
}));

jest.unstable_mockModule('../../../src/agent/utils/idempotent-finalize.js', () => ({
  generateResponseId: jest.fn().mockReturnValue('C123:1234567890.000000'),
  shouldFinalize: mockShouldFinalize,
  rollbackFinalization: mockRollbackFinalization,
}));

jest.unstable_mockModule('../../../src/agent/escalation.js', () => ({
  escalateViaSay: mockEscalateViaSay,
}));

const { message: messageHandler } = await import('../../../src/listeners/assistant/message.js');
const { escalateViaSay } = await import('../../../src/agent/escalation.js');
const { callLLM, finalizeMetadataEnvelope } = await import('../../../src/agent/llm-caller.js');
const { checkRateLimit } = await import('../../../src/agent/rate-limiter.js');
const { buildThreadHistory } = await import('../../../src/agent/thread-history.js');
const { shouldFinalize, rollbackFinalization } = await import('../../../src/agent/utils/idempotent-finalize.js');
const { recordInteraction } = await import('../../../src/agent/interaction-store.js');
const { captureConversation } = await import('../../../src/agent/conversation-capture-store.js');

describe('message (assistant thread handler)', () => {
  let mockSay;
  let mockLogger;
  let mockSetStatus;
  let mockStreamer;
  let mockClient;
  let mockContext;
  let mockMessage;

  beforeEach(() => {
    jest.clearAllMocks();
    shouldFinalize.mockReturnValue(true);

    mockSay = jest.fn().mockResolvedValue(undefined);
    mockLogger = { error: jest.fn(), info: jest.fn() };
    mockSetStatus = jest.fn().mockResolvedValue(undefined);
    mockStreamer = {
      append: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn().mockResolvedValue(undefined),
    };
    mockClient = {
      chatStream: jest.fn().mockReturnValue(mockStreamer),
    };
    mockContext = {
      userId: 'U123',
      teamId: 'T123',
    };
    mockMessage = {
      channel: 'C123',
      thread_ts: '1234567890.000000',
      text: 'What is Ed-Fi?',
    };
  });

  it('returns silently when thread_ts is absent', async () => {
    delete mockMessage.thread_ts;

    await messageHandler({
      client: mockClient,
      context: mockContext,
      logger: mockLogger,
      message: mockMessage,
      say: mockSay,
      setStatus: mockSetStatus,
    });

    expect(mockSay).not.toHaveBeenCalled();
    expect(callLLM).not.toHaveBeenCalled();
  });

  it('returns silently when thread_ts is falsy', async () => {
    mockMessage.thread_ts = '';

    await messageHandler({
      client: mockClient,
      context: mockContext,
      logger: mockLogger,
      message: mockMessage,
      say: mockSay,
      setStatus: mockSetStatus,
    });

    expect(mockSay).not.toHaveBeenCalled();
    expect(callLLM).not.toHaveBeenCalled();
  });

  it('sends an introduction when text is absent', async () => {
    delete mockMessage.text;

    await messageHandler({
      client: mockClient,
      context: mockContext,
      logger: mockLogger,
      message: mockMessage,
      say: mockSay,
      setStatus: mockSetStatus,
    });

    expect(mockSay).toHaveBeenCalledTimes(1);
    expect(mockSay.mock.calls[0][0]).toContain("I'm Fiona");
    // Ed-Fi terminology guidelines (AI-225): never "Ed-Fi" on its own.
    expect(mockSay.mock.calls[0][0]).toContain(
      "the Ed-Fi Data Standard, the Ed-Fi Technology Suite, or the Ed-Fi Alliance's documentation",
    );
    expect(callLLM).not.toHaveBeenCalled();
  });

  it('sends an introduction when text is an empty string', async () => {
    mockMessage.text = '';

    await messageHandler({
      client: mockClient,
      context: mockContext,
      logger: mockLogger,
      message: mockMessage,
      say: mockSay,
      setStatus: mockSetStatus,
    });

    expect(mockSay).toHaveBeenCalledTimes(1);
    expect(mockSay.mock.calls[0][0]).toContain("I'm Fiona");
    // Ed-Fi terminology guidelines (AI-225): never "Ed-Fi" on its own.
    expect(mockSay.mock.calls[0][0]).toContain(
      "the Ed-Fi Data Standard, the Ed-Fi Technology Suite, or the Ed-Fi Alliance's documentation",
    );
    expect(callLLM).not.toHaveBeenCalled();
  });

  it('sends an introduction when text is whitespace only', async () => {
    mockMessage.text = '   ';

    await messageHandler({
      client: mockClient,
      context: mockContext,
      logger: mockLogger,
      message: mockMessage,
      say: mockSay,
      setStatus: mockSetStatus,
    });

    expect(mockSay).toHaveBeenCalledTimes(1);
    expect(mockSay.mock.calls[0][0]).toContain("I'm Fiona");
    // Ed-Fi terminology guidelines (AI-225): never "Ed-Fi" on its own.
    expect(mockSay.mock.calls[0][0]).toContain(
      "the Ed-Fi Data Standard, the Ed-Fi Technology Suite, or the Ed-Fi Alliance's documentation",
    );
    expect(callLLM).not.toHaveBeenCalled();
  });

  it('sends an introduction when text contains only a Slack mention token', async () => {
    mockMessage.text = '<@U0AJYKA5S4D>';

    await messageHandler({
      client: mockClient,
      context: mockContext,
      logger: mockLogger,
      message: mockMessage,
      say: mockSay,
      setStatus: mockSetStatus,
    });

    expect(mockSay).toHaveBeenCalledTimes(1);
    expect(mockSay.mock.calls[0][0]).toContain("I'm Fiona");
    // Ed-Fi terminology guidelines (AI-225): never "Ed-Fi" on its own.
    expect(mockSay.mock.calls[0][0]).toContain(
      "the Ed-Fi Data Standard, the Ed-Fi Technology Suite, or the Ed-Fi Alliance's documentation",
    );
    expect(callLLM).not.toHaveBeenCalled();
  });

  it('sends an introduction when text is only mention tokens and whitespace', async () => {
    mockMessage.text = '  <@U0AJYKA5S4D>  <@U99999>  ';

    await messageHandler({
      client: mockClient,
      context: mockContext,
      logger: mockLogger,
      message: mockMessage,
      say: mockSay,
      setStatus: mockSetStatus,
    });

    expect(mockSay).toHaveBeenCalledTimes(1);
    expect(mockSay.mock.calls[0][0]).toContain("I'm Fiona");
    // Ed-Fi terminology guidelines (AI-225): never "Ed-Fi" on its own.
    expect(mockSay.mock.calls[0][0]).toContain(
      "the Ed-Fi Data Standard, the Ed-Fi Technology Suite, or the Ed-Fi Alliance's documentation",
    );
    expect(callLLM).not.toHaveBeenCalled();
  });

  it('calls checkRateLimit with the user ID', async () => {
    await messageHandler({
      client: mockClient,
      context: mockContext,
      logger: mockLogger,
      message: mockMessage,
      say: mockSay,
      setStatus: mockSetStatus,
    });

    expect(checkRateLimit).toHaveBeenCalledWith('U123');
  });

  it('sends a rate limit message and returns early when user is rate limited', async () => {
    checkRateLimit.mockReturnValueOnce({ allowed: false, retryAfterMs: 90000 });

    await messageHandler({
      client: mockClient,
      context: mockContext,
      logger: mockLogger,
      message: mockMessage,
      say: mockSay,
      setStatus: mockSetStatus,
    });

    expect(recordInteraction).toHaveBeenCalledTimes(1);
    expect(recordInteraction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'U123',
        rateLimited: true,
        status: 'error',
        errorType: 'rate_limited',
      }),
    );

    expect(mockSay).toHaveBeenCalledTimes(1);
    const [msg] = mockSay.mock.calls[0];
    expect(msg).toContain('request limit');
    expect(callLLM).not.toHaveBeenCalled();

    // recordInteraction is fired before say() but not awaited — say() is not blocked on the Cosmos write
    expect(recordInteraction.mock.invocationCallOrder[0]).toBeLessThan(mockSay.mock.invocationCallOrder[0]);
  });

  it('calls callLLM for a normal message', async () => {
    await messageHandler({
      client: mockClient,
      context: mockContext,
      logger: mockLogger,
      message: mockMessage,
      say: mockSay,
      setStatus: mockSetStatus,
    });

    expect(callLLM).toHaveBeenCalledTimes(1);
  });

  it('strips Slack mention tokens before passing text to the LLM', async () => {
    mockMessage.text = '<@U0AJYKA5S4D> What is Ed-Fi?';

    await messageHandler({
      client: mockClient,
      context: mockContext,
      logger: mockLogger,
      message: mockMessage,
      say: mockSay,
      setStatus: mockSetStatus,
    });

    const [, prompts] = callLLM.mock.calls[0];
    expect(prompts[0].content).toBe('What is Ed-Fi?');
  });

  it('sends a warning and logs error when an exception occurs', async () => {
    const error = new Error('LLM failure');
    callLLM.mockRejectedValueOnce(error);

    await messageHandler({
      client: mockClient,
      context: mockContext,
      logger: mockLogger,
      message: mockMessage,
      say: mockSay,
      setStatus: mockSetStatus,
    });

    expect(mockLogger.error).toHaveBeenCalled();
    expect(mockSay).toHaveBeenCalledWith(expect.stringContaining(':warning:'));
  });

  describe('thread history integration', () => {
    it('passes the stripped text as currentText to buildThreadHistory', async () => {
      mockMessage.text = '<@U0AJYKA5S4D> What is Ed-Fi?';

      await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      expect(buildThreadHistory).toHaveBeenCalledWith(
        mockClient,
        'C123',
        '1234567890.000000',
        expect.objectContaining({ currentText: 'What is Ed-Fi?' }),
      );
    });

    it('passes the logger to buildThreadHistory', async () => {
      await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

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
        { role: 'user', content: 'What is Ed-Fi?' },
      ]);

      await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      const [, prompts] = callLLM.mock.calls[0];
      expect(prompts).toHaveLength(3);
      expect(prompts[prompts.length - 1]).toEqual({ role: 'user', content: 'What is Ed-Fi?' });
    });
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

      await await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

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

      await await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      const { blocks } = mockStreamer.stop.mock.calls[0][0];
      expect(sectionBlocks(blocks)).toHaveLength(0);
      expect(blocks.map((block) => block.type)).toEqual(['context_actions']);
    });

    it('posts the answer without a Sources block when there are no sources', async () => {
      callLLM.mockResolvedValueOnce({ metadata: null, botText: 'answer', systemPromptVersion: 'v1' });

      await await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      const { blocks } = mockStreamer.stop.mock.calls[0][0];
      expect(blocks.map((block) => block.type)).toEqual(['context_actions']);
    });

    it('renders the Sources block only once when the same response is delivered twice', async () => {
      callLLM.mockResolvedValue({ metadata: readyMetadata(), botText: 'A [1]', systemPromptVersion: 'v1' });
      shouldFinalize.mockReturnValueOnce(true).mockReturnValueOnce(false);

      await await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });
      await await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      expect(mockStreamer.stop).toHaveBeenCalledTimes(1);
      expect(sectionBlocks(mockStreamer.stop.mock.calls[0][0].blocks)).toHaveLength(1);
    });
  });

  it('skips streamer.stop when shouldFinalize returns false', async () => {
    shouldFinalize.mockReturnValueOnce(false);

    await messageHandler({
      client: mockClient,
      context: mockContext,
      logger: mockLogger,
      message: mockMessage,
      say: mockSay,
      setStatus: mockSetStatus,
    });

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

    await messageHandler({
      client: mockClient,
      context: mockContext,
      logger: mockLogger,
      message: mockMessage,
      say: mockSay,
      setStatus: mockSetStatus,
    });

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

    await messageHandler({
      client: mockClient,
      context: mockContext,
      logger: mockLogger,
      message: mockMessage,
      say: mockSay,
      setStatus: mockSetStatus,
    });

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

    await messageHandler({
      client: mockClient,
      context: mockContext,
      logger: mockLogger,
      message: mockMessage,
      say: mockSay,
      setStatus: mockSetStatus,
    });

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

    await messageHandler({
      client: mockClient,
      context: mockContext,
      logger: mockLogger,
      message: mockMessage,
      say: mockSay,
      setStatus: mockSetStatus,
    });

    expect(finalizeMetadataEnvelope).toHaveBeenCalledWith(metadata);
  });

  it('passes logger to shouldFinalize', async () => {
    await messageHandler({
      client: mockClient,
      context: mockContext,
      logger: mockLogger,
      message: mockMessage,
      say: mockSay,
      setStatus: mockSetStatus,
    });

    expect(shouldFinalize).toHaveBeenCalledWith(expect.any(String), mockLogger);
  });

  it('rolls back finalization when streamer.stop throws', async () => {
    shouldFinalize.mockReturnValueOnce(true);
    mockStreamer.stop.mockRejectedValueOnce(new Error('stop failed'));

    await messageHandler({
      client: mockClient,
      context: mockContext,
      logger: mockLogger,
      message: mockMessage,
      say: mockSay,
      setStatus: mockSetStatus,
    });

    expect(rollbackFinalization).toHaveBeenCalledWith('C123:1234567890.000000');
    expect(mockLogger.error).toHaveBeenCalled();
  });

  it('does not roll back when shouldFinalize returns false (no slot was claimed)', async () => {
    shouldFinalize.mockReturnValueOnce(false);

    await messageHandler({
      client: mockClient,
      context: mockContext,
      logger: mockLogger,
      message: mockMessage,
      say: mockSay,
      setStatus: mockSetStatus,
    });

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
      await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      expect(captureConversation).toHaveBeenCalledTimes(1);
      const call = captureConversation.mock.calls[0][0];
      expect(call.userId).toBe(mockContext.userId);
      expect(call.channelId).toBe(mockMessage.channel);
      expect(call.entryPoint).toBe('assistant_message');
      expect(call.botResponse).toBe('Bot answer here.');
      expect(call.llmProvider).toBe('perplexity');
      expect(call.teamId).toBeDefined();
      expect(call.llmModel).toBeDefined();
      expect(call.systemPromptVersion).toBe('v1');
    });

    it('does not call captureConversation when callLLM throws', async () => {
      callLLM.mockRejectedValueOnce(new Error('LLM failure'));

      await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      expect(captureConversation).not.toHaveBeenCalled();
    });

    it('does not call captureConversation when shouldFinalize returns false', async () => {
      shouldFinalize.mockReturnValueOnce(false);

      await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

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

    it('responds with help text when message is exactly "help"', async () => {
      mockMessage.text = 'help';

      await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      expect(mockSay).toHaveBeenCalledTimes(1);
      expect(mockSay.mock.calls[0][0]).toContain('Available commands');
      expect(callLLM).not.toHaveBeenCalled();
    });

    it('is case-insensitive for the help keyword', async () => {
      mockMessage.text = 'HELP';

      await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      expect(mockSay).toHaveBeenCalledTimes(1);
      expect(mockSay.mock.calls[0][0]).toContain('Available commands');
      expect(callLLM).not.toHaveBeenCalled();
    });

    it('passes "help me understand X" to the LLM, not treated as command', async () => {
      mockMessage.text = 'help me understand the ODS API';

      await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      expect(callLLM).toHaveBeenCalled();
    });

    it('streams an answer when the message starts with "ask "', async () => {
      mockMessage.text = 'ask how do I set up ODS?';

      await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      expect(callLLM).toHaveBeenCalledTimes(1);
      expect(mockClient.chatStream).toHaveBeenCalled();
      expect(mockSay).not.toHaveBeenCalled();
    });

    it('skips a duplicate ask retry before calling the LLM', async () => {
      shouldFinalize.mockReturnValueOnce(false);
      mockMessage.text = 'ask how do I set up ODS?';

      await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      expect(callLLM).not.toHaveBeenCalled();
      expect(mockClient.chatStream).not.toHaveBeenCalled();
    });

    // AI-250. Checked before the rate limit, as on the @-mention path.
    it('declines an over-long ask privately without touching the rate limit', async () => {
      mockMessage.text = `ask ${'x'.repeat(3001)}`;

      await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      expect(checkRateLimit).not.toHaveBeenCalled();
      expect(callLLM).not.toHaveBeenCalled();
      expect(mockClient.chatStream).not.toHaveBeenCalled();
      expect(mockSay).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('too long') }));
      expect(recordInteraction).toHaveBeenCalledWith(
        expect.objectContaining({
          interactionType: 'assistant_message',
          status: 'error',
          errorType: 'question_too_long',
        }),
      );
    });

    it('strips the "ask" keyword before prompting the LLM', async () => {
      mockMessage.text = 'ask how do I set up ODS?';

      await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      const [, prompts] = callLLM.mock.calls[0];
      expect(prompts).toEqual([{ role: 'user', content: 'how do I set up ODS?' }]);
    });

    // Same markers as @fiona ask, so the question is captured the same way on
    // every surface.
    it('keeps the place of a mention inside an ask question', async () => {
      mockMessage.text = 'ask Can <@UALICE> help with <#C999|ods-help>?';

      await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      const [, prompts] = callLLM.mock.calls[0];
      expect(prompts).toEqual([{ role: 'user', content: 'Can @someone help with #a-channel?' }]);
    });

    it('responds with search results when message starts with "search "', async () => {
      mockMessage.text = 'search Data Standard 6.0';

      await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      expect(mockSay).toHaveBeenCalledTimes(1);
      const sayArg = mockSay.mock.calls[0][0];
      const sayText = typeof sayArg === 'string' ? sayArg : (sayArg?.text ?? '');
      expect(sayText).toMatch(/search results|No sources found/i);
      expect(callLLM).not.toHaveBeenCalled();
    });

    it('responds with help text when message is "fiona help"', async () => {
      mockMessage.text = 'fiona help';

      await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      expect(mockSay).toHaveBeenCalledTimes(1);
      expect(mockSay.mock.calls[0][0]).toContain('Available commands');
      expect(callLLM).not.toHaveBeenCalled();
    });

    it('streams an answer for "fiona ask <question>" too', async () => {
      mockMessage.text = 'fiona ask how do I set up ODS?';

      await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      expect(callLLM).toHaveBeenCalledTimes(1);
      expect(mockSay).not.toHaveBeenCalled();
    });

    it('rate-limited user typing "help" receives rate-limit message, not help text', async () => {
      checkRateLimit.mockReturnValueOnce({ allowed: false, retryAfterMs: 60000 });
      mockMessage.text = 'help';

      await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      expect(mockSay).toHaveBeenCalledTimes(1);
      expect(mockSay.mock.calls[0][0]).toContain('request limit');
      expect(mockSay.mock.calls[0][0]).not.toContain('Available commands');
    });

    it('keyword command response does not invoke the LLM', async () => {
      mockMessage.text = 'help';

      await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      expect(mockSay).toHaveBeenCalledTimes(1);
      expect(callLLM).not.toHaveBeenCalled();
      // Telemetry recording via the handleInteractionWithTelemetry finally block
      // is covered in tests/agent/interaction-telemetry.test.js.
    });

    // AI-217: with escalation off the keyword is no longer a command, so the
    // message is answered by the LLM like any other question.
    it('answers "escalate" with the LLM instead of escalating when escalation is off', async () => {
      delete process.env.ESCALATION_ENABLED;
      mockMessage.text = 'escalate';

      await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      expect(escalateViaSay).not.toHaveBeenCalled();
      expect(callLLM).toHaveBeenCalled();
    });

    it('escalates via escalateViaSay when message is exactly "escalate"', async () => {
      mockMessage.text = 'escalate';

      await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      expect(escalateViaSay).toHaveBeenCalledTimes(1);
      expect(escalateViaSay).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'assistant_escalate',
          channelId: 'C123',
          threadTs: '1234567890.000000',
          say: mockSay,
        }),
      );
      expect(callLLM).not.toHaveBeenCalled();
    });

    it('does not escalate a rate-limited user typing "escalate"', async () => {
      checkRateLimit.mockReturnValueOnce({ allowed: false, retryAfterMs: 60000 });
      mockMessage.text = 'escalate';

      await messageHandler({
        client: mockClient,
        context: mockContext,
        logger: mockLogger,
        message: mockMessage,
        say: mockSay,
        setStatus: mockSetStatus,
      });

      expect(escalateViaSay).not.toHaveBeenCalled();
      expect(mockSay.mock.calls[0][0]).toContain('request limit');
    });
  });
});
