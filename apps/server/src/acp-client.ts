import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";

import { getErrorMessage, type AiThinkingLevel } from "@blog-system/content-core";

/**
 * Google Antigravity Agent Client (`acp-stdio` + automatic `cli-print` compatibility fallback).
 *
 * Supports all real-world Antigravity installations with ZERO API keys:
 * 1. Modern Antigravity CLI (`agy >= 1.5.0`):
 *    Runs `agy acp` over JSON-RPC 2.0 stdio (`initialize`, `authenticate`, `session/new`,
 *    `session/set_config_option` for `model` and `thought_level`, `session/prompt`).
 * 2. Standalone ACP Registry Server (`agy_acp_server` / `agy_acp_server.exe` / `.par`):
 *    Automatically strips `"acp"` positional subcommand and speaks JSON-RPC 2.0 stdio directly.
 * 3. Pre-1.5 Antigravity CLI (`agy 1.3.x / 1.4.x` without `acp` subcommand, which exits code=2
 *    with `Error: unexpected argument "acp". Prompts are read only from -p/--print...`):
 *    Automatically detects legacy CLI on first probe, discovers models via `agy models`, maps
 *    per-task `thinkingLevel` onto `<model>-<effort>` variants / `--effort`, executes headless
 *    prompts via `agy --model <id> --print "<prompt>"`, and offers one-click `agy update`.
 */

export interface AcpProcessEventMap {
  exit: [code: number | null, signal: NodeJS.Signals | null];
  close: [code: number | null, signal: NodeJS.Signals | null];
  error: [error: Error];
}

export interface AcpProcessLike {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly killed: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  on<K extends keyof AcpProcessEventMap>(
    event: K,
    listener: (...args: AcpProcessEventMap[K]) => void
  ): this;
}

export type AcpSpawnFactory = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv }
) => AcpProcessLike;

export interface AcpAuthMethod {
  id: string;
  name: string;
  description?: string;
  type?: string;
  args?: string[];
}

export interface AcpConfigOptionChoice {
  value: string;
  name: string;
}

export interface AcpSessionConfigOption {
  id: string;
  name: string;
  category?: string;
  currentValue?: string;
  options: AcpConfigOptionChoice[];
}

export type AntigravityRuntimeMode = "acp-stdio" | "cli-print";

export interface AcpStatusResult {
  installed: boolean;
  authenticated: boolean;
  runtimeMode?: AntigravityRuntimeMode;
  supportsUpgrade?: boolean;
  resolvedBinary?: string;
  agentName?: string;
  agentVersion?: string;
  authMethods: AcpAuthMethod[];
  models: AcpConfigOptionChoice[];
  thoughtLevels: AcpConfigOptionChoice[];
  currentModel?: string;
  currentThoughtLevel?: string;
  message?: string;
}

export interface AcpLoginResult {
  ok: boolean;
  authenticated: boolean;
  methodId: string;
  authUrl?: string;
  status: AcpStatusResult;
  message: string;
}

export interface AcpUpgradeResult {
  ok: boolean;
  output: string;
  status: AcpStatusResult;
  message: string;
}

export interface AcpPromptOptions {
  command: string;
  args: string[];
  cwd: string;
  prompt: string;
  model?: string;
  thinkingLevel?: AiThinkingLevel;
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface AcpInitializeMetadata {
  agentName?: string;
  agentVersion?: string;
  authMethods: AcpAuthMethod[];
}

interface LegacyCliCatalogCache {
  version: string;
  models: AcpConfigOptionChoice[];
  thoughtLevels: AcpConfigOptionChoice[];
  variantsByBaseModel: Map<string, Map<string, string>>;
  allRawModelIds: Set<string>;
  authenticated: boolean;
}

export class AcpClientError extends Error {
  constructor(
    message: string,
    readonly code?: number
  ) {
    super(message);
    this.name = "AcpClientError";
  }
}

const STRIPPED_AGY_ENV_KEYS_LOWER = new Set([
  "gemini_api_key",
  "google_api_key",
  "gemini_home",
  "electron_run_as_node",
  "chrome_crashpad_pipe_name",
  "agy_cli_disable_auto_update",
  "pythonunbuffered"
]);

/**
 * Builds a clean subprocess environment for `agy` so stray `GEMINI_API_KEY` or
 * Electron's `ELECTRON_RUN_AS_NODE` never hijack Google OAuth or break binary launch.
 */
export function buildAgyEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) {
      continue;
    }
    if (STRIPPED_AGY_ENV_KEYS_LOWER.has(key.toLowerCase())) {
      continue;
    }
    env[key] = value;
  }
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "1";
  env.PYTHONUNBUFFERED = "1";
  return env;
}

