import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import {
  computeAiProofreadRulesSignature,
  DEFAULT_AI_COMPLETION_LIMITS,
  getErrorMessage,
  isAiCompletionProvider,
  isAiOpenAiWireFormat,
  isAiThinkingLevel,
  normalizeAiProofreadRules,
  resolveActiveAiProofreadRules,
  type AiCompletionConfig,
  type AiCompletionProvider,
  type AiOpenAiWireFormat,
  type AiProofreadRule,
  type AiThinkingLevel
} from "@blog-system/content-core";

import {
  getAntigravityAcpStatus,
  loginAntigravityAcp,
  runAntigravityAcpPrompt,
  upgradeAntigravityCli,
  type AcpLoginResult,
  type AcpStatusResult,
  type AcpUpgradeResult
} from "./acp-client.js";
import { ApiError, ConfigValidationError } from "./errors.js";
import {
  DEFAULT_OPENCODE_GO_BASE_URL,
  ensureValidOpenCodeGoCredentials,
  getOpenCodeGoModelSpec,
  listOpenCodeGoModels,
  mapThinkingLevelForOpenCodeGoModel,
  OPENCODE_CLIENT_HEADER,
  OPENCODE_USER_AGENT,
  resolveOpenCodeGoGatewayTarget,
  type OpenCodeSubscriptionStatus
} from "./opencode-go-auth.js";

export { DEFAULT_OPENCODE_GO_BASE_URL };
export type {
  AiCompletionConfig,
  AiCompletionProvider,
  AiOpenAiWireFormat,
  AiThinkingLevel
};

export interface AiCompletionConfigPayload {
  raw: string;
  value: AiCompletionConfig;
}

export interface AiCompletionStatus {
  enabled: boolean;
  provider: AiCompletionProvider;
  model: string;
  baseUrl: string;
}

export interface AiInlineCompletionInput {
  prefix: string;
  suffix: string;
  language: "markdown" | "latex";
  singleLine?: boolean;
}

export interface AiInlineCompletionResult {
  completion: string;
}

export interface AiProofreadInput {
  paragraph: string;
  contextBefore?: string;
  contextAfter?: string;
}

export interface AiProofreadIssue {
  id: string;
  original: string;
  replacement: string;
  reason: string;
  severity: "error" | "warning" | "suggestion";
  offsetFrom: number;
  offsetTo: number;
}

export interface AiProofreadResult {
  issues: AiProofreadIssue[];
}

export interface AiConnectionTestResult {
  ok: boolean;
  provider: AiCompletionProvider;
  model: string;
  latencyMs: number;
  message: string;
}

interface EffectiveAiCompletionSettings {
  enabled: boolean;
  provider: AiCompletionProvider;
  wireFormat: AiOpenAiWireFormat;
  inlineCompletion: boolean;
  autoProofread: boolean;
  baseUrl: string;
  model: string;
  apiKey?: string;
  acpCommand: string;
  acpArgs: string[];
  maxTokens: number;
  proofreadMaxTokens: number;
  proofreadContextChars: number;
  completionThinkingLevel: AiThinkingLevel;
  proofreadThinkingLevel: AiThinkingLevel;
  proofreadRules?: AiProofreadRule[];
}

const AI_COMPLETION_CONFIG_FILE = "ai-completion.local.json";
const AI_COMPLETION_TIMEOUT_MS = 45_000;
const ANTHROPIC_MESSAGES_PATH = "/v1/messages";
const ANTHROPIC_VERSION_HEADER = "2023-06-01";
const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";

// Stable per-process session identifier required by OpenCode Go (`x-opencode-session`)
// so coding-agent requests share routing & prompt-caching affinity.
const OPENCODE_SESSION_ID = `blog-system-${crypto.randomUUID()}`;

const DEFAULT_AI_COMPLETION_CONFIG: Required<
  Pick<
    AiCompletionConfig,
    | "enabled"
    | "baseUrl"
    | "model"
    | "maxTokens"
    | "completionThinkingLevel"
    | "proofreadThinkingLevel"
  >
> = {
  enabled: false,
  baseUrl: DEFAULT_OPENAI_BASE_URL,
  model: "",
  maxTokens: 128,
  completionThinkingLevel: "none",
  proofreadThinkingLevel: "medium"
};

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateAndNormalizeAiConfig(raw: unknown): AiCompletionConfig {
  if (!isObject(raw)) {
    throw new ConfigValidationError("AI completion config must be an object.");
  }

  if (typeof raw.enabled !== "boolean") {
    throw new ConfigValidationError('AI completion config requires "enabled" to be a boolean.');
  }

  if (typeof raw.baseUrl !== "string") {
    throw new ConfigValidationError('AI completion config requires "baseUrl" to be a string.');
  }

  if (typeof raw.model !== "string") {
    throw new ConfigValidationError('AI completion config requires "model" to be a string.');
  }

  if (raw.apiKey !== undefined && typeof raw.apiKey !== "string") {
    throw new ConfigValidationError('AI completion config requires "apiKey" to be a string when provided.');
  }

  if (raw.provider !== undefined && !isAiCompletionProvider(raw.provider)) {
    throw new ConfigValidationError(
      'AI completion config requires "provider" to be "openai", "opencode-go", "antigravity-acp", or "anthropic" when provided.'
    );
  }

  if (raw.wireFormat !== undefined && !isAiOpenAiWireFormat(raw.wireFormat)) {
    throw new ConfigValidationError(
      'AI completion config requires "wireFormat" to be "chat", "completions", or "responses" when provided.'
    );
  }

  if (raw.inlineCompletion !== undefined && typeof raw.inlineCompletion !== "boolean") {
    throw new ConfigValidationError(
      'AI completion config requires "inlineCompletion" to be a boolean when provided.'
    );
  }

  if (raw.autoProofread !== undefined && typeof raw.autoProofread !== "boolean") {
    throw new ConfigValidationError(
      'AI completion config requires "autoProofread" to be a boolean when provided.'
    );
  }

  if (raw.acpCommand !== undefined && typeof raw.acpCommand !== "string") {
    throw new ConfigValidationError(
      'AI completion config requires "acpCommand" to be a string when provided.'
    );
  }

  if (
    raw.acpArgs !== undefined &&
    (!Array.isArray(raw.acpArgs) || !raw.acpArgs.every((entry) => typeof entry === "string"))
  ) {
    throw new ConfigValidationError(
      'AI completion config requires "acpArgs" to be an array of strings when provided.'
    );
  }

  const numericLimitKeys = [
    "maxTokens",
    "proofreadMaxTokens",
    "inlinePrefixChars",
    "inlineSuffixChars",
    "inlineDebounceMs",
    "proofreadContextChars",
    "proofreadMaxParagraphChars",
    "proofreadIdleDebounceMs",
    "proofreadExitDebounceMs"
  ] as const;
  for (const key of numericLimitKeys) {
    if (raw[key] !== undefined && (typeof raw[key] !== "number" || !Number.isFinite(raw[key]))) {
      throw new ConfigValidationError(`AI completion config requires "${key}" to be a finite number when provided.`);
    }
  }

  if (raw.completionThinkingLevel !== undefined && !isAiThinkingLevel(raw.completionThinkingLevel)) {
    throw new ConfigValidationError(
      'AI completion config requires "completionThinkingLevel" to be "none", "low", "medium", "high", or "xhigh" when provided.'
    );
  }

  if (raw.proofreadThinkingLevel !== undefined && !isAiThinkingLevel(raw.proofreadThinkingLevel)) {
    throw new ConfigValidationError(
      'AI completion config requires "proofreadThinkingLevel" to be "none", "low", "medium", "high", or "xhigh" when provided.'
    );
  }

  if (raw.proofreadRules !== undefined) {
    if (!Array.isArray(raw.proofreadRules)) {
      throw new ConfigValidationError(
        'AI completion config requires "proofreadRules" to be an array when provided.'
      );
    }
    for (const entry of raw.proofreadRules) {
      if (typeof entry === "string") {
        continue;
      }
      if (!isObject(entry) || typeof entry.text !== "string") {
        throw new ConfigValidationError(
          'AI completion config requires each entry in "proofreadRules" to be a string or an object with a string "text" field.'
        );
      }
      if (entry.id !== undefined && typeof entry.id !== "string") {
        throw new ConfigValidationError(
          'AI completion config requires "proofreadRules[].id" to be a string when provided.'
        );
      }
      if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") {
        throw new ConfigValidationError(
          'AI completion config requires "proofreadRules[].enabled" to be a boolean when provided.'
        );
      }
    }
  }

  const normalized: AiCompletionConfig = {
    enabled: raw.enabled,
    baseUrl: raw.baseUrl,
    model: raw.model
  };

  // Only persist `apiKey` for API-key providers (OpenAI / Anthropic).
  // OpenCode Go and Antigravity ACP authenticate via browser OAuth without API keys.
  const effectiveProvider = raw.provider;
  if (
    raw.apiKey !== undefined &&
    effectiveProvider !== "opencode-go" &&
    effectiveProvider !== "antigravity-acp"
  ) {
    normalized.apiKey = raw.apiKey;
  }
  if (raw.provider !== undefined) {
    normalized.provider = raw.provider;
  }
  if (raw.wireFormat !== undefined) {
    normalized.wireFormat = raw.wireFormat;
  }
  if (raw.inlineCompletion !== undefined) {
    normalized.inlineCompletion = raw.inlineCompletion;
  }
  if (raw.autoProofread !== undefined) {
    normalized.autoProofread = raw.autoProofread;
  }
  if (raw.acpCommand !== undefined) {
    normalized.acpCommand = raw.acpCommand;
  }
  if (raw.acpArgs !== undefined) {
    normalized.acpArgs = [...raw.acpArgs];
  }
  if (typeof raw.maxTokens === "number") {
    normalized.maxTokens = raw.maxTokens;
  }
  if (typeof raw.proofreadMaxTokens === "number") {
    normalized.proofreadMaxTokens = raw.proofreadMaxTokens;
  }
  if (typeof raw.inlinePrefixChars === "number") {
    normalized.inlinePrefixChars = raw.inlinePrefixChars;
  }
  if (typeof raw.inlineSuffixChars === "number") {
    normalized.inlineSuffixChars = raw.inlineSuffixChars;
  }
  if (typeof raw.inlineDebounceMs === "number") {
    normalized.inlineDebounceMs = raw.inlineDebounceMs;
  }
  if (typeof raw.proofreadContextChars === "number") {
    normalized.proofreadContextChars = raw.proofreadContextChars;
  }
  if (typeof raw.proofreadMaxParagraphChars === "number") {
    normalized.proofreadMaxParagraphChars = raw.proofreadMaxParagraphChars;
  }
  if (typeof raw.proofreadIdleDebounceMs === "number") {
    normalized.proofreadIdleDebounceMs = raw.proofreadIdleDebounceMs;
  }
  if (typeof raw.proofreadExitDebounceMs === "number") {
    normalized.proofreadExitDebounceMs = raw.proofreadExitDebounceMs;
  }
  if (raw.completionThinkingLevel !== undefined) {
    normalized.completionThinkingLevel = raw.completionThinkingLevel;
  }
  if (raw.proofreadThinkingLevel !== undefined) {
    normalized.proofreadThinkingLevel = raw.proofreadThinkingLevel;
  }
  if (Array.isArray(raw.proofreadRules)) {
    const normalizedRules = normalizeAiProofreadRules(raw.proofreadRules);
    if (normalizedRules !== undefined) {
      normalized.proofreadRules = normalizedRules;
    }
  }

  return normalized;
}

