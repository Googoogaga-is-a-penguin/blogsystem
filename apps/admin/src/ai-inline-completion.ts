import {
  DEFAULT_AI_COMPLETION_LIMITS,
  type AiCompletionProvider
} from "@blog-system/content-core";

import {
  api,
  type AiCompletionConfigPayload,
  type AiProofreadIssue
} from "./api";
import { getCachedMathPairs } from "./markdown-math-scanner";
import { getSnippetLanguageFromMathPairs } from "./snippet-context";

export interface AiCompletionLimits {
  inlinePrefixChars: number;
  inlineSuffixChars: number;
  inlineDebounceMs: number;
  proofreadContextChars: number;
  proofreadMaxParagraphChars: number;
  proofreadIdleDebounceMs: number;
  proofreadExitDebounceMs: number;
}

export interface AiCompletionStatus {
  enabled: boolean;
  provider?: AiCompletionProvider;
  model: string;
  baseUrl: string;
  inlineCompletion: boolean;
  autoProofread: boolean;
  limits: AiCompletionLimits;
}

export interface AiCompletionRequestInput {
  prefix: string;
  suffix: string;
  language: "markdown" | "latex";
}

export interface AiProofreadRequestInput {
  paragraph: string;
  contextBefore?: string;
  contextAfter?: string;
}

const DEFAULT_LIMITS: AiCompletionLimits = {
  inlinePrefixChars: DEFAULT_AI_COMPLETION_LIMITS.inlinePrefixChars,
  inlineSuffixChars: DEFAULT_AI_COMPLETION_LIMITS.inlineSuffixChars,
  inlineDebounceMs: DEFAULT_AI_COMPLETION_LIMITS.inlineDebounceMs,
  proofreadContextChars: DEFAULT_AI_COMPLETION_LIMITS.proofreadContextChars,
  proofreadMaxParagraphChars: DEFAULT_AI_COMPLETION_LIMITS.proofreadMaxParagraphChars,
  proofreadIdleDebounceMs: DEFAULT_AI_COMPLETION_LIMITS.proofreadIdleDebounceMs,
  proofreadExitDebounceMs: DEFAULT_AI_COMPLETION_LIMITS.proofreadExitDebounceMs
};

const DISABLED_STATUS: AiCompletionStatus = {
  enabled: false,
  provider: "openai",
  model: "",
  baseUrl: "",
  inlineCompletion: false,
  autoProofread: false,
  limits: DEFAULT_LIMITS
};

let cachedStatus: AiCompletionStatus | null = null;
let refreshInFlight = false;
let lastRefreshFailedAt: number | null = null;
const STATUS_RETRY_AFTER_FAILURE_MS = 30_000;
const statusListeners = new Set<(status: AiCompletionStatus | null) => void>();

function notifyStatusListeners(): void {
  for (const listener of statusListeners) {
    listener(cachedStatus);
  }
}

export function subscribeAiCompletionStatus(
  listener: (status: AiCompletionStatus | null) => void
): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

export function applyAiCompletionPayload(payload: AiCompletionConfigPayload): AiCompletionStatus {
  cachedStatus = {
    enabled: payload.status.enabled,
    provider: payload.status.provider ?? payload.value.provider,
    model: payload.status.model,
    baseUrl: payload.status.baseUrl,
    inlineCompletion: payload.status.enabled && payload.value.inlineCompletion !== false,
    autoProofread: payload.status.enabled && payload.value.autoProofread !== false,
    limits: {
      inlinePrefixChars:
        payload.value.inlinePrefixChars ?? DEFAULT_AI_COMPLETION_LIMITS.inlinePrefixChars,
      inlineSuffixChars:
        payload.value.inlineSuffixChars ?? DEFAULT_AI_COMPLETION_LIMITS.inlineSuffixChars,
      inlineDebounceMs:
        payload.value.inlineDebounceMs ?? DEFAULT_AI_COMPLETION_LIMITS.inlineDebounceMs,
      proofreadContextChars:
        payload.value.proofreadContextChars ?? DEFAULT_AI_COMPLETION_LIMITS.proofreadContextChars,
      proofreadMaxParagraphChars:
        payload.value.proofreadMaxParagraphChars ??
        DEFAULT_AI_COMPLETION_LIMITS.proofreadMaxParagraphChars,
      proofreadIdleDebounceMs:
        payload.value.proofreadIdleDebounceMs ??
        DEFAULT_AI_COMPLETION_LIMITS.proofreadIdleDebounceMs,
      proofreadExitDebounceMs:
        payload.value.proofreadExitDebounceMs ??
        DEFAULT_AI_COMPLETION_LIMITS.proofreadExitDebounceMs
    }
  };
  lastRefreshFailedAt = null;
  notifyStatusListeners();
  return cachedStatus;
}