/** Scrubs OAuth tokens, API keys, and query secrets from `agy` stderr before logging or UI display. */
export function redactAgyStderr(text: string): string {
  return text
    .replace(/(https:\/\/accounts\.google\.com(?:\/[^\s"'?]*)?)\?[^\s"']+/gi, "$1?[REDACTED]")
    .replace(/\bBearer\s+[^\s"'`]+/gi, "Bearer [REDACTED]")
    .replace(/ya29\.[0-9A-Za-z._-]+/g, "[REDACTED]")
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED]")
    .replace(
      /\b(access_token|refresh_token|id_token|client_secret|api_key|key)=[^&\s"']+/gi,
      "$1=[REDACTED]"
    );
}

/** Strips terminal ANSI escape codes from CLI stdout/stderr. */
function stripAnsi(text: string): string {
  const ansiPattern = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");
  return text.replace(ansiPattern, "").replace(/\r\n/g, "\n");
}

/**
 * Detects the exact CLI parser error emitted by pre-1.5 `agy` binaries that do not
 * yet have the `acp` subcommand:
 * `Error: unexpected argument "acp". Prompts are read only from -p/--print, -i/--prompt-interactive, or stdin...`
 */
export function isLegacyAgyNoAcpSubcommandError(message: string): boolean {
  return (
    /unexpected argument ["']?acp["']?/i.test(message) ||
    /Prompts are read only from -p\/--print/i.test(message) ||
    /unknown (?:command|subcommand) ["']?acp["']?/i.test(message)
  );
}

function isStandaloneAcpServerBinary(commandPath: string): boolean {
  const base = (commandPath.trim().split(/[/\\]/).pop() ?? "").toLowerCase();
  return base.startsWith("agy_acp_server");
}

function isExecutableFileSync(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = fsSync.statSync(candidate);
    if (!stat.isFile()) {
      return false;
    }
    if (platform !== "win32" && process.platform !== "win32") {
      fsSync.accessSync(candidate, fsSync.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (env[key] !== undefined) {
    return env[key];
  }
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && v !== undefined) {
      return v;
    }
  }
  return undefined;
}

/**
 * Resolves `"agy"` across Windows (`%LOCALAPPDATA%\agy\bin\agy.exe`, `~/.local/bin/agy.exe`,
 * `PATH` `.exe` before `.cmd` IDE shims) and Unix (`~/.local/bin/agy`, `PATH`).
 * Custom commands or paths are returned unchanged if not `"agy"`.
 */
export function resolveAntigravityExecutable(
  configuredCommand: string,
  options?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; home?: string }
): string {
  const trimmed = configuredCommand.trim() || "agy";
  if (customTestSpawnFactory) {
    return trimmed;
  }

  // Keep explicit paths or non-default binary names as configured.
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.toLowerCase() !== "agy") {
    return trimmed;
  }

  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const home = options?.home ?? os.homedir();
  const pathRaw = getEnvCaseInsensitive(env, "PATH") ?? "";
  const sep = platform === "win32" ? ";" : path.delimiter;
  const pathDirs = pathRaw
    .split(sep)
    .map((part) => part.trim().replace(/^"(.*)"$/, "$1"))
    .filter((part) => part.length > 0);

  const candidates: string[] = [];
  if (platform === "win32") {
    const localAppData =
      getEnvCaseInsensitive(env, "LOCALAPPDATA") || path.join(home, "AppData", "Local");
    candidates.push(path.join(localAppData, "agy", "bin", "agy.exe"));
    candidates.push(path.join(home, ".local", "bin", "agy.exe"));
    for (const dir of pathDirs) {
      candidates.push(path.join(dir, "agy.exe"));
    }
    for (const dir of pathDirs) {
      candidates.push(path.join(dir, "agy.cmd"));
      candidates.push(path.join(dir, "agy.bat"));
    }
  } else {
    candidates.push(path.join(home, ".local", "bin", "agy"));
    for (const dir of pathDirs) {
      candidates.push(path.join(dir, "agy"));
    }
  }

  const resolved = candidates.find((candidate) => isExecutableFileSync(candidate, platform));
  return resolved ?? trimmed;
}

/** Normalizes ACP launch args (e.g. removes `"acp"` for standalone `agy_acp_server` binaries). */
export function normalizeAcpLaunchArgs(resolvedCommand: string, configuredArgs: string[]): string[] {
  if (isStandaloneAcpServerBinary(resolvedCommand)) {
    const filtered = configuredArgs.filter((arg) => arg.trim().toLowerCase() !== "acp");
    return filtered;
  }
  return configuredArgs.length > 0 ? configuredArgs : ["acp"];
}

const defaultSpawnFactory: AcpSpawnFactory = (command, args, options) => {
  const isWinCmdShim =
    process.platform === "win32" && /\.(?:cmd|bat)$/i.test(command.trim());
  return spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    ...(isWinCmdShim ? { shell: true } : {})
  }) as ChildProcessWithoutNullStreams;
};

let customTestSpawnFactory: AcpSpawnFactory | null = null;
let activeSpawnFactory: AcpSpawnFactory = defaultSpawnFactory;

const legacyPrintModeBinaries = new Set<string>();
const legacyCatalogByBinary = new Map<string, LegacyCliCatalogCache>();
const unsupportedPrintFlagsByBinary = new Map<string, Set<string>>();

/** Test hook to inject a fake in-memory stdio ACP agent without spawning an external binary. */
export function setAcpSpawnFactoryForTests(factory: AcpSpawnFactory | null): void {
  customTestSpawnFactory = factory;
  activeSpawnFactory = factory ?? defaultSpawnFactory;
  legacyPrintModeBinaries.clear();
  legacyCatalogByBinary.clear();
  unsupportedPrintFlagsByBinary.clear();
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function extractChunkText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map((item) => extractChunkText(item)).join("");
  }
  if (isObject(content)) {
    if (content.type === "text" && typeof content.text === "string") {
      return content.text;
    }
    if (typeof content.text === "string") {
      return content.text;
    }
  }
  return "";
}

function parseAuthMethods(raw: unknown): AcpAuthMethod[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const methods: AcpAuthMethod[] = [];
  for (const item of raw) {
    if (!isObject(item) || typeof item.id !== "string" || !item.id.trim()) {
      continue;
    }
    const args =
      Array.isArray(item.args) && item.args.every((arg) => typeof arg === "string")
        ? [...item.args]
        : undefined;
    methods.push({
      id: item.id.trim(),
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : item.id.trim(),
      ...(typeof item.description === "string" && item.description.trim()
        ? { description: item.description.trim() }
        : {}),
      ...(typeof item.type === "string" && item.type.trim() ? { type: item.type.trim() } : {}),
      ...(args ? { args } : {})
    });
  }
  return methods;
}

function flattenConfigOptionChoices(rawOptions: unknown): AcpConfigOptionChoice[] {
  if (!Array.isArray(rawOptions)) {
    return [];
  }
  const choices: AcpConfigOptionChoice[] = [];
  for (const entry of rawOptions) {
    if (!isObject(entry)) {
      continue;
    }
    if (Array.isArray(entry.options)) {
      choices.push(...flattenConfigOptionChoices(entry.options));
      continue;
    }
    const value =
      typeof entry.value === "string" && entry.value.trim()
        ? entry.value.trim()
        : typeof entry.id === "string" && entry.id.trim()
          ? entry.id.trim()
          : "";
    if (!value) {
      continue;
    }
    const name =
      typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : value;
    choices.push({ value, name });
  }
  return choices;
}

export function parseSessionConfigOptions(sessionPayload: unknown): {
  configOptions: AcpSessionConfigOption[];
  legacyModels: AcpConfigOptionChoice[];
  legacyCurrentModel?: string;
} {
  if (!isObject(sessionPayload)) {
    return { configOptions: [], legacyModels: [] };
  }

  const configOptions: AcpSessionConfigOption[] = [];
  if (Array.isArray(sessionPayload.configOptions)) {
    for (const item of sessionPayload.configOptions) {
      if (!isObject(item) || typeof item.id !== "string" || !item.id.trim()) {
        continue;
      }
      configOptions.push({
        id: item.id.trim(),
        name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : item.id.trim(),
        ...(typeof item.category === "string" && item.category.trim()
          ? { category: item.category.trim() }
          : {}),
        ...(typeof item.currentValue === "string" ? { currentValue: item.currentValue } : {}),
        options: flattenConfigOptionChoices(item.options)
      });
    }
  }

  const legacyModels: AcpConfigOptionChoice[] = [];
  let legacyCurrentModel: string | undefined;
  if (isObject(sessionPayload.models)) {
    if (typeof sessionPayload.models.currentModelId === "string") {
      legacyCurrentModel = sessionPayload.models.currentModelId;
    }
    if (Array.isArray(sessionPayload.models.availableModels)) {
      for (const m of sessionPayload.models.availableModels) {
        if (!isObject(m)) {
          continue;
        }
        const modelId =
          typeof m.modelId === "string"
            ? m.modelId.trim()
            : typeof m.id === "string"
              ? m.id.trim()
              : "";
        if (modelId) {
          legacyModels.push({
            value: modelId,
            name: typeof m.name === "string" && m.name.trim() ? m.name.trim() : modelId
          });
        }
      }
    }
  }

  return { configOptions, legacyModels, legacyCurrentModel };
}

function findModelConfigOption(
  options: AcpSessionConfigOption[]
): AcpSessionConfigOption | undefined {
  return (
    options.find((opt) => opt.category === "model") ??
    options.find((opt) => opt.id.toLowerCase() === "model") ??
    options.find((opt) => opt.name.toLowerCase() === "model")
  );
}

function findThoughtLevelConfigOption(
  options: AcpSessionConfigOption[]
): AcpSessionConfigOption | undefined {
  return (
    options.find((opt) => opt.category === "thought_level") ??
    options.find((opt) => {
      const lowered = opt.id.toLowerCase();
      return (
        lowered === "thought_level" ||
        lowered === "thinking_level" ||
        lowered === "reasoning_effort"
      );
    }) ??
    options.find((opt) => opt.name.toLowerCase().includes("thinking"))
  );
}

/**
 * Resolves our normalized `AiThinkingLevel` (`none | low | medium | high | xhigh`)
 * onto the exact option value advertised by an ACP agent's `thought_level` config
 * option (e.g. Antigravity ACP advertises `low`/`Low`, `medium`/`Medium`, `high`/`High`, `xhigh`/`Extra`, `max`/`Max`).
 */
export function resolveAcpThoughtLevelValue(
  level: AiThinkingLevel,
  choices: readonly AcpConfigOptionChoice[]
): string {
  const preferenceOrder: Record<AiThinkingLevel, readonly string[]> = {
    none: ["none", "off", "minimal", "low"],
    low: ["low", "minimal", "none"],
    medium: ["medium", "med", "low", "high"],
    high: ["high", "extra", "max", "medium"],
    xhigh: ["max", "xhigh", "extra", "high"]
  };

  if (choices.length > 0) {
    for (const candidate of preferenceOrder[level]) {
      const exact = choices.find(
        (choice) =>
          choice.value.toLowerCase() === candidate || choice.name.toLowerCase() === candidate
      );
      if (exact) {
        return exact.value;
      }
    }
    return choices[0].value;
  }

  switch (level) {
    case "none":
    case "low":
      return "Low";
    case "medium":
      return "Medium";
    case "high":
      return "High";
    case "xhigh":
      return "Max";
  }
}

function resolveModelChoiceValue(
  requestedModel: string,
  choices: readonly AcpConfigOptionChoice[]
): string {
  const trimmed = requestedModel.trim();
  if (!trimmed || choices.length === 0) {
    return trimmed;
  }
  const exact = choices.find((c) => c.value === trimmed);
  if (exact) {
    return exact.value;
  }
  const caseInsensitive = choices.find(
    (c) =>
      c.value.toLowerCase() === trimmed.toLowerCase() ||
      c.name.toLowerCase() === trimmed.toLowerCase()
  );
  return caseInsensitive ? caseInsensitive.value : trimmed;
}

function extractFirstHttpUrl(text: string): string | undefined {
  const match = /https?:\/\/[^\s"'<>]+/.exec(text);
  return match?.[0];
}

// --- One-shot helper runner for CLI inspection, legacy `--print` fallback, and `agy update` ---

async function runCliSubprocess(options: {
  command: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  if (options.signal?.aborted) {
    throw new AcpClientError("Antigravity CLI request aborted.");
  }

  const proc = activeSpawnFactory(options.command, options.args, {
    cwd: options.cwd,
    env: buildAgyEnv(process.env)
  });

  // Close stdin immediately so non-interactive CLI subcommands (`--version`, `models`, `--print`) never block waiting on stdin EOF!
  try {
    proc.stdin.end();
  } catch {
    // ignore
  }

  let stdout = "";
  let stderr = "";
  proc.stdout.setEncoding("utf8");
  proc.stderr.setEncoding("utf8");

  proc.stdout.on("data", (chunk: string | Buffer) => {
    stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  });
  proc.stderr.on("data", (chunk: string | Buffer) => {
    stderr = (stderr + (typeof chunk === "string" ? chunk : chunk.toString("utf8"))).slice(-8192);
  });

  return await new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        fn();
      };

      const onAbort = () => {
        try {
          proc.kill();
        } catch {
          // ignore
        }
        finish(() => reject(new AcpClientError("Antigravity CLI request aborted.")));
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // ignore
        }
        finish(() =>
          reject(new AcpClientError(`Antigravity CLI timed out after ${options.timeoutMs}ms.`))
        );
      }, options.timeoutMs);

      proc.on("error", (error) => {
        finish(() => reject(error));
      });
      proc.on("close", (code) => {
        finish(() =>
          resolve({
            code,
            stdout: stripAnsi(stdout),
            stderr: redactAgyStderr(stripAnsi(stderr))
          })
        );
      });
      proc.on("exit", (code) => {
        // Fallback if `close` doesn't fire on synthetic test streams
        setTimeout(() => {
          finish(() =>
            resolve({
              code,
              stdout: stripAnsi(stdout),
              stderr: redactAgyStderr(stripAnsi(stderr))
            })
          );
        }, 50).unref?.();
      });
    }
  );
}

