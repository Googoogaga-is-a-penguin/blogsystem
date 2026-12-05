import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Readable, Writable } from "node:stream";

import { getErrorMessage, type AiThinkingLevel } from "@blog-system/content-core";

/**
 * Agent Client Protocol (ACP v1) JSON-RPC 2.0 client over stdio.
 *
 * Connects to Google Antigravity CLI (`agy acp` or `$AGY_BIN acp`) with ZERO API keys:
 *   1. `initialize` (protocolVersion: 1, discovers `agentInfo` and `authMethods` such as `oauth-personal`)
 *   2. Browser Google OAuth login via ACP `authenticate({ methodId: "oauth-personal" })` or `agy acp --login`
 *   3. `session/new` (workspace cwd, mcpServers: [], reads `configOptions` for `Model` and `Thinking level`)
 *   4. `session/set_config_option` (`model` + `thought_level`: Low / Medium / High / Extra / Max)
 *   5. `session/prompt` + streamed `session/update` (`agent_message_chunk`)
 *   6. `session/cancel` on abort/timeout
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

export interface AcpStatusResult {
  installed: boolean;
  authenticated: boolean;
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

export class AcpClientError extends Error {
  constructor(
    message: string,
    readonly code?: number
  ) {
    super(message);
    this.name = "AcpClientError";
  }
}

let activeSpawnFactory: AcpSpawnFactory = (command, args, options) => {
  return spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  }) as ChildProcessWithoutNullStreams;
};

/** Test hook to inject a fake in-memory stdio ACP agent without spawning an external binary. */
export function setAcpSpawnFactoryForTests(factory: AcpSpawnFactory | null): void {
  if (factory) {
    activeSpawnFactory = factory;
    return;
  }
  activeSpawnFactory = (command, args, options) =>
    spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    }) as ChildProcessWithoutNullStreams;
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
    // Grouped option list: `{ group: string, options: [...] }`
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
      return lowered === "thought_level" || lowered === "thinking_level" || lowered === "reasoning_effort";
    }) ??
    options.find((opt) => opt.name.toLowerCase().includes("thinking"))
  );
}