export function getAiCompletionStatus(): AiCompletionStatus | null {
  return cachedStatus;
}

export function refreshAiCompletionStatus(): Promise<void> {
  if (refreshInFlight) {
    return Promise.resolve();
  }
  refreshInFlight = true;
  return api
    .getAiCompletionConfig()
    .then((payload) => {
      applyAiCompletionPayload(payload);
    })
    .catch((error: unknown) => {
      console.debug("AI completion status unavailable; treating it as disabled.", error);
      cachedStatus = DISABLED_STATUS;
      lastRefreshFailedAt = Date.now();
      notifyStatusListeners();
    })
    .finally(() => {
      refreshInFlight = false;
    });
}

/**
 * Self-healing status access for request paths: a previously failed refresh
 * (e.g. the page loaded while the dev server was restarting) must not disable
 * completion for the page's whole lifetime — retry in the background and use
 * whatever the next refresh finds.
 */
export function getAiCompletionStatusWithRetry(): AiCompletionStatus | null {
  if (
    lastRefreshFailedAt !== null &&
    Date.now() - lastRefreshFailedAt >= STATUS_RETRY_AFTER_FAILURE_MS
  ) {
    lastRefreshFailedAt = Date.now();
    void refreshAiCompletionStatus();
  }
  return cachedStatus;
}

export function isAiInlineCompletionEnabled(): boolean {
  const status = getAiCompletionStatusWithRetry();
  return Boolean(status?.enabled && status.inlineCompletion);
}

export function isAiAutoProofreadEnabled(): boolean {
  const status = getAiCompletionStatusWithRetry();
  return Boolean(status?.enabled && status.autoProofread);
}

/**
 * Pure context extraction shared by the CodeMirror inline completion
 * integrations: prefix/suffix around the caret plus markdown vs latex language
 * derived from the cached math pairs.
 */
export function getAiCompletionLimits(): AiCompletionLimits {
  return cachedStatus?.limits ?? DEFAULT_LIMITS;
}

export function buildAiCompletionRequestInput(
  fullText: string,
  offset: number,
  lineNumber: number,
  column: number
): AiCompletionRequestInput {
  const limits = getAiCompletionLimits();
  const prefixStartOffset = Math.max(0, offset - limits.inlinePrefixChars);
  const suffixEndOffset = Math.min(fullText.length, offset + limits.inlineSuffixChars);
  return {
    prefix: fullText.slice(prefixStartOffset, offset),
    suffix: fullText.slice(offset, suffixEndOffset),
    language: getSnippetLanguageFromMathPairs(getCachedMathPairs(), lineNumber, column)
  };
}

/**
 * Shared request wrapper: resolves to the completion text, or null when the
 * server returned an empty completion, was aborted, or failed.
 */
export async function requestAiCompletionText(
  input: AiCompletionRequestInput,
  signal?: AbortSignal
): Promise<string | null> {
  try {
    const { completion } = await api.requestAiInlineCompletion(input, { signal });
    return completion.length > 0 ? completion : null;
  } catch (error) {
    if (signal?.aborted) {
      return null;
    }
    console.debug("AI inline completion request failed.", error);
    return null;
  }
}

export async function requestAiParagraphProofread(
  input: AiProofreadRequestInput,
  signal?: AbortSignal
): Promise<AiProofreadIssue[] | null> {
  try {
    const { issues } = await api.requestAiProofread(input, { signal });
    return issues;
  } catch (error) {
    if (signal?.aborted) {
      return null;
    }
    console.debug("AI paragraph proofread request failed.", error);
    return null;
  }
}