const PRINT_EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"] as const;
const PRINT_EFFORT_SUFFIXES = PRINT_EFFORT_ORDER.flatMap((effort) => [
  { suffix: `-${effort}-effort`, effort },
  { suffix: `-${effort}`, effort }
]).sort((a, b) => b.suffix.length - a.suffix.length);

/**
 * Parses `agy models` stdout (`id\tname` or `id  name` per line) into deduplicated
 * base model families + effort variant lookup map.
 */
export function parseLegacyAgyModelsOutput(stdout: string): {
  models: AcpConfigOptionChoice[];
  thoughtLevels: AcpConfigOptionChoice[];
  variantsByBaseModel: Map<string, Map<string, string>>;
  allRawModelIds: Set<string>;
} {
  const models: AcpConfigOptionChoice[] = [];
  const seenBaseIds = new Set<string>();
  const seenEfforts = new Set<string>();
  const variantsByBaseModel = new Map<string, Map<string, string>>();
  const allRawModelIds = new Set<string>();

  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line || /^[-=]+$/.test(line) || /^(?:model|id|available models)\b/i.test(line)) {
      continue;
    }
    const tabParts = line.split("\t").map((s) => s.trim()).filter(Boolean);
    const spaceMatch = /^([a-z0-9][a-z0-9._-]*)(?:\s+(.*))?$/i.exec(line);
    const rawId = tabParts[0] ?? spaceMatch?.[1] ?? "";
    if (!rawId || !/^[a-z0-9][a-z0-9._-]*$/i.test(rawId)) {
      continue;
    }
    const rawName = tabParts[1] ?? spaceMatch?.[2]?.trim() ?? rawId;
    allRawModelIds.add(rawId);

    const matchedSuffix = PRINT_EFFORT_SUFFIXES.find(
      ({ suffix }) => rawId.length > suffix.length && rawId.toLowerCase().endsWith(suffix)
    );

    if (matchedSuffix) {
      const baseId = rawId.slice(0, -matchedSuffix.suffix.length);
      // Do not strip `-medium` from fixed-only models like `gpt-oss-120b-medium` unless other siblings or known families exist
      const isFixedVariant = /^gpt-oss-/i.test(rawId);
      if (!isFixedVariant) {
        seenEfforts.add(matchedSuffix.effort);
        let map = variantsByBaseModel.get(baseId);
        if (!map) {
          map = new Map<string, string>();
          variantsByBaseModel.set(baseId, map);
        }
        map.set(matchedSuffix.effort, rawId);
        if (!seenBaseIds.has(baseId)) {
          seenBaseIds.add(baseId);
          const cleanName = rawName.replace(/\s*\((?:low|medium|high|extra|xhigh|max)\)\s*$/i, "").trim();
          models.push({ value: baseId, name: cleanName || baseId });
        }
        continue;
      }
    }

    if (!seenBaseIds.has(rawId)) {
      seenBaseIds.add(rawId);
      models.push({ value: rawId, name: rawName });
    }
  }

  const labelMap: Record<string, string> = {
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: "Extra",
    max: "Max"
  };

  const thoughtLevels: AcpConfigOptionChoice[] = (
    seenEfforts.size > 0 ? PRINT_EFFORT_ORDER.filter((e) => seenEfforts.has(e)) : PRINT_EFFORT_ORDER
  ).map((e) => ({
    value: e,
    name: labelMap[e] ?? e
  }));

  return { models, thoughtLevels, variantsByBaseModel, allRawModelIds };
}

