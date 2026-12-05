import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import {
  getErrorMessage,
  isAiCompletionProvider,
  isAiOpenAiWireFormat,
  type AiCompletionConfig,
  type AiCompletionProvider,
  type AiOpenAiWireFormat
} from "@blog-system/content-core";

import { runAntigravityAcpPrompt } from "./acp-client.js";
import { ApiError, ConfigValidationError } from "./errors.js";

export type { AiCompletionConfig, AiCompletionProvider, AiOpenAiWireFormat };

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
  temperature: number;
}

const AI_COMPLETION_CONFIG_FILE = "ai-completion.local.json";
const AI_COMPLETION_TIMEOUT_MS = 30_000;
const ANTHROPIC_MESSAGES_PATH = "/v1/messages";
const ANTHROPIC_VERSION_HEADER = "2023-06-01";
export const DEFAULT_OPENCODE_GO_BASE_URL = "https://opencode.ai/zen/go/v1";
const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";

// Stable per-process session identifier recommended by OpenCode Go so multi-turn
// / sequential requests from the same editor session share routing affinity.
const OPENCODE_SESSION_ID = `blog-system-${crypto.randomUUID()}`;

const DEFAULT_AI_COMPLETION_CONFIG: Required<
  Pick<AiCompletionConfig, "enabled" | "baseUrl" | "model" | "maxTokens" | "temperature">