const aiConfigCacheByPath = new Map<
  string,
  { mtimeMs: number; payload: AiCompletionConfigPayload }
>();
const PROOFREAD_CACHE_LIMIT = 128;
const proofreadResultCache = new Map<string, AiProofreadIssue[]>();

async function readAiCompletionConfig(configRoot: string): Promise<AiCompletionConfigPayload> {
  const configPath = path.join(configRoot, AI_COMPLETION_CONFIG_FILE);
  let mtimeMs = -1;
  try {
    const stat = await fs.stat(configPath);
    mtimeMs = stat.mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      const cachedMissing = aiConfigCacheByPath.get(configPath);
      if (cachedMissing && cachedMissing.mtimeMs === -1) {
        return cachedMissing.payload;
      }
      const value = validateAndNormalizeAiConfig({ ...DEFAULT_AI_COMPLETION_CONFIG });
      const payload: AiCompletionConfigPayload = {
        raw: `${JSON.stringify(value, null, 2)}\n`,
        value
      };
      aiConfigCacheByPath.set(configPath, { mtimeMs: -1, payload });
      return payload;
    }
    throw error;
  }

  const cached = aiConfigCacheByPath.get(configPath);
  if (cached && cached.mtimeMs === mtimeMs) {
    return cached.payload;
  }

  const raw = await fs.readFile(configPath, "utf8");
  const value = validateAndNormalizeAiConfig(JSON.parse(raw));
  const payload: AiCompletionConfigPayload = {
    raw: `${JSON.stringify(value, null, 2)}\n`,
    value
  };
  aiConfigCacheByPath.set(configPath, { mtimeMs, payload });
  return payload;
}

export async function loadAiCompletionConfig(configRoot: string): Promise<AiCompletionConfigPayload> {
  return readAiCompletionConfig(configRoot);
}

export async function saveAiCompletionConfig(configRoot: string, raw: string): Promise<AiCompletionConfigPayload> {
  const value = validateAndNormalizeAiConfig(JSON.parse(raw));
  const configPath = path.join(configRoot, AI_COMPLETION_CONFIG_FILE);
  const normalizedRaw = `${JSON.stringify(value, null, 2)}\n`;

  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, normalizedRaw, "utf8");
  const payload: AiCompletionConfigPayload = {
    raw: normalizedRaw,
    value
  };
  const stat = await fs.stat(configPath).catch(() => null);
  if (stat) {
    aiConfigCacheByPath.set(configPath, { mtimeMs: stat.mtimeMs, payload });
  } else {
    aiConfigCacheByPath.delete(configPath);
  }
  proofreadResultCache.clear();

  return payload;
}

function firstNonEmptyEnv(...values: Array<string | undefined>) {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return undefined;
}

function parseProviderEnv(value: string | undefined): AiCompletionProvider | undefined {
  const normalized = value?.trim().toLowerCase();
  return isAiCompletionProvider(normalized) ? normalized : undefined;
}

function parseThinkingLevelEnv(value: string | undefined): AiThinkingLevel | undefined {
  const normalized = value?.trim().toLowerCase();
  return isAiThinkingLevel(normalized) ? normalized : undefined;
}

function detectProviderFromBaseUrl(baseUrl: string): AiCompletionProvider {
  const lowered = baseUrl.toLowerCase();
  if (
    lowered.includes("opencode.ai/zen/go") ||
    lowered.includes("opencode.ai/go") ||
    lowered.includes("opencode.ai/inference/go")
  ) {
    return "opencode-go";
  }
  if (lowered.includes("anthropic")) {
    return "anthropic";
  }
  return "openai";
}

function resolveEffectiveSettingsFromConfig(config: AiCompletionConfig): EffectiveAiCompletionSettings {
  const enabledEnv = process.env.AI_COMPLETION_ENABLED?.trim().toLowerCase();
  const rawBaseUrl = firstNonEmptyEnv(process.env.AI_COMPLETION_BASE_URL) ?? config.baseUrl;
  const provider =
    parseProviderEnv(process.env.AI_COMPLETION_PROVIDER) ??
    config.provider ??
    detectProviderFromBaseUrl(rawBaseUrl);

  // Normalize any OpenCode Personal URL (`opencode.ai/inference/v1` or `opencode.ai/zen/v1`)
  // or legacy Go URL (`opencode.ai/zen/go`) onto the official OpenCode Go gateway!
  const trimmedRawBase = rawBaseUrl.trim();
  const baseUrl =
    provider === "opencode-go" &&
    (!trimmedRawBase ||
      trimmedRawBase === DEFAULT_OPENAI_BASE_URL ||
      /^https:\/\/opencode\.ai\/(?:zen|go|inference\/(?:openai\/)?v1)/i.test(trimmedRawBase))
      ? firstNonEmptyEnv(process.env.OPENCODE_GO_API_BASE) ?? DEFAULT_OPENCODE_GO_BASE_URL
      : rawBaseUrl;

  const model = firstNonEmptyEnv(process.env.AI_COMPLETION_MODEL) ?? config.model;

  const apiKey =
    provider === "openai" || provider === "anthropic"
      ? firstNonEmptyEnv(process.env.AI_COMPLETION_API_KEY, config.apiKey)
      : undefined;

  const enabled =
    enabledEnv === "true" || enabledEnv === "1"
      ? true
      : enabledEnv === "false" || enabledEnv === "0"
        ? false
        : config.enabled;

  const acpCommand =
    firstNonEmptyEnv(process.env.AI_ACP_COMMAND, config.acpCommand, process.env.AGY_BIN) ?? "agy";
  const acpArgs = config.acpArgs && config.acpArgs.length > 0 ? config.acpArgs : ["acp"];

  const trimmedBase = baseUrl.replace(/\/+$/, "");
  const inferredWireFormat: AiOpenAiWireFormat =
    config.wireFormat ??
    (trimmedBase.endsWith("/responses")
      ? "responses"
      : trimmedBase.endsWith("/completions") && !trimmedBase.endsWith("/chat/completions")
        ? "completions"
        : "chat");

  const completionThinkingLevel =
    parseThinkingLevelEnv(process.env.AI_COMPLETION_THINKING_LEVEL) ??
    config.completionThinkingLevel ??
    DEFAULT_AI_COMPLETION_CONFIG.completionThinkingLevel;

  const proofreadThinkingLevel =
    parseThinkingLevelEnv(process.env.AI_PROOFREAD_THINKING_LEVEL) ??
    config.proofreadThinkingLevel ??
    DEFAULT_AI_COMPLETION_CONFIG.proofreadThinkingLevel;

  return {
    enabled,
    provider,
    wireFormat: inferredWireFormat,
    inlineCompletion: config.inlineCompletion ?? true,
    autoProofread: config.autoProofread ?? true,
    baseUrl,
    model,
    apiKey,
    acpCommand,
    acpArgs,
    maxTokens: config.maxTokens ?? DEFAULT_AI_COMPLETION_CONFIG.maxTokens,
    proofreadMaxTokens: config.proofreadMaxTokens ?? DEFAULT_AI_COMPLETION_LIMITS.proofreadMaxTokens,
    proofreadContextChars:
      config.proofreadContextChars ?? DEFAULT_AI_COMPLETION_LIMITS.proofreadContextChars,
    completionThinkingLevel,
    proofreadThinkingLevel,
    proofreadRules: config.proofreadRules
  };
}