function hasLocalAntigravityTokenFile(): boolean {
  const home = os.homedir();
  const candidates = [
    process.env.ANTIGRAVITY_CLI_HOME?.trim(),
    process.env.AGY_HOME?.trim(),
    home ? path.join(home, ".gemini", "antigravity-cli") : undefined
  ].filter((v): v is string => Boolean(v));

  for (const dir of candidates) {
    try {
      const stat = fsSync.statSync(path.join(dir, "antigravity-oauth-token"));
      if (stat.isFile() && stat.size > 0) {
        return true;
      }
    } catch {
      // continue
    }
  }
  return false;
}

async function inspectLegacyPrintModeStatus(
  resolvedCommand: string,
  cwd: string
): Promise<AcpStatusResult> {
  let version = "1.x";
  try {
    const verOut = await runCliSubprocess({
      command: resolvedCommand,
      args: ["--version"],
      cwd,
      timeoutMs: 10_000
    });
    const firstLine = (verOut.stdout.trim() || verOut.stderr.trim()).split("\n")[0]?.trim();
    const semver = /(\d+\.\d+\.\d+)/.exec(firstLine ?? "");
    if (semver) {
      version = semver[1];
    } else if (firstLine) {
      version = firstLine;
    }
  } catch {
    // ignore version failure
  }

  let modelsResult = {
    models: [] as AcpConfigOptionChoice[],
    thoughtLevels: [] as AcpConfigOptionChoice[],
    variantsByBaseModel: new Map<string, Map<string, string>>(),
    allRawModelIds: new Set<string>()
  };
  let modelsAuthenticated = hasLocalAntigravityTokenFile();
  let authErrorHint = "";

  try {
    const modOut = await runCliSubprocess({
      command: resolvedCommand,
      args: ["models"],
      cwd,
      timeoutMs: 15_000
    });
    const combined = `${modOut.stdout}\n${modOut.stderr}`;
    if (/not signed in|unauthenticated|please log in|login required|sign in first/i.test(combined)) {
      modelsAuthenticated = false;
      authErrorHint = "检测到 Antigravity CLI 尚未登录 Google 账号。";
    } else if (modOut.code === 0 && modOut.stdout.trim().length > 0) {
      modelsResult = parseLegacyAgyModelsOutput(modOut.stdout);
      if (modelsResult.models.length > 0) {
        modelsAuthenticated = true;
      }
    }
  } catch {
    // ignore models subcommand failure
  }

  // On macOS Keychain / Windows Credential Manager, credentials may live in OS keyring
  // without a token file on disk even if `agy models` returned empty; treat as authenticated unless stderr said unauthenticated.
  if (!authErrorHint && modelsResult.models.length === 0) {
    modelsAuthenticated = true;
  }

  legacyCatalogByBinary.set(resolvedCommand, {
    version,
    ...modelsResult,
    authenticated: modelsAuthenticated
  });

  return {
    installed: true,
    authenticated: modelsAuthenticated,
    runtimeMode: "cli-print",
    supportsUpgrade: true,
    resolvedBinary: resolvedCommand,
    agentName: "Google Antigravity CLI",
    agentVersion: version,
    authMethods: [
      {
        id: "cli-interactive",
        name: "终端 Google OAuth 登录 (agy)"
      }
    ],
    models: modelsResult.models,
    thoughtLevels: modelsResult.thoughtLevels,
    ...(modelsResult.models[0] ? { currentModel: modelsResult.models[0].value } : {}),
    message: modelsAuthenticated
      ? `检测到旧版 Antigravity CLI (v${version}，不含 acp 子命令)，已自动启用无头兼容模式 (agy --print) 直接可用；也可点击「升级 CLI (agy update)」升级至 1.5+ 原生 ACP。`
      : `${authErrorHint} 请在系统终端运行一次 \`agy\` 完成 Google 登录，或点击「升级 CLI (agy update)」升级至 1.5+ 后直接在浏览器登录。`
  };
}

function mapThinkingLevelToLegacyEffort(level: AiThinkingLevel | undefined): string {
  switch (level ?? "medium") {
    case "none":
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "high":
      return "high";
    case "xhigh":
      return "max";
  }
}

function resolveLegacyPrintModelAndEffort(
  resolvedCommand: string,
  requestedModel: string | undefined,
  thinkingLevel: AiThinkingLevel | undefined
): { effectiveModel?: string; effortFlagValue?: string } {
  const catalog = legacyCatalogByBinary.get(resolvedCommand);
  const desiredEffort = mapThinkingLevelToLegacyEffort(thinkingLevel);
  const trimmedModel = requestedModel?.trim() || catalog?.models[0]?.value || "";

  if (!trimmedModel) {
    return { effortFlagValue: desiredEffort };
  }

  // If the user explicitly entered a raw variant ID like `gemini-3.8-flash-low`, honor it unless thinkingLevel differs on its base family!
  const variantsMap = catalog?.variantsByBaseModel.get(trimmedModel);
  if (variantsMap && variantsMap.size > 0) {
    const fallbackChain: Record<string, readonly string[]> = {
      low: ["low", "medium", "high", "xhigh", "max"],
      medium: ["medium", "low", "high", "xhigh", "max"],
      high: ["high", "xhigh", "max", "medium", "low"],
      max: ["max", "xhigh", "high", "medium", "low"]
    };
    for (const candidate of fallbackChain[desiredEffort] ?? [desiredEffort]) {
      const variantId = variantsMap.get(candidate);
      if (variantId) {
        // Effort is already encoded in the model variant ID (e.g. `gemini-3.8-flash-low`), so no `--effort` flag needed!
        return { effectiveModel: variantId };
      }
    }
  }

  return {
    effectiveModel: trimmedModel,
    effortFlagValue: desiredEffort
  };
}