/**
 * Resolves our normalized `AiThinkingLevel` (`none | low | medium | high | xhigh`)
 * onto the exact option value advertised by an ACP agent's `thought_level` config
 * option (e.g. Antigravity ACP advertises `Low`, `Medium`, `High`, `Extra`, `Max`).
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
    xhigh: ["xhigh", "max", "extra", "high"]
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

  // Default Antigravity ACP option labels when choices list is omitted.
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
    (c) => c.value.toLowerCase() === trimmed.toLowerCase() || c.name.toLowerCase() === trimmed.toLowerCase()
  );
  return caseInsensitive ? caseInsensitive.value : trimmed;
}

function extractFirstHttpUrl(text: string): string | undefined {
  const match = /https?:\/\/[^\s"'<>]+/.exec(text);
  return match?.[0];
}

class ManagedAcpConnection {
  private readonly pending = new Map<number | string, PendingRpc>();
  private readonly sessionUpdateListeners = new Map<string, (update: Record<string, unknown>) => void>();
  private nextId = 1;
  private stdoutBuffer = "";
  private stderrTail = "";
  private closed = false;
  private initPromise: Promise<AcpInitializeMetadata> | null = null;
  private lastDiscoveredUrl: string | undefined;

  constructor(
    private readonly proc: AcpProcessLike,
    readonly signature: string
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
      this.stderrTail = (this.stderrTail + text).slice(-1600);
    });

    const handleClose = (reason: string) => {
      if (this.closed) {
        return;
      }
      this.closed = true;
      const suffix = this.stderrTail.trim() ? `: ${this.stderrTail.trim()}` : "";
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
        message: "已连接本地 Antigravity ACP 会话。"
      };
    } catch (error) {
      if (error instanceof AcpClientError && error.code === -32000) {
        return {
          installed: true,
          authenticated: false,
          ...(meta.agentName ? { agentName: meta.agentName } : {}),
          ...(meta.agentVersion ? { agentVersion: meta.agentVersion } : {}),
          authMethods: meta.authMethods,
          models: [],
          thoughtLevels: [],
          message: "Antigravity CLI 尚未登录 Google 账号，请点击「在浏览器中登录 Antigravity」完成授权。"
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
        reject(new AcpClientError(`等待浏览器完成 Antigravity OAuth 登录超时 (${timeoutMs}ms)。`));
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
        // Legacy fallback only when `configOptions` is not advertised by the ACP server.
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
        const sessionId = typeof parsed.params.sessionId === "string" ? parsed.params.sessionId : "";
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
  command: string;
  args: string[];
  cwd: string;
}): ManagedAcpConnection {
  const signature = JSON.stringify({
    command: options.command,
    args: options.args,
    cwd: options.cwd
  });

  if (sharedConnection && sharedConnection.isAlive && sharedConnection.signature === signature) {
    return sharedConnection;
  }

  if (sharedConnection) {
    sharedConnection.dispose();
    sharedConnection = null;
  }

  const proc = activeSpawnFactory(options.command, options.args, {
    cwd: options.cwd,
    env: { ...process.env }
  });
  sharedConnection = new ManagedAcpConnection(proc, signature);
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
    env: { ...process.env }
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
        reject(
          new AcpClientError(
            `Antigravity 登录命令退出异常 (code=${String(code)})${combinedOutput.trim() ? `: ${combinedOutput.trim()}` : ""}`
          )
        );
      }
    });
  });

  return {
    ...(extractFirstHttpUrl(combinedOutput) ? { authUrl: extractFirstHttpUrl(combinedOutput) } : {})
  };
}

export async function getAntigravityAcpStatus(options: {
  command: string;
  args: string[];
  cwd: string;
}): Promise<AcpStatusResult> {
  try {
    const connection = getOrCreateConnection(options);
    return await connection.inspectStatus(options.cwd);
  } catch (error) {
    resetManagedAcpConnection();
    const message = getErrorMessage(error);
    if (/ENOENT|not found|cannot find/i.test(message)) {
      return {
        installed: false,
        authenticated: false,
        authMethods: [],
        models: [],
        thoughtLevels: [],
        message: `未检测到本地可执行命令 "${options.command}"，请先安装 Google Antigravity CLI 并确保其在 PATH 中。`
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
  const connection = getOrCreateConnection({
    command: options.command,
    args: options.args,
    cwd: options.cwd
  });

  const meta = await connection.ensureInitialized();
  const preferredMethod =
    (options.methodId
      ? meta.authMethods.find((m) => m.id === options.methodId)
      : undefined) ??
    meta.authMethods.find((m) => m.id === "oauth-personal") ??
    meta.authMethods[0];

  const chosenMethodId = options.methodId ?? preferredMethod?.id ?? "oauth-personal";
  let authUrl: string | undefined;

  if (preferredMethod?.type === "terminal" && preferredMethod.args) {
    resetManagedAcpConnection();
    const cliResult = await runCliBrowserLoginCommand({
      command: options.command,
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
      // Fallback to `agy acp --login` when an older ACP binary does not expose JSON-RPC `authenticate`.
      if (error instanceof AcpClientError && error.code === -32601) {
        resetManagedAcpConnection();
        const fallbackArgs = [...(options.args.length > 0 ? options.args : ["acp"]), "--login"];
        const cliResult = await runCliBrowserLoginCommand({
          command: options.command,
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

  // Re-inspect status so newly unlocked models & thought_level options are returned immediately.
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

export async function runAntigravityAcpPrompt(options: AcpPromptOptions): Promise<string> {
  const connection = getOrCreateConnection({
    command: options.command,
    args: options.args,
    cwd: options.cwd
  });

  return connection.runPrompt({
    cwd: options.cwd,
    prompt: options.prompt,
    model: options.model,
    thinkingLevel: options.thinkingLevel,
    timeoutMs: options.timeoutMs ?? 30_000,
    signal: options.signal
  });
}