async function resolveEffectiveSettings(configRoot: string): Promise<EffectiveAiCompletionSettings> {
  const config = (await readAiCompletionConfig(configRoot)).value;
  return resolveEffectiveSettingsFromConfig(config);
}

export async function resolveAiCompletionStatus(configRoot: string): Promise<AiCompletionStatus> {
  const effective = await resolveEffectiveSettings(configRoot);
  return {
    enabled: effective.enabled,
    provider: effective.provider,
    model: effective.model,
    baseUrl: effective.baseUrl
  };
}

interface PromptPair {
  system: string;
  user: string;
  stopSequences?: string[];
  maxTokensOverride?: number;
}

function buildAiCompletionPrompt(
  input: AiInlineCompletionInput,
  configuredMaxTokens?: number
): PromptPair {
  const languageHint =
    input.language === "latex"
      ? "当前处于 LaTeX 数学环境。"
      : "当前处于 Markdown 正文。";

  // Place stable <suffix> ahead of growing <prefix> so consecutive forward
  // keystrokes share an identical leading token prefix and hit upstream LLM
  // KV prefix caches (OpenAI, OpenCode Go, Anthropic, Gemini).
  return {
    system:
      "你是 Markdown+LaTeX 编辑器行内补全引擎。仅输出要插入到 <cursor/> 处的简短续写（优先补全当前半句、句子或当前 LaTeX 表达式/环境配对，通常 5~32 字），禁止解释、禁止代码围栏、禁止重复已有前后文。",
    user: `${languageHint}\n<suffix>${input.suffix}</suffix>\n<prefix>${input.prefix}</prefix><cursor/>`,
    stopSequences: input.singleLine ? ["\n"] : ["\n\n"],
    ...(input.singleLine
      ? {
          maxTokensOverride:
            configuredMaxTokens !== undefined ? Math.min(configuredMaxTokens, 64) : 64
        }
      : {})
  };
}

function buildAiProofreadPrompt(
  input: AiProofreadInput,
  settings: Pick<
    EffectiveAiCompletionSettings,
    "proofreadMaxTokens" | "proofreadContextChars" | "proofreadRules"
  >
): PromptPair {
  const ctxLimit = Math.max(0, settings.proofreadContextChars);
  const before =
    ctxLimit > 0 && input.contextBefore?.trim()
      ? `<context_before>\n${input.contextBefore.slice(-ctxLimit)}\n</context_before>\n`
      : "";
  const after =
    ctxLimit > 0 && input.contextAfter?.trim()
      ? `\n<context_after>\n${input.contextAfter.slice(0, ctxLimit)}\n</context_after>`
      : "";

  const activeRules = resolveActiveAiProofreadRules(settings.proofreadRules);
  const formattedRules = activeRules.map((rule, index) => `${index + 1}. ${rule.text.trim()}`);

  return {
    system: [
      "你是专业的 Markdown + LaTeX 学术与技术写作审校助手。",
      "请严格仅按照以下已启用的审核规则检查 <target_paragraph>（未列出的规则一律忽略）：",
      "<review_rules>",
      ...formattedRules,
      "</review_rules>",
      "严格保留作者文风与合法的数学公式；若无确切问题，无需展开长篇推敲，立即返回空数组 {\"issues\":[]}。",
      "只输出严格合法的 JSON（不要代码围栏、不要任何额外说明）：",
      '{"issues":[{"original":"段落内需替换的精确原文字段","replacement":"修复后的文本","reason":"简短审查原因(18字以内)","severity":"error|warning|suggestion"}]}'
    ].join("\n"),
    user: `${before}<target_paragraph>\n${input.paragraph}\n</target_paragraph>${after}`,
    maxTokensOverride: settings.proofreadMaxTokens
  };
}

function computeThinkingTokenReserve(thinkingLevel: AiThinkingLevel): number {
  switch (thinkingLevel) {
    case "none":
      return 0;
    case "low":
      return 512;
    case "medium":
      return 1536;
    case "high":
      return 3072;
    case "xhigh":
      return 6144;
  }
}

function mapOpenAiReasoningEffort(model: string, level: AiThinkingLevel): string {
  if (level === "xhigh") {
    if (/^(?:gpt-5|gpt-6|o3-pro|grok-)/i.test(model.trim())) {
      return "xhigh";
    }
    return "high";
  }
  return level;
}

function anthropicThinkingBudget(level: AiThinkingLevel): number {
  switch (level) {
    case "none":
      return 0;
    case "low":
      return 1024;
    case "medium":
      return 4096;
    case "high":
      return 8192;
    case "xhigh":
      return 16384;
  }
}

interface UpstreamRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  responseFormat:
    | "openai-chat"
    | "openai-completions"
    | "openai-responses"
    | "anthropic"
    | "google-gemini";
}