async function runLegacyPrintModePrompt(options: {
  resolvedCommand: string;
  cwd: string;
  prompt: string;
  model?: string;
  thinkingLevel?: AiThinkingLevel;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<string> {
  if (!legacyCatalogByBinary.has(options.resolvedCommand)) {
    await inspectLegacyPrintModeStatus(options.resolvedCommand, options.cwd).catch(() => undefined);
  }

  const { effectiveModel, effortFlagValue } = resolveLegacyPrintModelAndEffort(
    options.resolvedCommand,
    options.model,
    options.thinkingLevel
  );

  let unsupported = unsupportedPrintFlagsByBinary.get(options.resolvedCommand);
  if (!unsupported) {
    unsupported = new Set<string>();
    unsupportedPrintFlagsByBinary.set(options.resolvedCommand, unsupported);
  }

  const buildArgs = (): string[] => {
    const argv: string[] = [];
    if (effectiveModel) {
      argv.push("--model", effectiveModel);
    }
    if (effortFlagValue && !unsupported!.has("--effort")) {
      argv.push("--effort", effortFlagValue);
    }
    if (!unsupported!.has("--disable-slash-commands")) {
      argv.push("--disable-slash-commands");
    }
    // IMPORTANT (`COMPAT.md` C2): `--print` consumes the immediately following token as the prompt!
    argv.push("--print", options.prompt);
    return argv;
  };

  let result = await runCliSubprocess({
    command: options.resolvedCommand,
    args: buildArgs(),
    cwd: options.cwd,
    timeoutMs: options.timeoutMs,
    signal: options.signal
  });

  // Auto-strip optional flags (`--effort`, `--disable-slash-commands`) if rejected by an older 1.3/1.4 CLI parser:
  if (result.code !== 0) {
    const errText = `${result.stderr}\n${result.stdout}`;
    let retried = false;
    if (/--effort\b/i.test(errText) && !unsupported.has("--effort")) {
      unsupported.add("--effort");
      retried = true;
    }
    if (/--disable-slash-commands\b/i.test(errText) && !unsupported.has("--disable-slash-commands")) {
      unsupported.add("--disable-slash-commands");
      retried = true;
    }
    if (
      !retried &&
      result.code === 2 &&
      /unknown flag|unknown option|unrecognized|flag provided but not defined/i.test(errText)
    ) {
      unsupported.add("--effort");
      unsupported.add("--disable-slash-commands");
      retried = true;
    }

    if (retried) {
      result = await runCliSubprocess({
        command: options.resolvedCommand,
        args: buildArgs(),
        cwd: options.cwd,
        timeoutMs: options.timeoutMs,
        signal: options.signal
      });
    }
  }

  if (result.code !== 0) {
    const detail = (result.stderr.trim() || result.stdout.trim()).slice(0, 500);
    if (/not signed in|unauthenticated|please log in|sign in/i.test(detail)) {
      throw new AcpClientError(
        "Antigravity CLI 尚未登录 Google 账号，请在终端运行一次 `agy` 完成登录，或升级至 `agy 1.5+`。"
      );
    }
    throw new AcpClientError(
      `Antigravity CLI (--print) 执行失败 (code=${String(result.code)})${detail ? `: ${detail}` : ""}`
    );
  }

  return result.stdout;
}

// --- Native ACP v1 JSON-RPC Connection (`agy >= 1.5.0` & `agy_acp_server`) ---

class ManagedAcpConnection {
  private readonly pending = new Map<number | string, PendingRpc>();
  private readonly sessionUpdateListeners = new Map<
    string,
    (update: Record<string, unknown>) => void
  >();
  private nextId = 1;
  private stdoutBuffer = "";
  private stderrTail = "";
  private closed = false;
  private initPromise: Promise<AcpInitializeMetadata> | null = null;
  private lastDiscoveredUrl: string | undefined;

  constructor(
    private readonly proc: AcpProcessLike,
    readonly signature: string,
    readonly resolvedBinary: string
  ) {
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");

    proc.stdout.on("data", (chunk: string | Buffer) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const maybeUrl = extractFirstHttpUrl(text);
      if (maybeUrl) {
        this.lastDiscoveredUrl = maybeUrl;
      }
      this.stdoutBuffer += text;
      this.drainLines();
    });

    proc.stderr.on("data", (chunk: string | Buffer) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const maybeUrl = extractFirstHttpUrl(text);
      if (maybeUrl) {
        this.lastDiscoveredUrl = maybeUrl;
      }
      this.stderrTail = (this.stderrTail + text).slice(-2400);
    });

    const handleClose = (reason: string) => {
      if (this.closed) {
        return;
      }
      this.closed = true;
      const cleanTail = redactAgyStderr(stripAnsi(this.stderrTail)).trim();
      const suffix = cleanTail ? `: ${cleanTail}` : "";
      const error = new AcpClientError(`Antigravity ACP process exited (${reason})${suffix}`);
      for (const [, waiter] of this.pending) {
        waiter.reject(error);
      }
      this.pending.clear();
      this.sessionUpdateListeners.clear();
    };

    proc.on("error", (error) => {
      const errno = (error as NodeJS.ErrnoException).code;
      if (errno === "ENOENT") {
        handleClose(`ENOENT: command not found (${getErrorMessage(error)})`);
        return;
      }
      handleClose(getErrorMessage(error));
    });
    proc.on("close", (code, signal) => {
      handleClose(`code=${String(code)}, signal=${String(signal)}`);
    });
    proc.on("exit", (code, signal) => {
      handleClose(`code=${String(code)}, signal=${String(signal)}`);
    });
  }

  get isAlive(): boolean {
    return !this.closed && !this.proc.killed;
  }

  get discoveredAuthUrl(): string | undefined {
    return this.lastDiscoveredUrl;
  }

  ensureInitialized(): Promise<AcpInitializeMetadata> {
    if (!this.initPromise) {
      this.initPromise = this.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          auth: {
            terminal: true
          },
          fs: {
            readTextFile: false,
            writeTextFile: false
          },
          terminal: false
        },
        clientInfo: {
          name: "blog-system-workbench",
          version: "0.1.0"
        }
      }).then((result) => {
        const record = isObject(result) ? result : {};
        const agentInfo = isObject(record.agentInfo) ? record.agentInfo : undefined;
        return {
          ...(typeof agentInfo?.title === "string"
            ? { agentName: agentInfo.title }
            : typeof agentInfo?.name === "string"
              ? { agentName: agentInfo.name }
              : {}),
          ...(typeof agentInfo?.version === "string" ? { agentVersion: agentInfo.version } : {}),
          authMethods: parseAuthMethods(record.authMethods)
        };
      });
    }
    return this.initPromise;
  }

  async inspectStatus(cwd: string): Promise<AcpStatusResult> {
    const meta = await this.ensureInitialized();
    try {
      const sessionPayload = await this.request("session/new", {
        cwd,
        mcpServers: []
      });
      const sessionId =
        isObject(sessionPayload) && typeof sessionPayload.sessionId === "string"
          ? sessionPayload.sessionId
          : "";
      const { configOptions, legacyModels, legacyCurrentModel } =
        parseSessionConfigOptions(sessionPayload);

      if (sessionId) {
        this.notify("session/close", { sessionId });
      }

      const modelOption = findModelConfigOption(configOptions);
      const thoughtOption = findThoughtLevelConfigOption(configOptions);
      const models =
        modelOption && modelOption.options.length > 0 ? modelOption.options : legacyModels;
      const thoughtLevels = thoughtOption ? thoughtOption.options : [];

      return {
        installed: true,
        authenticated: true,
        runtimeMode: "acp-stdio",
        resolvedBinary: this.resolvedBinary,
        ...(meta.agentName ? { agentName: meta.agentName } : {}),
        ...(meta.agentVersion ? { agentVersion: meta.agentVersion } : {}),
        authMethods: meta.authMethods,
        models,
        thoughtLevels,
        ...(modelOption?.currentValue
          ? { currentModel: modelOption.currentValue }
          : legacyCurrentModel
            ? { currentModel: legacyCurrentModel }
            : {}),
        ...(thoughtOption?.currentValue ? { currentThoughtLevel: thoughtOption.currentValue } : {}),
        message: "已连接本地 Antigravity 原生 ACP 会话。"
      };
    } catch (error) {
      if (error instanceof AcpClientError && error.code === -32000) {
        return {
          installed: true,
          authenticated: false,
          runtimeMode: "acp-stdio",
          resolvedBinary: this.resolvedBinary,
          ...(meta.agentName ? { agentName: meta.agentName } : {}),
          ...(meta.agentVersion ? { agentVersion: meta.agentVersion } : {}),
          authMethods: meta.authMethods,
          models: [],
          thoughtLevels: [],
          message:
            "Antigravity CLI 尚未登录 Google 账号，请点击「在浏览器中登录 Antigravity」完成授权。"
        };
      }
      throw error;
    }
  }

  async authenticateInBrowser(methodId: string, timeoutMs: number): Promise<void> {
    this.lastDiscoveredUrl = undefined;
    const authPromise = this.request("authenticate", { methodId });
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new AcpClientError(`等待浏览器完成 Antigravity OAuth 登录超时 (${timeoutMs}ms)。`)
        );
      }, timeoutMs);
    });
    try {
      await Promise.race([authPromise, timeoutPromise]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  async runPrompt(options: {
    cwd: string;
    prompt: string;
    model?: string;
    thinkingLevel?: AiThinkingLevel;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<string> {
    await this.ensureInitialized();

    const sessionPayload = await this.request("session/new", {
      cwd: options.cwd,
      mcpServers: []
    });
    const sessionId =
      isObject(sessionPayload) && typeof sessionPayload.sessionId === "string"
        ? sessionPayload.sessionId
        : "";

    if (!sessionId) {
      throw new AcpClientError("Antigravity ACP session/new did not return a valid sessionId.");
    }

    const { configOptions } = parseSessionConfigOptions(sessionPayload);
    const modelOption = findModelConfigOption(configOptions);
    const thoughtOption = findThoughtLevelConfigOption(configOptions);

    const trimmedModel = options.model?.trim();
    if (trimmedModel) {
      if (modelOption) {
        const resolvedModel = resolveModelChoiceValue(trimmedModel, modelOption.options);
        if (!modelOption.currentValue || modelOption.currentValue !== resolvedModel) {
          await this.request("session/set_config_option", {
            sessionId,
            configId: modelOption.id,
            value: resolvedModel
          }).catch(() => undefined);
        }
      } else {
        await this.request("session/set_model", {
          sessionId,
          modelId: trimmedModel
        }).catch(() => undefined);
      }
    }

    if (options.thinkingLevel && thoughtOption) {
      const resolvedThought = resolveAcpThoughtLevelValue(
        options.thinkingLevel,
        thoughtOption.options
      );
      if (!thoughtOption.currentValue || thoughtOption.currentValue !== resolvedThought) {
        await this.request("session/set_config_option", {
          sessionId,
          configId: thoughtOption.id,
          value: resolvedThought
        }).catch(() => undefined);
      }
    }

    let streamedText = "";
    this.sessionUpdateListeners.set(sessionId, (update) => {
      const kind = update.sessionUpdate;
      if (kind === "agent_message_chunk") {
        streamedText += extractChunkText(update.content ?? update);
      }
    });

    let timer: ReturnType<typeof setTimeout> | null = null;
    const onAbort = () => {
      this.notify("session/cancel", { sessionId });
    };

    if (options.signal) {
      if (options.signal.aborted) {
        this.sessionUpdateListeners.delete(sessionId);
        throw new AcpClientError("ACP request aborted.");
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const promptPromise = this.request("session/prompt", {
        sessionId,
        prompt: [
          {
            type: "text",
            text: options.prompt
          }
        ]
      });

      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          this.notify("session/cancel", { sessionId });
          reject(new AcpClientError(`Antigravity ACP timed out after ${options.timeoutMs}ms.`));
        }, options.timeoutMs);
      });

      const finalResult = await Promise.race([promptPromise, timeoutPromise]);

      if (!streamedText && isObject(finalResult)) {
        if (typeof finalResult.text === "string") {
          streamedText = finalResult.text;
        } else if (Array.isArray(finalResult.content)) {
          streamedText = extractChunkText(finalResult.content);
        }
      }

      this.notify("session/close", { sessionId });

      return streamedText;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
      options.signal?.removeEventListener("abort", onAbort);
      this.sessionUpdateListeners.delete(sessionId);
    }
  }

  dispose(): void {
    this.closed = true;
    try {
      this.proc.kill();
    } catch {
      // Ignore kill errors on already-terminated child processes.
    }
  }

  private request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (!this.isAlive) {
      return Promise.reject(new AcpClientError("Antigravity ACP connection is closed."));
    }
    const id = this.nextId++;
    const message: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params ? { params } : {})
    };
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.sendRaw(message, (error) => {
        if (error) {
          this.pending.delete(id);
          reject(new AcpClientError(`Failed to write to ACP stdin: ${getErrorMessage(error)}`));
        }
      });
    });
  }

  private notify(method: string, params?: Record<string, unknown>): void {
    if (!this.isAlive) {
      return;
    }
    const message: JsonRpcNotification = {
      jsonrpc: "2.0",
      method,
      ...(params ? { params } : {})
    };
    this.sendRaw(message);
  }

  private sendRaw(payload: unknown, callback?: (error?: Error | null) => void): void {
    try {
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`, callback);
    } catch (error) {
      callback?.(error instanceof Error ? error : new Error(getErrorMessage(error)));
    }
  }

  private drainLines(): void {
    let newlineIndex = this.stdoutBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const rawLine = this.stdoutBuffer.slice(0, newlineIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (rawLine.length > 0) {
        this.handleLine(rawLine);
      }
      newlineIndex = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleLine(rawLine: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      return;
    }

    if (!isObject(parsed)) {
      return;
    }

    if (typeof parsed.method === "string" && "id" in parsed && parsed.id !== undefined) {
      this.handleAgentRequest(parsed.id as number | string, parsed.method);
      return;
    }

    if (typeof parsed.method === "string") {
      if (parsed.method === "session/update" && isObject(parsed.params)) {
        const sessionId =
          typeof parsed.params.sessionId === "string" ? parsed.params.sessionId : "";
        const update = isObject(parsed.params.update) ? parsed.params.update : parsed.params;
        if (sessionId) {
          this.sessionUpdateListeners.get(sessionId)?.(update);
        }
      }
      return;
    }

    if ("id" in parsed && (typeof parsed.id === "number" || typeof parsed.id === "string")) {
      const response = parsed as unknown as JsonRpcResponse;
      const waiter = this.pending.get(response.id as number | string);
      if (!waiter) {
        return;
      }
      this.pending.delete(response.id as number | string);
      if (response.error) {
        const authHint =
          response.error.code === -32000
            ? " (Antigravity 尚未完成浏览器 OAuth 授权，请在 AI 设置中点击「在浏览器中登录 Antigravity」)"
            : "";
        waiter.reject(new AcpClientError(`${response.error.message}${authHint}`, response.error.code));
      } else {
        waiter.resolve(response.result);
      }
    }
  }

  private handleAgentRequest(id: number | string, method: string): void {
    if (method === "session/request_permission") {
      const reply: JsonRpcResponse = {
        jsonrpc: "2.0",
        id,
        result: {
          outcome: {
            outcome: "cancelled"
          }
        }
      };
      this.sendRaw(reply);
      return;
    }

    const notSupported: JsonRpcResponse = {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32601,
        message: `Client capability not enabled for ${method}`
      }
    };
    this.sendRaw(notSupported);
  }
}

let sharedConnection: ManagedAcpConnection | null = null;

export function resetManagedAcpConnection(): void {
  if (sharedConnection) {
    sharedConnection.dispose();
    sharedConnection = null;
  }
}

function getOrCreateConnection(options: {
  resolvedCommand: string;
  normalizedArgs: string[];
  cwd: string;
}): ManagedAcpConnection {
  const signature = JSON.stringify({
    command: options.resolvedCommand,
    args: options.normalizedArgs,
    cwd: options.cwd
  });

  if (sharedConnection && sharedConnection.isAlive && sharedConnection.signature === signature) {
    return sharedConnection;
  }

  if (sharedConnection) {
    sharedConnection.dispose();
    sharedConnection = null;
  }

  const proc = activeSpawnFactory(options.resolvedCommand, options.normalizedArgs, {
    cwd: options.cwd,
    env: buildAgyEnv(process.env)
  });
  sharedConnection = new ManagedAcpConnection(proc, signature, options.resolvedCommand);
  return sharedConnection;
}

async function runCliBrowserLoginCommand(options: {
  command: string;
  loginArgs: string[];
  cwd: string;
  timeoutMs: number;
}): Promise<{ authUrl?: string }> {
  const proc = activeSpawnFactory(options.command, options.loginArgs, {
    cwd: options.cwd,
    env: buildAgyEnv(process.env)
  });

  let combinedOutput = "";
  proc.stdout.setEncoding("utf8");
  proc.stderr.setEncoding("utf8");
  proc.stdout.on("data", (chunk: string | Buffer) => {
    combinedOutput = (combinedOutput + String(chunk)).slice(-2400);
  });
  proc.stderr.on("data", (chunk: string | Buffer) => {
    combinedOutput = (combinedOutput + String(chunk)).slice(-2400);
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // ignore
      }
      reject(new AcpClientError(`Antigravity CLI 浏览器登录超时 (${options.timeoutMs}ms)。`));
    }, options.timeoutMs);

    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(new AcpClientError(`无法启动 Antigravity 登录命令: ${getErrorMessage(err)}`));
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 || code === null) {
        resolve();
      } else {
        const redacted = redactAgyStderr(stripAnsi(combinedOutput)).trim();
        reject(
          new AcpClientError(
            `Antigravity 登录命令退出异常 (code=${String(code)})${redacted ? `: ${redacted}` : ""}`
          )
        );
      }
    });
  });

  return {
    ...(extractFirstHttpUrl(combinedOutput)
      ? { authUrl: extractFirstHttpUrl(combinedOutput) }
      : {})
  };
}

export async function getAntigravityAcpStatus(options: {
  command: string;
  args: string[];
  cwd: string;
}): Promise<AcpStatusResult> {
  const resolvedCommand = resolveAntigravityExecutable(options.command);
  const normalizedArgs = normalizeAcpLaunchArgs(resolvedCommand, options.args);

  if (legacyPrintModeBinaries.has(resolvedCommand)) {
    return inspectLegacyPrintModeStatus(resolvedCommand, options.cwd);
  }

  try {
    const connection = getOrCreateConnection({
      resolvedCommand,
      normalizedArgs,
      cwd: options.cwd
    });
    return await connection.inspectStatus(options.cwd);
  } catch (error) {
    resetManagedAcpConnection();
    const message = getErrorMessage(error);

    if (isLegacyAgyNoAcpSubcommandError(message)) {
      legacyPrintModeBinaries.add(resolvedCommand);
      return inspectLegacyPrintModeStatus(resolvedCommand, options.cwd);
    }

    if (/ENOENT|not found|cannot find/i.test(message)) {
      return {
        installed: false,
        authenticated: false,
        authMethods: [],
        models: [],
        thoughtLevels: [],
        message: `未检测到本地可执行命令 "${options.command}"，请安装 Google Antigravity CLI（https://antigravity.google/docs/install?tab=cli）并确保 agy 在 PATH 或默认目录中。`
      };
    }

    return {
      installed: false,
      authenticated: false,
      authMethods: [],
      models: [],
      thoughtLevels: [],
      message
    };
  }
}