> = {
  enabled: false,
  baseUrl: DEFAULT_OPENAI_BASE_URL,
  model: "",
  maxTokens: 128,
  temperature: 0.2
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

  if (raw.maxTokens !== undefined && typeof raw.maxTokens !== "number") {
    throw new ConfigValidationError('AI completion config requires "maxTokens" to be a number when provided.');
  }

  if (raw.temperature !== undefined && typeof raw.temperature !== "number") {
    throw new ConfigValidationError('AI completion config requires "temperature" to be a number when provided.');
  }

  const normalized: AiCompletionConfig = {
    enabled: raw.enabled,
    baseUrl: raw.baseUrl,
    model: raw.model
  };

  if (raw.apiKey !== undefined) {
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
  if (raw.maxTokens !== undefined) {
    normalized.maxTokens = raw.maxTokens;
  }
  if (raw.temperature !== undefined) {
    normalized.temperature = raw.temperature;
  }

  return normalized;
}

async function readAiCompletionConfig(configRoot: string): Promise<AiCompletionConfigPayload> {
  const configPath = path.join(configRoot, AI_COMPLETION_CONFIG_FILE);
  let raw: string;

  try {
    raw = await fs.readFile(configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      const value = validateAndNormalizeAiConfig({ ...DEFAULT_AI_COMPLETION_CONFIG });
      return {
        raw: `${JSON.stringify(value, null, 2)}\n`,
        value
      };
    }
    throw error;
  }

  const value = validateAndNormalizeAiConfig(JSON.parse(raw));
  return {
    raw: `${JSON.stringify(value, null, 2)}\n`,
    value
  };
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

  return {
    raw: normalizedRaw,
    value
  };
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

function detectProviderFromBaseUrl(baseUrl: string): AiCompletionProvider {
  const lowered = baseUrl.toLowerCase();
  if (lowered.includes("opencode.ai/zen/go") || lowered.includes("opencode.ai/inference/go")) {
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

  // When opencode-go is selected and baseUrl was left blank or at the stock OpenAI default,
  // route to the official OpenCode Go subscription endpoint automatically.
  const baseUrl =
    provider === "opencode-go" &&
    (!rawBaseUrl.trim() || rawBaseUrl.trim() === DEFAULT_OPENAI_BASE_URL)
      ? firstNonEmptyEnv(process.env.OPENCODE_GO_API_BASE) ?? DEFAULT_OPENCODE_GO_BASE_URL
      : rawBaseUrl;

  const model = firstNonEmptyEnv(process.env.AI_COMPLETION_MODEL) ?? config.model;
  const apiKey =
    firstNonEmptyEnv(
      process.env.AI_COMPLETION_API_KEY,
      config.apiKey,
      provider === "opencode-go"
        ? firstNonEmptyEnv(process.env.OPENCODE_GO_API_KEY, process.env.OPENCODE_API_KEY)
        : undefined,
      provider === "antigravity-acp" ? process.env.GEMINI_API_KEY : undefined
    );

  const enabled =
    enabledEnv === "true" || enabledEnv === "1"
      ? true
      : enabledEnv === "false" || enabledEnv === "0"
        ? false
        : config.enabled;

  const acpCommand =
    firstNonEmptyEnv(process.env.AI_ACP_COMMAND, config.acpCommand, process.env.AGY_BIN) ?? "agy";
  const acpArgs = config.acpArgs && config.acpArgs.length > 0 ? config.acpArgs : ["acp"];

  // Infer wire format when baseUrl explicitly ends with `/completions` (not `/chat/completions`)
  // or `/responses`.
  const trimmedBase = baseUrl.replace(/\/+$/, "");
  const inferredWireFormat: AiOpenAiWireFormat =
    config.wireFormat ??
    (trimmedBase.endsWith("/responses")
      ? "responses"
      : trimmedBase.endsWith("/completions") && !trimmedBase.endsWith("/chat/completions")
        ? "completions"
        : "chat");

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
    temperature: config.temperature ?? DEFAULT_AI_COMPLETION_CONFIG.temperature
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

function normalizeUpstreamModel(provider: AiCompletionProvider, model: string): string {
  const trimmed = model.trim();
  if (provider === "opencode-go") {
    return trimmed.replace(/^opencode[-_]go\//i, "");
  }
  return trimmed;
}

interface PromptPair {
  system: string;
  user: string;
  stopSequences?: string[];
  maxTokensOverride?: number;
}

function buildAiCompletionPrompt(input: AiInlineCompletionInput): PromptPair {
  const languageHint =
    input.language === "latex"
      ? "光标当前处于 LaTeX 数学环境中。"
      : "光标当前处于 Markdown 文本中。";

  return {
    system:
      "你是 Markdown+LaTeX 写作编辑器的 inline 补全引擎,只返回要插入到 <cursor/> 处的文本,不要解释、不要代码围栏、不要重复已存在的文本;优先补全 LaTeX 环境(\\begin/\\end 配对)、数学语法、tikzcd 交换图",
    user: `${languageHint}\n<prefix>${input.prefix}</prefix><cursor/><suffix>${input.suffix}</suffix>`,
    stopSequences: ["\n\n"]
  };
}

function buildAiProofreadPrompt(input: AiProofreadInput): PromptPair {
  const before = input.contextBefore?.trim()
    ? `<context_before>\n${input.contextBefore.slice(-300)}\n</context_before>\n`
    : "";
  const after = input.contextAfter?.trim()
    ? `\n<context_after>\n${input.contextAfter.slice(0, 300)}\n</context_after>`
    : "";

  return {
    system: [
      "你是专业的 Markdown + LaTeX 学术与技术写作审校助手。",
      "请仅检查 <target_paragraph> 内的错别字、明显语病、标点搭配错误、中英文混排笔误，或损坏的 LaTeX 语法（如命令拼写错误、括号未配对）。",
      "严格保留作者文风与合法的数学公式，若无确切问题必须返回空数组。",
      "只输出严格合法的 JSON（不要代码围栏、不要任何额外说明）：",
      '{"issues":[{"original":"段落内需替换的精确原文字段","replacement":"修复后的文本","reason":"简短审查原因(18字以内)","severity":"error|warning|suggestion"}]}'
    ].join("\n"),
    user: `${before}<target_paragraph>\n${input.paragraph}\n</target_paragraph>${after}`,
    maxTokensOverride: 512
  };
}

interface UpstreamRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  responseFormat: "openai-chat" | "openai-completions" | "openai-responses" | "anthropic";
}

function buildHttpUpstreamRequest(
  settings: EffectiveAiCompletionSettings,
  prompt: PromptPair
): UpstreamRequest {
  const maxTokens = Math.max(settings.maxTokens, prompt.maxTokensOverride ?? 0);
  const model = normalizeUpstreamModel(settings.provider, settings.model);
  const rawBase = settings.baseUrl.replace(/\/+$/, "");

  const isOpenCodeGoAnthropic =
    settings.provider === "opencode-go" && rawBase.endsWith("/messages");

  if (settings.provider === "anthropic" || isOpenCodeGoAnthropic) {
    const url = rawBase.endsWith(ANTHROPIC_MESSAGES_PATH) || rawBase.endsWith("/messages")
      ? rawBase
      : `${rawBase}${ANTHROPIC_MESSAGES_PATH}`;
    return {
      url,
      headers: {
        "content-type": "application/json",
        ...(settings.apiKey ? { "x-api-key": settings.apiKey } : {}),
        "anthropic-version": ANTHROPIC_VERSION_HEADER,
        ...(settings.provider === "opencode-go" ? { "x-opencode-session": OPENCODE_SESSION_ID } : {})
      },
      body: {
        model,
        max_tokens: maxTokens,
        temperature: settings.temperature,
        system: prompt.system,
        messages: [{ role: "user", content: prompt.user }],
        ...(prompt.stopSequences ? { stop_sequences: prompt.stopSequences } : {})
      },
      responseFormat: "anthropic"
    };
  }

  const commonHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    ...(settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {}),
    ...(settings.provider === "opencode-go" ? { "x-opencode-session": OPENCODE_SESSION_ID } : {})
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
        max_tokens: maxTokens,
        temperature: settings.temperature,
        ...(prompt.stopSequences ? { stop: prompt.stopSequences } : {})
      },
      responseFormat: "openai-completions"
    };
  }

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
        temperature: settings.temperature
      },
      responseFormat: "openai-responses"
    };
  }

  const url = rawBase.endsWith("/chat/completions") ? rawBase : `${rawBase}/chat/completions`;
  return {
    url,
    headers: commonHeaders,
    body: {
      model,
      messages: [
        { role: "system", content: prompt.system },
        { role: "user", content: prompt.user }
      ],
      max_tokens: maxTokens,
      temperature: settings.temperature,
      ...(prompt.stopSequences ? { stop: prompt.stopSequences } : {})
    },
    responseFormat: "openai-chat"
  };
}