function buildOpenCodeGoUpstreamRequest(
  settings: EffectiveAiCompletionSettings,
  prompt: PromptPair,
  thinkingLevel: AiThinkingLevel,
  credentials: { accessToken: string; orgId?: string; scopedOrgId?: string }
): UpstreamRequest {
  const baseMaxTokens = prompt.maxTokensOverride ?? settings.maxTokens;
  const target = resolveOpenCodeGoGatewayTarget(settings.baseUrl, settings.model);
  const effort = mapThinkingLevelForOpenCodeGoModel(target.wireModelId, thinkingLevel);

  // Reserve extra tokens only when reasoning is actually active on the wire.
  const modelAlwaysReasons =
    Boolean(effort && effort !== "none") ||
    (target.spec?.reasoning === true && !target.spec?.toggleReasoning && effort !== "none");
  const reserve =
    thinkingLevel !== "none"
      ? computeThinkingTokenReserve(thinkingLevel)
      : modelAlwaysReasons
        ? effort === "max"
          ? 1024
          : 512
        : 0;
  const maxTokens = baseMaxTokens + reserve;

  // Official OpenCode Go client headers:
  // - `User-Agent`: coding-agent identifier (`blog-system-workbench/0.1.0`, NOT generic `node`)
  // - `x-opencode-session`: stable conversation/editor session ID
  // - `x-org-id` / `x-opencode-org-id`: sent when user explicitly selected an org on an unscoped token
  const includeOrgHeader = Boolean(
    credentials.orgId && (!credentials.scopedOrgId || credentials.scopedOrgId === credentials.orgId)
  );
  const openCodeHeaders: Record<string, string> = {
    "User-Agent": OPENCODE_USER_AGENT,
    "x-opencode-session": OPENCODE_SESSION_ID,
    "x-opencode-request": crypto.randomUUID(),
    "x-opencode-client": OPENCODE_CLIENT_HEADER,
    ...(includeOrgHeader && credentials.orgId
      ? {
          "x-opencode-org-id": credentials.orgId,
          "x-org-id": credentials.orgId
        }
      : {})
  };

  if (target.protocol === "google-generate-content") {
    const googleLevel = (effort ?? "low").toUpperCase();
    return {
      url: target.url,
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": credentials.accessToken,
        ...openCodeHeaders
      },
      body: {
        systemInstruction: { parts: [{ text: prompt.system }] },
        contents: [{ role: "user", parts: [{ text: prompt.user }] }],
        generationConfig: {
          maxOutputTokens: maxTokens,
          ...(thinkingLevel !== "none"
            ? {
                thinkingConfig: {
                  thinkingLevel:
                    googleLevel === "LOW" || googleLevel === "MEDIUM" || googleLevel === "HIGH"
                      ? googleLevel
                      : "MEDIUM"
                }
              }
            : {})
        }
      },
      responseFormat: "google-gemini"
    };
  }

  if (target.protocol === "anthropic-messages") {
    const isClaude = /^claude-/i.test(target.wireModelId);
    const supportsBudget = target.spec?.supportsBudget ?? /^qwen/i.test(target.wireModelId);
    const budget = anthropicThinkingBudget(thinkingLevel);

    const body: Record<string, unknown> = {
      model: target.wireModelId,
      max_tokens:
        thinkingLevel !== "none" && supportsBudget && !isClaude
          ? Math.max(maxTokens, budget + 512)
          : maxTokens,
      system: prompt.system,
      messages: [{ role: "user", content: prompt.user }],
      ...(prompt.stopSequences && thinkingLevel === "none" && !modelAlwaysReasons
        ? { stop_sequences: prompt.stopSequences }
        : {})
    };

    if (thinkingLevel !== "none") {
      if (isClaude) {
        body.thinking = { type: "adaptive" };
        body.output_config = { effort: effort ?? (thinkingLevel === "xhigh" ? "max" : thinkingLevel) };
      } else if (supportsBudget) {
        body.thinking = { type: "enabled", budget_tokens: budget };
      }
      // Note: Fixed/binary Anthropic reasoning models without `budget` (e.g. `minimax-m3`)
      // must NOT receive `budget_tokens` or `output_config`, otherwise upstream returns HTTP 400!
    } else if (target.spec?.toggleReasoning || isClaude || supportsBudget) {
      body.thinking = { type: "disabled" };
    }

    return {
      url: target.url,
      headers: {
        "content-type": "application/json",
        "x-api-key": credentials.accessToken,
        "anthropic-version": ANTHROPIC_VERSION_HEADER,
        ...openCodeHeaders
      },
      body,
      responseFormat: "anthropic"
    };
  }

  const bearerHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${credentials.accessToken}`,
    ...openCodeHeaders
  };

  if (target.protocol === "openai-responses") {
    return {
      url: target.url,
      headers: bearerHeaders,
      body: {
        model: target.wireModelId,
        instructions: prompt.system,
        input: prompt.user,
        max_output_tokens: maxTokens,
        ...(effort ? { reasoning: { effort } } : {})
      },
      responseFormat: "openai-responses"
    };
  }

  // OpenAI Chat Completions on OpenCode Go:
  // - Never send `temperature`.
  // - Never send both `thinking` and `reasoning_effort`.
  // - Never send `stop` when reasoning is active (`modelAlwaysReasons`), as reasoning gateways
  //   either reject `stop` with HTTP 400 or halt prematurely inside reasoning paragraphs!
  return {
    url: target.url,
    headers: bearerHeaders,
    body: {
      model: target.wireModelId,
      messages: [
        { role: "system", content: prompt.system },
        { role: "user", content: prompt.user }
      ],
      max_tokens: maxTokens,
      ...(effort ? { reasoning_effort: effort } : {}),
      ...(prompt.stopSequences && thinkingLevel === "none" && !modelAlwaysReasons
        ? { stop: prompt.stopSequences }
        : {})
    },
    responseFormat: "openai-chat"
  };
}

function isOfficialOpenAiHost(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === "api.openai.com";
  } catch {
    return false;
  }
}

function buildStandardHttpUpstreamRequest(
  settings: EffectiveAiCompletionSettings,
  prompt: PromptPair,
  thinkingLevel: AiThinkingLevel
): UpstreamRequest {
  const baseMaxTokens = prompt.maxTokensOverride ?? settings.maxTokens;
  const reserve = computeThinkingTokenReserve(thinkingLevel);
  const maxTokens = baseMaxTokens + reserve;
  const model = settings.model.trim();
  const rawBase = settings.baseUrl.replace(/\/+$/, "");

  if (settings.provider === "anthropic") {
    const url =
      rawBase.endsWith(ANTHROPIC_MESSAGES_PATH) || rawBase.endsWith("/messages")
        ? rawBase
        : `${rawBase}${ANTHROPIC_MESSAGES_PATH}`;
    const budget = anthropicThinkingBudget(thinkingLevel);
    return {
      url,
      headers: {
        "content-type": "application/json",
        ...(settings.apiKey ? { "x-api-key": settings.apiKey } : {}),
        "anthropic-version": ANTHROPIC_VERSION_HEADER
      },
      body: {
        model,
        max_tokens: budget > 0 ? Math.max(maxTokens, budget + 512) : maxTokens,
        system: prompt.system,
        messages: [{ role: "user", content: prompt.user }],
        ...(budget > 0 ? { thinking: { type: "enabled", budget_tokens: budget } } : {}),
        ...(prompt.stopSequences && budget === 0 ? { stop_sequences: prompt.stopSequences } : {})
      },
      responseFormat: "anthropic"
    };
  }

  const commonHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    ...(settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {})
  };

  if (settings.wireFormat === "completions") {
    const url =
      rawBase.endsWith("/completions") && !rawBase.endsWith("/chat/completions")
        ? rawBase
        : `${rawBase}/completions`;
    return {
      url,
      headers: commonHeaders,
      body: {
        model,
        prompt: `${prompt.system}\n\n${prompt.user}\n`,
        max_tokens: baseMaxTokens,
        ...(prompt.stopSequences ? { stop: prompt.stopSequences } : {})
      },
      responseFormat: "openai-completions"
    };
  }

  const effort = mapOpenAiReasoningEffort(model, thinkingLevel);

  if (settings.wireFormat === "responses") {
    const url = rawBase.endsWith("/responses") ? rawBase : `${rawBase}/responses`;
    return {
      url,
      headers: commonHeaders,
      body: {
        model,
        instructions: prompt.system,
        input: prompt.user,
        max_output_tokens: maxTokens,
        reasoning: { effort }
      },
      responseFormat: "openai-responses"
    };
  }

  const url = rawBase.endsWith("/chat/completions") ? rawBase : `${rawBase}/chat/completions`;
  const useMaxCompletionTokens = isOfficialOpenAiHost(rawBase);

  return {
    url,
    headers: commonHeaders,
    body: {
      model,
      messages: [
        { role: "system", content: prompt.system },
        { role: "user", content: prompt.user }
      ],
      ...(useMaxCompletionTokens
        ? { max_completion_tokens: maxTokens }
        : { max_tokens: maxTokens }),
      reasoning_effort: effort,
      ...(prompt.stopSequences && thinkingLevel === "none" ? { stop: prompt.stopSequences } : {})
    },
    responseFormat: "openai-chat"
  };
}

/**
 * Patches an outgoing request body if an upstream gateway returned HTTP 400
 * rejecting `reasoning_effort`, `reasoning`, `thinking`, `stop`, `system` role,
 * or `max_completion_tokens` / `max_tokens`.
 */
function patchRejected400Body(body: Record<string, unknown>, errorDetail: string): boolean {
  if (/thinking[- ]only|cannot disable|none.*invalid|only accepts.*low/i.test(errorDetail)) {
    if (body.reasoning_effort === "none") {
      body.reasoning_effort = "low";
      delete body.stop;
      return true;
    }
    if (isObject(body.reasoning) && body.reasoning.effort === "none") {
      body.reasoning = { ...body.reasoning, effort: "low" };
      return true;
    }
  }

  if (/\b(?:stop|stop_sequences)\b/i.test(errorDetail)) {
    if ("stop" in body) {
      delete body.stop;
      return true;
    }
    if ("stop_sequences" in body) {
      delete body.stop_sequences;
      return true;
    }
  }

  if (/\b(?:reasoning_effort|reasoning|thinking|thinkingConfig|output_config)\b/i.test(errorDetail)) {
    if ("reasoning_effort" in body) {
      delete body.reasoning_effort;
      return true;
    }
    if ("reasoning" in body) {
      delete body.reasoning;
      return true;
    }
    if ("thinking" in body || "output_config" in body) {
      delete body.thinking;
      delete body.output_config;
      return true;
    }
    if (isObject(body.generationConfig) && "thinkingConfig" in body.generationConfig) {
      const nextGen = { ...body.generationConfig };
      delete nextGen.thinkingConfig;
      body.generationConfig = nextGen;
      return true;
    }
  }

  if (/\bsystem\b.*\brole\b/i.test(errorDetail) && Array.isArray(body.messages)) {
    const msgs = body.messages as Array<{ role?: string; content?: string }>;
    const sys = msgs.filter((m) => m.role === "system").map((m) => m.content ?? "").join("\n\n");
    const rest = msgs.filter((m) => m.role !== "system");
    if (sys && rest.length > 0) {
      body.messages = [
        { role: rest[0].role ?? "user", content: `${sys}\n\n${rest[0].content ?? ""}` },
        ...rest.slice(1)
      ];
      return true;
    }
  }

  if (/\bmax_completion_tokens\b/i.test(errorDetail) && "max_completion_tokens" in body) {
    body.max_tokens = body.max_completion_tokens;
    delete body.max_completion_tokens;
    return true;
  }

  if (/\bmax_tokens\b/i.test(errorDetail) && "max_tokens" in body) {
    body.max_completion_tokens = body.max_tokens;
    delete body.max_tokens;
    return true;
  }

  if (/\bstream\b/i.test(errorDetail) && "stream" in body) {
    delete body.stream;
    return true;
  }

  return false;
}

function extractUpstreamErrorSummary(rawBody: string): { type?: string; message?: string } {
  const trimmed = rawBody.trim();
  if (!trimmed) {
    return {};
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (isObject(parsed)) {
      if (isObject(parsed.error)) {
        return {
          type: typeof parsed.error.type === "string" ? parsed.error.type : undefined,
          message:
            typeof parsed.error.message === "string"
              ? parsed.error.message
              : typeof parsed.message === "string"
                ? parsed.message
                : undefined
        };
      }
      if (typeof parsed.message === "string") {
        return { message: parsed.message };
      }
    }
  } catch {
    // Plain text body
  }
  return { message: trimmed.slice(0, 240) };
}

function buildActionableUpstreamApiError(
  provider: AiCompletionProvider,
  status: number,
  rawBody: string,
  extra?: { subscriptionStatus?: OpenCodeSubscriptionStatus; orgName?: string }
): ApiError {
  const { type, message } = extractUpstreamErrorSummary(rawBody);
  const cleanMsg = (message ?? "").replace(/\s+/g, " ").trim();

  if (provider === "opencode-go") {
    if (
      status === 403 &&
      (type === "EntitlementError" ||
        /subscription required|no active.*go|not covered by go/i.test(cleanMsg) ||
        extra?.subscriptionStatus === "personal-only")
    ) {
      const ws = extra?.orgName ? `「${extra.orgName}」` : "";
      return new ApiError(
        403,
        `OpenCode Go 订阅校验失败：当前关联的工作区${ws}属于 OpenCode Personal（个人按量/免费账号），未开通 OpenCode Go 订阅（opencode-go）。OpenCode Personal 与 OpenCode Go 订阅并非同一服务，请在 AI 设置中重新浏览器关联并选择已开通 Go 订阅的工作区，或前往 opencode.ai/console/go 开通订阅。`
      );
    }

    if (status === 402 || /insufficient.*funds|insufficient.*balance|credit/i.test(cleanMsg)) {
      return new ApiError(
        402,
        `OpenCode 账户余额不足或当前关联到了 OpenCode Personal 按量计费工作区（${cleanMsg || "Insufficient account funds"}）。请确认已选择开通了 OpenCode Go 订阅的工作区。`
      );
    }

    if (status === 403 && /region|privacy|train|data policy/i.test(cleanMsg)) {
      return new ApiError(
        403,
        `OpenCode Go 工作区隐私或地区策略拦截了当前模型（${cleanMsg}）。若使用 DeepSeek / LongCat 模型请在 OpenCode Console › Settings › Privacy 中允许 Global 地区，或切换为 GLM-5.3-Flash / MiniMax 等默认可用模型。`
      );
    }

    if (status === 429 || /rate[- ]?limit|allowance|quota/i.test(cleanMsg)) {
      return new ApiError(
        429,
        `OpenCode Go 订阅当前窗口额度已用尽（${cleanMsg || "5小时/周度限额"}），可切换至目录中的 Free 模型或稍后重试。`
      );
    }

    if (status === 401) {
      return new ApiError(
        401,
        `OpenCode Go 授权令牌无效或已过期${cleanMsg ? `（${cleanMsg}）` : ""}，请在 AI 设置中重新点击「在浏览器中关联 OpenCode Go 订阅」。`
      );
    }
  }

  return new ApiError(
    502,
    `AI completion request failed (HTTP ${status}${cleanMsg ? `: ${cleanMsg}` : ""}).`
  );
}

function extractOpenAiChatContent(payload: unknown): string | undefined {
  const choice = (
    payload as {
      choices?: Array<{
        message?: { content?: unknown };
        text?: unknown;
      }>;
    }
  ).choices?.[0];
  if (typeof choice?.message?.content === "string") {
    return choice.message.content;
  }
  if (Array.isArray(choice?.message?.content)) {
    const joined = choice.message.content
      .map((part) => (isObject(part) && typeof part.text === "string" ? part.text : ""))
      .join("");
    if (joined) {
      return joined;
    }
  }
  if (typeof choice?.text === "string") {
    return choice.text;
  }
  return undefined;
}

function extractOpenAiCompletionsContent(payload: unknown): string | undefined {
  const text = (payload as { choices?: Array<{ text?: unknown; message?: { content?: unknown } }> })
    .choices?.[0];
  if (typeof text?.text === "string") {
    return text.text;
  }
  if (typeof text?.message?.content === "string") {
    return text.message.content;
  }
  return undefined;
}

function extractOpenAiResponsesContent(payload: unknown): string | undefined {
  if (!isObject(payload)) {
    return undefined;
  }
  if (typeof payload.output_text === "string") {
    return payload.output_text;
  }
  if (Array.isArray(payload.output)) {
    const parts: string[] = [];
    for (const item of payload.output) {
      if (!isObject(item)) {
        continue;
      }
      if (item.type === "reasoning") {
        continue;
      }
      if (typeof item.text === "string") {
        parts.push(item.text);
      } else if (Array.isArray(item.content)) {
        for (const block of item.content) {
          if (isObject(block) && block.type !== "reasoning_text" && typeof block.text === "string") {
            parts.push(block.text);
          }
        }
      }
    }
    if (parts.length > 0) {
      return parts.join("");
    }
  }
  return extractOpenAiChatContent(payload);
}

function extractAnthropicContent(payload: unknown): string | undefined {
  const blocks = (payload as { content?: unknown }).content;
  if (!Array.isArray(blocks)) {
    return undefined;
  }

  const parts: string[] = [];
  for (const block of blocks) {
    if (isObject(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.length > 0 ? parts.join("") : undefined;
}

function extractGoogleGeminiContent(payload: unknown): string | undefined {
  if (!isObject(payload) || !Array.isArray(payload.candidates)) {
    return undefined;
  }
  const firstCandidate = payload.candidates[0];
  if (!isObject(firstCandidate) || !isObject(firstCandidate.content)) {
    return undefined;
  }
  const rawParts = firstCandidate.content.parts;
  if (!Array.isArray(rawParts)) {
    return undefined;
  }
  const textParts: string[] = [];
  for (const part of rawParts) {
    if (isObject(part) && part.thought !== true && typeof part.text === "string") {
      textParts.push(part.text);
    }
  }
  return textParts.length > 0 ? textParts.join("") : undefined;
}

function stripCodeFence(text: string) {
  const trimmed = text.trim();
  const fenceMatch = /^```[^\n]*\n(?<body>[\s\S]*?)\n?```$/.exec(trimmed);
  return fenceMatch?.groups?.body ?? text;
}

function stripReasoningBlock(text: string) {
  const closingTag = "</think>";
  const closingIndex = text.lastIndexOf(closingTag);
  if (closingIndex >= 0) {
    return text.slice(closingIndex + closingTag.length).trimStart();
  }
  if (text.trimStart().startsWith("<think>")) {
    return "";
  }
  return text;
}

function validateReadySettings(settings: EffectiveAiCompletionSettings): void {
  if (!settings.enabled) {
    throw new ApiError(400, "AI completion is not enabled.");
  }
  if (settings.provider !== "antigravity-acp" && !settings.model.trim()) {
    throw new ApiError(400, "AI completion is not enabled.");
  }
}

async function sendJsonPost(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  signal?: AbortSignal
): Promise<Response> {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timeout = setTimeout(() => controller.abort(), AI_COMPLETION_TIMEOUT_MS);

  try {
    return await fetch(url, {
      method: "POST",
      signal: controller.signal,
      headers,
      body: JSON.stringify(body)
    });
  } catch (error) {
    const detail = getErrorMessage(error);
    if (!signal?.aborted) {
      console.error(`AI completion request failed: ${detail}`);
    }
    throw new ApiError(signal?.aborted ? 499 : 502, `AI completion request failed (${detail}).`);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", onExternalAbort);
  }
}

async function executeAiPrompt(
  configRoot: string,
  settings: EffectiveAiCompletionSettings,
  prompt: PromptPair,
  thinkingLevel: AiThinkingLevel,
  options?: { workspaceRoot?: string; signal?: AbortSignal }
): Promise<string | undefined> {
  if (settings.provider === "antigravity-acp") {
    try {
      const combinedPrompt = `${prompt.system}\n\n${prompt.user}\n\n重要：请直接返回结果内容本身，不要调用任何文件修改或终端工具。`;
      return await runAntigravityAcpPrompt({
        command: settings.acpCommand,
        args: settings.acpArgs,
        cwd: options?.workspaceRoot ?? process.cwd(),
        prompt: combinedPrompt,
        model: settings.model,
        thinkingLevel,
        timeoutMs: AI_COMPLETION_TIMEOUT_MS,
        signal: options?.signal
      });
    } catch (error) {
      const detail = getErrorMessage(error);
      console.error(`AI ACP request failed: ${detail}`);
      throw new ApiError(502, `Antigravity 调用失败: ${detail}`);
    }
  }

  let upstream: UpstreamRequest;
  let goContext:
    | { subscriptionStatus?: OpenCodeSubscriptionStatus; orgName?: string }
    | undefined;

  if (settings.provider === "opencode-go") {
    const credentials = await ensureValidOpenCodeGoCredentials(configRoot, {
      signal: options?.signal
    });
    goContext = {
      subscriptionStatus: credentials.subscriptionStatus,
      orgName: credentials.orgName
    };
    // Populate live per-model API/effort metadata on demand if this model ID isn't in cache yet.
    if (!getOpenCodeGoModelSpec(settings.model)) {
      await listOpenCodeGoModels(configRoot, { signal: options?.signal }).catch(() => undefined);
    }
    upstream = buildOpenCodeGoUpstreamRequest(settings, prompt, thinkingLevel, credentials);
  } else {
    upstream = buildStandardHttpUpstreamRequest(settings, prompt, thinkingLevel);
  }

  let response = await sendJsonPost(
    upstream.url,
    upstream.headers,
    upstream.body,
    options?.signal
  );

  // OpenCode Go OAuth 401: force-refresh OAuth access_token once and retry transparently.
  if (response.status === 401 && settings.provider === "opencode-go") {
    const refreshed = await ensureValidOpenCodeGoCredentials(configRoot, {
      forceRefresh: true,
      signal: options?.signal
    });
    goContext = {
      subscriptionStatus: refreshed.subscriptionStatus,
      orgName: refreshed.orgName
    };
    upstream = buildOpenCodeGoUpstreamRequest(settings, prompt, thinkingLevel, refreshed);
    response = await sendJsonPost(
      upstream.url,
      upstream.headers,
      upstream.body,
      options?.signal
    );
  }

  // HTTP 400 parameter mismatch: patch body once and retry cleanly.
  if (response.status === 400) {
    const firstExcerpt = (await response.text().catch(() => "")).slice(0, 800);
    const clonedBody = { ...upstream.body };
    if (patchRejected400Body(clonedBody, firstExcerpt)) {
      upstream = { ...upstream, body: clonedBody };
      response = await sendJsonPost(
        upstream.url,
        upstream.headers,
        upstream.body,
        options?.signal
      );
    } else {
      console.error(`AI completion upstream responded 400: ${firstExcerpt}`);
      throw buildActionableUpstreamApiError(settings.provider, 400, firstExcerpt, goContext);
    }
  }

  if (!response.ok) {
    const excerpt = (await response.text().catch(() => "")).slice(0, 800);
    console.error(`AI completion upstream responded ${response.status}: ${excerpt}`);
    throw buildActionableUpstreamApiError(
      settings.provider,
      response.status,
      excerpt,
      goContext
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    console.error(`AI completion upstream returned invalid JSON: ${getErrorMessage(error)}`);
    throw new ApiError(502, "AI completion request failed (invalid upstream JSON response).");
  }

  switch (upstream.responseFormat) {
    case "google-gemini":
      return extractGoogleGeminiContent(payload);
    case "anthropic":
      return extractAnthropicContent(payload);
    case "openai-completions":
      return extractOpenAiCompletionsContent(payload);
    case "openai-responses":
      return extractOpenAiResponsesContent(payload);
    case "openai-chat":
      return extractOpenAiChatContent(payload);
  }
}

/**
 * Removes duplicate prefix/suffix overlaps that models occasionally echo around
 * `<cursor/>` (e.g., repeating a closing `$` that already sits in `suffix`).
 */
export function trimCompletionBoundaryOverlap(
  completion: string,
  prefix: string,
  suffix: string
): string {
  let result = completion;
  if (!result) {
    return "";
  }

  const maxSuffixOverlap = Math.min(result.length, suffix.length, 24);
  for (let len = maxSuffixOverlap; len >= 1; len -= 1) {
    if (result.endsWith(suffix.slice(0, len))) {
      if (len === 1 && !/^[$)}\]`]$/.test(suffix[0])) {
        continue;
      }
      result = result.slice(0, result.length - len);
      break;
    }
  }

  const maxPrefixOverlap = Math.min(result.length, prefix.length, 32);
  for (let len = maxPrefixOverlap; len >= 3; len -= 1) {
    if (prefix.endsWith(result.slice(0, len))) {
      result = result.slice(len);
      break;
    }
  }

  return result;
}