export async function loginAntigravityAcp(options: {
  command: string;
  args: string[];
  cwd: string;
  methodId?: string;
  timeoutMs?: number;
}): Promise<AcpLoginResult> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const resolvedCommand = resolveAntigravityExecutable(options.command);
  const normalizedArgs = normalizeAcpLaunchArgs(resolvedCommand, options.args);

  if (legacyPrintModeBinaries.has(resolvedCommand)) {
    const status = await inspectLegacyPrintModeStatus(resolvedCommand, options.cwd);
    return {
      ok: status.authenticated,
      authenticated: status.authenticated,
      methodId: "cli-interactive",
      status,
      message: status.authenticated
        ? `当前旧版 Antigravity CLI (v${status.agentVersion ?? "1.x"}) 已复用本机 Google 登录态并启用无头兼容模式 (agy --print)，可直接测试或使用；如需网页一键登录与原生 ACP，请点击「升级 CLI (agy update)」。`
        : "当前旧版 Antigravity CLI (1.4.x) 不支持 `agy acp --login`，请先点击「升级 CLI (agy update)」升级至 1.5+，或在系统终端运行一次 `agy` 完成登录。"
    };
  }

  let connection: ManagedAcpConnection;
  let meta: AcpInitializeMetadata;
  try {
    connection = getOrCreateConnection({
      resolvedCommand,
      normalizedArgs,
      cwd: options.cwd
    });
    meta = await connection.ensureInitialized();
  } catch (error) {
    resetManagedAcpConnection();
    const message = getErrorMessage(error);
    if (isLegacyAgyNoAcpSubcommandError(message)) {
      legacyPrintModeBinaries.add(resolvedCommand);
      const status = await inspectLegacyPrintModeStatus(resolvedCommand, options.cwd);
      return {
        ok: status.authenticated,
        authenticated: status.authenticated,
        methodId: "cli-interactive",
        status,
        message: status.authenticated
          ? `检测到旧版 Antigravity CLI (v${status.agentVersion ?? "1.x"})，已自动切换为无头兼容模式 (agy --print) 并复用本机 Google 登录态。`
          : "检测到旧版 Antigravity CLI (1.4.x) 不含 acp 子命令，请点击「升级 CLI (agy update)」升级至 1.5+，或在系统终端运行一次 `agy` 完成 Google 登录。"
      };
    }
    throw error;
  }

  const preferredMethod =
    (options.methodId ? meta.authMethods.find((m) => m.id === options.methodId) : undefined) ??
    meta.authMethods.find((m) => m.id === "oauth-personal") ??
    meta.authMethods[0];

  const chosenMethodId = options.methodId ?? preferredMethod?.id ?? "oauth-personal";
  let authUrl: string | undefined;

  if (preferredMethod?.type === "terminal" && preferredMethod.args) {
    resetManagedAcpConnection();
    const cliResult = await runCliBrowserLoginCommand({
      command: resolvedCommand,
      loginArgs: preferredMethod.args,
      cwd: options.cwd,
      timeoutMs
    });
    authUrl = cliResult.authUrl;
  } else {
    try {
      await connection.authenticateInBrowser(chosenMethodId, timeoutMs);
      authUrl = connection.discoveredAuthUrl;
    } catch (error) {
      if (error instanceof AcpClientError && error.code === -32601) {
        resetManagedAcpConnection();
        const fallbackArgs = [...(normalizedArgs.length > 0 ? normalizedArgs : ["acp"]), "--login"];
        const cliResult = await runCliBrowserLoginCommand({
          command: resolvedCommand,
          loginArgs: fallbackArgs,
          cwd: options.cwd,
          timeoutMs
        });
        authUrl = cliResult.authUrl;
      } else {
        throw error;
      }
    }
  }

  const status = await getAntigravityAcpStatus({
    command: options.command,
    args: options.args,
    cwd: options.cwd
  });

  return {
    ok: status.authenticated,
    authenticated: status.authenticated,
    methodId: chosenMethodId,
    ...(authUrl ? { authUrl } : {}),
    status,
    message: status.authenticated
      ? "Antigravity 浏览器授权成功，已同步账号可用模型与思考等级。"
      : status.message ?? "浏览器登录流程已结束，但尚未检测到有效会话。"
  };
}