function extractOpenAiChatContent(payload: unknown): string | undefined {
  const choice = (payload as { choices?: Array<{ message?: { content?: unknown }; text?: unknown }> })
    .choices?.[0];
  if (typeof choice?.message?.content === "string") {
    return choice.message.content;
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
      if (typeof item.text === "string") {
        parts.push(item.text);
      } else if (Array.isArray(item.content)) {
        for (const block of item.content) {
          if (isObject(block) && typeof block.text === "string") {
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

  for (const block of blocks) {
    if (isObject(block) && block.type === "text" && typeof block.text === "string") {
      return block.text;
    }
  }
  return undefined;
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
  // Antigravity ACP can run with the agent's default account model when `model` is omitted;
  // HTTP providers require an explicit model identifier.
  if (settings.provider !== "antigravity-acp" && !settings.model.trim()) {
    throw new ApiError(400, "AI completion is not enabled.");
  }
}

async function executeAiPrompt(
  settings: EffectiveAiCompletionSettings,
  prompt: PromptPair,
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
        apiKey: settings.apiKey,
        timeoutMs: AI_COMPLETION_TIMEOUT_MS,
        signal: options?.signal
      });
    } catch (error) {
      console.error(`AI ACP request failed: ${getErrorMessage(error)}`);
      throw new ApiError(502, "AI completion request failed.");
    }
  }

  const upstream = buildHttpUpstreamRequest(settings, prompt);
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  options?.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timeout = setTimeout(() => controller.abort(), AI_COMPLETION_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(upstream.url, {
      method: "POST",
      signal: controller.signal,
      headers: upstream.headers,
      body: JSON.stringify(upstream.body)
    });
  } catch (error) {
    console.error(`AI completion request failed: ${getErrorMessage(error)}`);
    throw new ApiError(502, "AI completion request failed.");
  } finally {
    clearTimeout(timeout);
    options?.signal?.removeEventListener("abort", onExternalAbort);
  }

  if (!response.ok) {
    const excerpt = (await response.text().catch(() => "")).slice(0, 500);
    console.error(`AI completion upstream responded ${response.status}: ${excerpt}`);
    throw new ApiError(502, "AI completion request failed.");
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    console.error(`AI completion upstream returned invalid JSON: ${getErrorMessage(error)}`);
    throw new ApiError(502, "AI completion request failed.");
  }

  switch (upstream.responseFormat) {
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

  // Trim suffix overlap (up to 24 chars) so e.g. `+ 1$` before an existing `$` becomes `+ 1`.
  const maxSuffixOverlap = Math.min(result.length, suffix.length, 24);
  for (let len = maxSuffixOverlap; len >= 1; len -= 1) {
    if (result.endsWith(suffix.slice(0, len))) {
      // Only strip single-character overlap when it is a closing delimiter like $, ), }, ], `
      if (len === 1 && !/^[$)}\]`]$/.test(suffix[0])) {
        continue;
      }
      result = result.slice(0, result.length - len);
      break;
    }
  }

  // Trim prefix overlap if the model echoed the tail of `prefix` (minimum 3 chars to avoid false hits).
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

  const prompt = buildAiCompletionPrompt(input);
  const content = await executeAiPrompt(settings, prompt, options);

  if (typeof content !== "string") {
    return { completion: "" };
  }

  const rawCompletion = stripCodeFence(stripReasoningBlock(content)).trimEnd();
  const completion = trimCompletionBoundaryOverlap(rawCompletion, input.prefix, input.suffix);
  return { completion };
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

    // Avoid overlapping ranges in the same paragraph pass.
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

  if (!settings.autoProofread || !input.paragraph.trim()) {
    return { issues: [] };
  }

  const prompt = buildAiProofreadPrompt(input);
  const content = await executeAiPrompt(settings, prompt, options);
  if (typeof content !== "string") {
    return { issues: [] };
  }

  return {
    issues: parseProofreadIssuesFromModelOutput(input.paragraph, content)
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
    throw new ApiError(400, "请先填写模型名称（Model）。");
  }

  const startedAt = Date.now();
  const content = await executeAiPrompt(
    {
      ...settings,
      maxTokens: Math.min(Math.max(settings.maxTokens, 32), 128)
    },
    {
      system: "Reply with the single word OK.",
      user: "Ping"
    },
    options
  );
  const latencyMs = Date.now() - startedAt;
  const preview = stripCodeFence(stripReasoningBlock(content ?? "")).trim().slice(0, 80);

  return {
    ok: true,
    provider: settings.provider,
    model: settings.model || "(default ACP model)",
    latencyMs,
    message: preview ? `连接成功 (${latencyMs}ms): ${preview}` : `连接成功 (${latencyMs}ms)`
  };
}