export async function completeAiInline(
  configRoot: string,
  input: AiInlineCompletionInput,
  options?: { workspaceRoot?: string; signal?: AbortSignal }
): Promise<AiInlineCompletionResult> {
  const settings = await resolveEffectiveSettings(configRoot);
  validateReadySettings(settings);

  if (!settings.inlineCompletion) {
    return { completion: "" };
  }

  const prompt = buildAiCompletionPrompt(input, settings.maxTokens);
  const content = await executeAiPrompt(
    configRoot,
    settings,
    prompt,
    settings.completionThinkingLevel,
    options
  );

  if (typeof content !== "string") {
    return { completion: "" };
  }

  let rawCompletion = stripCodeFence(stripReasoningBlock(content)).trimEnd();
  if (prompt.stopSequences) {
    for (const seq of prompt.stopSequences) {
      const idx = rawCompletion.indexOf(seq);
      if (idx >= 0) {
        rawCompletion = rawCompletion.slice(0, idx).trimEnd();
      }
    }
  }
  const completion = trimCompletionBoundaryOverlap(rawCompletion, input.prefix, input.suffix);
  return { completion };
}

function sanitizeProgressiveCompletion(
  accumulated: string,
  prefix: string,
  suffix: string,
  stopSequences: readonly string[] | undefined,
  finalPass: boolean
): { text: string; hitStop: boolean } {
  const withoutReasoning = stripReasoningBlock(accumulated);
  if (!withoutReasoning) {
    return { text: "", hitStop: false };
  }

  // Strip leading/trailing markdown code fences even before the closing fence arrives
  let cleaned = withoutReasoning;
  const trimmedStart = cleaned.trimStart();
  if (trimmedStart.startsWith("```")) {
    const firstNewline = trimmedStart.indexOf("\n");
    if (firstNewline < 0) {
      return { text: "", hitStop: false };
    }
    cleaned = trimmedStart.slice(firstNewline + 1);
    cleaned = cleaned.replace(/\n?```\s*$/, "");
  }

  let hitStop = false;
  if (stopSequences && stopSequences.length > 0) {
    let earliest = -1;
    for (const seq of stopSequences) {
      if (!seq) continue;
      const idx = cleaned.indexOf(seq);
      if (idx >= 0 && (earliest < 0 || idx < earliest)) {
        earliest = idx;
      }
    }
    if (earliest >= 0) {
      cleaned = cleaned.slice(0, earliest);
      hitStop = true;
    }
  }

  if (finalPass || hitStop) {
    cleaned = cleaned.trimEnd();
  }
  const text = trimCompletionBoundaryOverlap(cleaned, prefix, suffix);
  return { text, hitStop };
}

function extractSseChunkDelta(
  format: UpstreamRequest["responseFormat"],
  parsed: unknown
): { delta: string; fullReplacement?: string } {
  if (!isObject(parsed)) {
    return { delta: "" };
  }
  switch (format) {
    case "openai-chat": {
      const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : undefined;
      if (!isObject(choice)) {
        return { delta: "" };
      }
      if (isObject(choice.delta)) {
        const content = choice.delta.content;
        if (typeof content === "string") {
          return { delta: content };
        }
        if (Array.isArray(content)) {
          const joined = content
            .map((part) =>
              isObject(part) &&
              part.type !== "reasoning" &&
              part.type !== "thinking" &&
              typeof part.text === "string"
                ? part.text
                : ""
            )
            .join("");
          return { delta: joined };
        }
      }
      return { delta: "" };
    }
    case "openai-completions": {
      const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : undefined;
      if (isObject(choice) && typeof choice.text === "string") {
        return { delta: choice.text };
      }
      return { delta: "" };
    }
    case "openai-responses": {
      if (parsed.type === "response.output_text.delta" && typeof parsed.delta === "string") {
        return { delta: parsed.delta };
      }
      if (parsed.type === "response.completed" && isObject(parsed.response)) {
        const full = extractOpenAiResponsesContent(parsed.response);
        if (full) {
          return { delta: "", fullReplacement: full };
        }
      }
      return { delta: "" };
    }
    case "anthropic": {
      if (
        parsed.type === "content_block_delta" &&
        isObject(parsed.delta) &&
        parsed.delta.type === "text_delta" &&
        typeof parsed.delta.text === "string"
      ) {
        return { delta: parsed.delta.text };
      }
      return { delta: "" };
    }
    case "google-gemini": {
      return { delta: extractGoogleGeminiContent(parsed) ?? "" };
    }
  }
}

function toStreamingUpstreamRequest(base: UpstreamRequest): UpstreamRequest {
  if (base.responseFormat === "google-gemini") {
    const streamUrl = base.url.includes(":generateContent")
      ? base.url.replace(":generateContent", ":streamGenerateContent") +
        (base.url.includes("?") ? "&alt=sse" : "?alt=sse")
      : base.url;
    return {
      ...base,
      url: streamUrl,
      headers: { ...base.headers, Accept: "text/event-stream" }
    };
  }
  return {
    ...base,
    headers: { ...base.headers, Accept: "text/event-stream" },
    body: { ...base.body, stream: true }
  };
}

export async function streamAiInlineCompletion(
  configRoot: string,
  input: AiInlineCompletionInput,
  options?: {
    workspaceRoot?: string;
    signal?: AbortSignal;
    onDelta?: (textSoFar: string) => void;
  }
): Promise<AiInlineCompletionResult> {
  const settings = await resolveEffectiveSettings(configRoot);
  validateReadySettings(settings);

  if (!settings.inlineCompletion) {
    return { completion: "" };
  }

  const prompt = buildAiCompletionPrompt(input, settings.maxTokens);
  let lastEmitted = "";
  const emitIfChanged = (candidate: string) => {
    if (candidate && candidate !== lastEmitted) {
      lastEmitted = candidate;
      options?.onDelta?.(candidate);
    }
  };

  if (settings.provider === "antigravity-acp") {
    try {
      const combinedPrompt = `${prompt.system}\n\n${prompt.user}\n\n重要：请直接返回结果内容本身，不要调用任何文件修改或终端工具。`;
      const rawContent = await runAntigravityAcpPrompt({
        command: settings.acpCommand,
        args: settings.acpArgs,
        cwd: options?.workspaceRoot ?? process.cwd(),
        prompt: combinedPrompt,
        model: settings.model,
        thinkingLevel: settings.completionThinkingLevel,
        timeoutMs: AI_COMPLETION_TIMEOUT_MS,
        signal: options?.signal,
        stopSequences: prompt.stopSequences,
        onChunk: (_delta, accumulated) => {
          const { text } = sanitizeProgressiveCompletion(
            accumulated,
            input.prefix,
            input.suffix,
            prompt.stopSequences,
            false
          );
          emitIfChanged(text);
        }
      });
      const { text: completion } = sanitizeProgressiveCompletion(
        rawContent,
        input.prefix,
        input.suffix,
        prompt.stopSequences,
        true
      );
      emitIfChanged(completion);
      return { completion };
    } catch (error) {
      const detail = getErrorMessage(error);
      if (!options?.signal?.aborted) {
        console.error(`AI ACP stream request failed: ${detail}`);
      }
      throw new ApiError(options?.signal?.aborted ? 499 : 502, `Antigravity 调用失败: ${detail}`);
    }
  }

  let baseUpstream: UpstreamRequest;
  let goContext:
    | { subscriptionStatus?: OpenCodeSubscriptionStatus; orgName?: string }
    | undefined;

  if (settings.provider === "opencode-go") {
    const credentials = await ensureValidOpenCodeGoCredentials(configRoot, {
      signal: options?.signal
    });
    goContext = {
      subscriptionStatus: credentials.subscriptionStatus,
      orgName: credentials.orgName
    };
    if (!getOpenCodeGoModelSpec(settings.model)) {
      await listOpenCodeGoModels(configRoot, { signal: options?.signal }).catch(() => undefined);
    }
    baseUpstream = buildOpenCodeGoUpstreamRequest(
      settings,
      prompt,
      settings.completionThinkingLevel,
      credentials
    );
  } else {
    baseUpstream = buildStandardHttpUpstreamRequest(
      settings,
      prompt,
      settings.completionThinkingLevel
    );
  }

  let upstream = toStreamingUpstreamRequest(baseUpstream);
  const streamAbort = new AbortController();
  const forwardAbort = () => streamAbort.abort();
  if (options?.signal) {
    if (options.signal.aborted) {
      streamAbort.abort();
    } else {
      options.signal.addEventListener("abort", forwardAbort, { once: true });
    }
  }

  try {
    let response = await sendJsonPost(
      upstream.url,
      upstream.headers,
      upstream.body,
      streamAbort.signal
    );

    if (response.status === 401 && settings.provider === "opencode-go") {
      const refreshed = await ensureValidOpenCodeGoCredentials(configRoot, {
        forceRefresh: true,
        signal: streamAbort.signal
      });
      goContext = {
        subscriptionStatus: refreshed.subscriptionStatus,
        orgName: refreshed.orgName
      };
      upstream = toStreamingUpstreamRequest(
        buildOpenCodeGoUpstreamRequest(
          settings,
          prompt,
          settings.completionThinkingLevel,
          refreshed
        )
      );
      response = await sendJsonPost(
        upstream.url,
        upstream.headers,
        upstream.body,
        streamAbort.signal
      );
    }

    if (response.status === 400) {
      const firstExcerpt = (await response.text().catch(() => "")).slice(0, 800);
      const clonedBody = { ...upstream.body };
      if (patchRejected400Body(clonedBody, firstExcerpt)) {
        upstream = { ...upstream, body: clonedBody };
        response = await sendJsonPost(
          upstream.url,
          upstream.headers,
          upstream.body,
          streamAbort.signal
        );
      } else {
        throw buildActionableUpstreamApiError(settings.provider, 400, firstExcerpt, goContext);
      }
    }

    if (!response.ok) {
      const excerpt = (await response.text().catch(() => "")).slice(0, 800);
      throw buildActionableUpstreamApiError(
        settings.provider,
        response.status,
        excerpt,
        goContext
      );
    }

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (!contentType.includes("text/event-stream") || !response.body) {
      const payload = await response.json();
      let extracted: string | undefined;
      switch (upstream.responseFormat) {
        case "google-gemini":
          extracted = extractGoogleGeminiContent(payload);
          break;
        case "anthropic":
          extracted = extractAnthropicContent(payload);
          break;
        case "openai-completions":
          extracted = extractOpenAiCompletionsContent(payload);
          break;
        case "openai-responses":
          extracted = extractOpenAiResponsesContent(payload);
          break;
        case "openai-chat":
          extracted = extractOpenAiChatContent(payload);
          break;
      }
      const { text: completion } = sanitizeProgressiveCompletion(
        extracted ?? "",
        input.prefix,
        input.suffix,
        prompt.stopSequences,
        true
      );
      emitIfChanged(completion);
      return { completion };
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let lineBuffer = "";
    let accumulated = "";

    const processLine = (rawLine: string): boolean => {
      const trimmed = rawLine.trim();
      if (!trimmed.startsWith("data:")) {
        return false;
      }
      const dataStr = trimmed.slice(5).trim();
      if (!dataStr || dataStr === "[DONE]") {
        return dataStr === "[DONE]";
      }
      try {
        const parsed = JSON.parse(dataStr) as unknown;
        const { delta, fullReplacement } = extractSseChunkDelta(upstream.responseFormat, parsed);
        if (fullReplacement !== undefined && !accumulated) {
          accumulated = fullReplacement;
        } else if (delta) {
          accumulated += delta;
        } else {
          return false;
        }
        const { text, hitStop } = sanitizeProgressiveCompletion(
          accumulated,
          input.prefix,
          input.suffix,
          prompt.stopSequences,
          false
        );
        emitIfChanged(text);
        return hitStop;
      } catch {
        return false;
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        lineBuffer += decoder.decode(value, { stream: true });
        let nlIdx = lineBuffer.indexOf("\n");
        let shouldStop = false;
        while (nlIdx >= 0) {
          const line = lineBuffer.slice(0, nlIdx);
          lineBuffer = lineBuffer.slice(nlIdx + 1);
          if (processLine(line)) {
            shouldStop = true;
            break;
          }
          nlIdx = lineBuffer.indexOf("\n");
        }
        if (shouldStop) {
          await reader.cancel().catch(() => undefined);
          streamAbort.abort();
          break;
        }
      }
      lineBuffer += decoder.decode();
      if (lineBuffer.trim()) {
        processLine(lineBuffer);
      }
    } finally {
      reader.releaseLock();
    }

    const { text: completion } = sanitizeProgressiveCompletion(
      accumulated,
      input.prefix,
      input.suffix,
      prompt.stopSequences,
      true
    );
    emitIfChanged(completion);
    return { completion };
  } finally {
    options?.signal?.removeEventListener("abort", forwardAbort);
  }
}

function extractJsonObjectSubstring(raw: string): string {
  const stripped = stripCodeFence(stripReasoningBlock(raw)).trim();
  const firstBrace = stripped.indexOf("{");
  const lastBrace = stripped.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return stripped.slice(firstBrace, lastBrace + 1);
  }
  const firstBracket = stripped.indexOf("[");
  const lastBracket = stripped.lastIndexOf("]");
  if (firstBracket >= 0 && lastBracket > firstBracket) {
    return `{"issues":${stripped.slice(firstBracket, lastBracket + 1)}}`;
  }
  return stripped;
}

export function parseProofreadIssuesFromModelOutput(
  paragraph: string,
  modelOutput: string
): AiProofreadIssue[] {
  if (!modelOutput.trim()) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJsonObjectSubstring(modelOutput));
  } catch {
    return [];
  }

  const rawIssues = Array.isArray(parsed)
    ? parsed
    : isObject(parsed) && Array.isArray(parsed.issues)
      ? parsed.issues
      : [];

  const resolved: AiProofreadIssue[] = [];
  let searchStart = 0;

  for (let index = 0; index < rawIssues.length; index += 1) {
    const entry = rawIssues[index];
    if (!isObject(entry)) {
      continue;
    }
    const original = typeof entry.original === "string" ? entry.original : "";
    const replacement = typeof entry.replacement === "string" ? entry.replacement : "";
    const reason =
      typeof entry.reason === "string" && entry.reason.trim().length > 0
        ? entry.reason.trim()
        : "建议优化表达或修正笔误";
    const rawSeverity = entry.severity;
    const severity: AiProofreadIssue["severity"] =
      rawSeverity === "error" || rawSeverity === "warning" || rawSeverity === "suggestion"
        ? rawSeverity
        : "warning";

    if (!original || original === replacement) {
      continue;
    }

    let offsetFrom = paragraph.indexOf(original, searchStart);
    if (offsetFrom < 0) {
      offsetFrom = paragraph.indexOf(original);
    }
    if (offsetFrom < 0) {
      continue;
    }
    const offsetTo = offsetFrom + original.length;

    if (resolved.some((prev) => offsetFrom < prev.offsetTo && offsetTo > prev.offsetFrom)) {
      continue;
    }

    searchStart = offsetTo;
    resolved.push({
      id: `issue-${index + 1}-${offsetFrom}`,
      original,
      replacement,
      reason,
      severity,
      offsetFrom,
      offsetTo
    });
  }

  return resolved.sort((a, b) => a.offsetFrom - b.offsetFrom);
}

export async function proofreadAiParagraph(
  configRoot: string,
  input: AiProofreadInput,
  options?: { workspaceRoot?: string; signal?: AbortSignal }
): Promise<AiProofreadResult> {
  const settings = await resolveEffectiveSettings(configRoot);
  validateReadySettings(settings);

  const activeRules = resolveActiveAiProofreadRules(settings.proofreadRules);
  if (!settings.autoProofread || !input.paragraph.trim() || activeRules.length === 0) {
    return { issues: [] };
  }

  const rulesSignature = computeAiProofreadRulesSignature(settings.proofreadRules);
  const cacheKey = crypto
    .createHash("sha1")
    .update(
      JSON.stringify([
        settings.provider,
        settings.baseUrl,
        settings.model,
        settings.proofreadThinkingLevel,
        settings.proofreadContextChars,
        rulesSignature,
        input.paragraph,
        (input.contextBefore ?? "").slice(-Math.max(0, settings.proofreadContextChars)),
        (input.contextAfter ?? "").slice(0, Math.max(0, settings.proofreadContextChars))
      ])
    )
    .digest("hex");

  const cachedIssues = proofreadResultCache.get(cacheKey);
  if (cachedIssues !== undefined) {
    // Refresh LRU position
    proofreadResultCache.delete(cacheKey);
    proofreadResultCache.set(cacheKey, cachedIssues);
    return { issues: cachedIssues.map((item) => ({ ...item })) };
  }

  const prompt = buildAiProofreadPrompt(input, settings);
  const content = await executeAiPrompt(
    configRoot,
    settings,
    prompt,
    settings.proofreadThinkingLevel,
    options
  );
  if (typeof content !== "string") {
    return { issues: [] };
  }

  const issues = parseProofreadIssuesFromModelOutput(input.paragraph, content);
  proofreadResultCache.set(cacheKey, issues);
  if (proofreadResultCache.size > PROOFREAD_CACHE_LIMIT) {
    const oldest = proofreadResultCache.keys().next().value;
    if (oldest !== undefined) {
      proofreadResultCache.delete(oldest);
    }
  }

  return {
    issues: issues.map((item) => ({ ...item }))
  };
}

export async function testAiConnection(
  configRoot: string,
  draftRaw?: string,
  options?: { workspaceRoot?: string }
): Promise<AiConnectionTestResult> {
  const baseConfig =
    draftRaw !== undefined
      ? validateAndNormalizeAiConfig(JSON.parse(draftRaw))
      : (await readAiCompletionConfig(configRoot)).value;

  const settings = resolveEffectiveSettingsFromConfig({
    ...baseConfig,
    enabled: true
  });

  if (settings.provider !== "antigravity-acp" && !settings.model.trim()) {
    throw new ApiError(400, "请先选择或填写模型名称（Model）。");
  }

  const startedAt = Date.now();
  const content = await executeAiPrompt(
    configRoot,
    {
      ...settings,
      maxTokens: Math.min(Math.max(settings.maxTokens, 32), 128)
    },
    {
      system: "Reply with the single word OK.",
      user: "Ping"
    },
    settings.completionThinkingLevel,
    options
  );
  const latencyMs = Date.now() - startedAt;
  const preview = stripCodeFence(stripReasoningBlock(content ?? "")).trim().slice(0, 80);

  return {
    ok: true,
    provider: settings.provider,
    model: settings.model || "(default Antigravity model)",
    latencyMs,
    message: preview ? `连接成功 (${latencyMs}ms): ${preview}` : `连接成功 (${latencyMs}ms)`
  };
}

export async function inspectAntigravityAcp(
  configRoot: string,
  draft?: { acpCommand?: string; acpArgs?: string[] },
  options?: { workspaceRoot?: string }
): Promise<AcpStatusResult> {
  const saved = (await readAiCompletionConfig(configRoot)).value;
  const effective = resolveEffectiveSettingsFromConfig({
    ...saved,
    ...(draft?.acpCommand !== undefined ? { acpCommand: draft.acpCommand } : {}),
    ...(draft?.acpArgs !== undefined ? { acpArgs: draft.acpArgs } : {})
  });

  return getAntigravityAcpStatus({
    command: effective.acpCommand,
    args: effective.acpArgs,
    cwd: options?.workspaceRoot ?? process.cwd()
  });
}

export async function triggerAntigravityAcpLogin(
  configRoot: string,
  input?: { methodId?: string; acpCommand?: string; acpArgs?: string[] },
  options?: { workspaceRoot?: string }
): Promise<AcpLoginResult> {
  const saved = (await readAiCompletionConfig(configRoot)).value;
  const effective = resolveEffectiveSettingsFromConfig({
    ...saved,
    ...(input?.acpCommand !== undefined ? { acpCommand: input.acpCommand } : {}),
    ...(input?.acpArgs !== undefined ? { acpArgs: input.acpArgs } : {})
  });

  return loginAntigravityAcp({
    command: effective.acpCommand,
    args: effective.acpArgs,
    cwd: options?.workspaceRoot ?? process.cwd(),
    methodId: input?.methodId
  });
}

export async function triggerAntigravityAcpUpgrade(
  configRoot: string,
  input?: { acpCommand?: string; acpArgs?: string[] },
  options?: { workspaceRoot?: string }
): Promise<AcpUpgradeResult> {
  const saved = (await readAiCompletionConfig(configRoot)).value;
  const effective = resolveEffectiveSettingsFromConfig({
    ...saved,
    ...(input?.acpCommand !== undefined ? { acpCommand: input.acpCommand } : {}),
    ...(input?.acpArgs !== undefined ? { acpArgs: input.acpArgs } : {})
  });

  return upgradeAntigravityCli({
    command: effective.acpCommand,
    args: effective.acpArgs,
    cwd: options?.workspaceRoot ?? process.cwd()
  });
}