/**
 * Runs `agy update` to upgrade an older pre-1.5 Antigravity CLI to the latest version
 * with native `agy acp` support, then clears cached legacy flags and re-probes ACP status.
 */
export async function upgradeAntigravityCli(options: {
  command: string;
  args: string[];
  cwd: string;
  timeoutMs?: number;
}): Promise<AcpUpgradeResult> {
  const resolvedCommand = resolveAntigravityExecutable(options.command);
  resetManagedAcpConnection();

  const updateRes = await runCliSubprocess({
    command: resolvedCommand,
    args: ["update"],
    cwd: options.cwd,
    timeoutMs: options.timeoutMs ?? 120_000
  });

  // Clear cached legacy mode so we re-probe the newly updated binary!
  legacyPrintModeBinaries.delete(resolvedCommand);
  legacyCatalogByBinary.delete(resolvedCommand);
  unsupportedPrintFlagsByBinary.delete(resolvedCommand);

  const output = `${updateRes.stdout}\n${updateRes.stderr}`.trim().slice(-1200);
  const status = await getAntigravityAcpStatus({
    command: options.command,
    args: options.args,
    cwd: options.cwd
  });

  const ok = updateRes.code === 0 || status.runtimeMode === "acp-stdio";
  return {
    ok,
    output,
    status,
    message:
      status.runtimeMode === "acp-stdio"
        ? `升级成功！已启用原生 Antigravity ACP (${status.agentVersion ? `v${status.agentVersion}` : "1.5+"})。`
        : ok
          ? `agy update 执行完成${output ? `：${output}` : ""}`
          : `agy update 返回退出码 ${String(updateRes.code)}${output ? `：${output}` : ""}；仍可继续使用无头兼容模式 (agy --print)。`
  };
}

export async function runAntigravityAcpPrompt(options: AcpPromptOptions): Promise<string> {
  const resolvedCommand = resolveAntigravityExecutable(options.command);
  const normalizedArgs = normalizeAcpLaunchArgs(resolvedCommand, options.args);
  const timeoutMs = options.timeoutMs ?? 45_000;

  if (legacyPrintModeBinaries.has(resolvedCommand)) {
    return runLegacyPrintModePrompt({
      resolvedCommand,
      cwd: options.cwd,
      prompt: options.prompt,
      model: options.model,
      thinkingLevel: options.thinkingLevel,
      timeoutMs,
      signal: options.signal
    });
  }

  try {
    const connection = getOrCreateConnection({
      resolvedCommand,
      normalizedArgs,
      cwd: options.cwd
    });

    return await connection.runPrompt({
      cwd: options.cwd,
      prompt: options.prompt,
      model: options.model,
      thinkingLevel: options.thinkingLevel,
      timeoutMs,
      signal: options.signal
    });
  } catch (error) {
    const message = getErrorMessage(error);
    if (isLegacyAgyNoAcpSubcommandError(message)) {
      resetManagedAcpConnection();
      legacyPrintModeBinaries.add(resolvedCommand);
      return runLegacyPrintModePrompt({
        resolvedCommand,
        cwd: options.cwd,
        prompt: options.prompt,
        model: options.model,
        thinkingLevel: options.thinkingLevel,
        timeoutMs,
        signal: options.signal
      });
    }
    throw error;
  }
}
