import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Readable, Writable } from "node:stream";

import { getErrorMessage } from "@blog-system/content-core";

/**
 * Agent Client Protocol (ACP v1) JSON-RPC 2.0 client over stdio.
 *
 * Connects to Google Antigravity CLI (`agy acp` or `$AGY_BIN acp`) and drives
 * stateless/short-lived editor completions & paragraph reviews via:
 *   1. `initialize` (protocolVersion: 1)
 *   2. `session/new` (workspace cwd, mcpServers: [])
 *   3. `session/prompt` + streamed `session/update` (`agent_message_chunk`)
 *   4. `session/cancel` on abort/timeout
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

export interface AcpPromptOptions {
  command: string;
  args: string[];
  cwd: string;
  prompt: string;
  model?: string;
  apiKey?: string;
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

class ManagedAcpConnection {
  private readonly pending = new Map<number | string, PendingRpc>();
  private readonly sessionUpdateListeners = new Map<string, (update: Record<string, unknown>) => void>();
  private nextId = 1;
  private stdoutBuffer = "";
  private stderrTail = "";
  private closed = false;
  private initPromise: Promise<void> | null = null;

  constructor(
    private readonly proc: AcpProcessLike,
    readonly signature: string
  ) {
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");

    proc.stdout.on("data", (chunk: string | Buffer) => {
      this.stdoutBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.drainLines();
    });

    proc.stderr.on("data", (chunk: string | Buffer) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.stderrTail = (this.stderrTail + text).slice(-1200);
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

  ensureInitialized(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: {
          name: "blog-system-workbench",
          version: "0.1.0"
        }
      }).then(() => undefined);
    }
    return this.initPromise;
  }

  async runPrompt(options: {
    cwd: string;
    prompt: string;
    model?: string;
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

    const trimmedModel = options.model?.trim();
    if (trimmedModel) {
      // Optional best-effort model selection if advertised/supported by the ACP server.
      await this.request("session/set_model", {
        sessionId,
        modelId: trimmedModel
      }).catch(() => undefined);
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

      // Close ephemeral session cleanly if supported; ignore when unsupported.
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
      // Non-JSON diagnostic banner lines on stdout are ignored safely.
      return;
    }

    if (!isObject(parsed)) {
      return;
    }

    // 1. Agent -> Client Request (has both method and id): respond immediately so
    //    pure-text editor completions/proofreading never block on permission prompts.
    if (typeof parsed.method === "string" && "id" in parsed && parsed.id !== undefined) {
      this.handleAgentRequest(parsed.id as number | string, parsed.method, parsed.params);
      return;
    }

    // 2. Agent -> Client Notification (has method, no id).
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

    // 3. Response to a Client -> Agent Request.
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
            ? " (Run `agy acp --login` or provide GEMINI_API_KEY in AI settings)"
            : "";
        waiter.reject(new AcpClientError(`${response.error.message}${authHint}`, response.error.code));
      } else {
        waiter.resolve(response.result);
      }
    }
  }

  private handleAgentRequest(id: number | string, method: string, _params: unknown): void {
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
  apiKey?: string;
}): ManagedAcpConnection {
  const signature = JSON.stringify({
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    apiKey: options.apiKey ?? ""
  });

  if (sharedConnection && sharedConnection.isAlive && sharedConnection.signature === signature) {
    return sharedConnection;
  }

  if (sharedConnection) {
    sharedConnection.dispose();
    sharedConnection = null;
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(options.apiKey
      ? {
          GEMINI_API_KEY: options.apiKey,
          GOOGLE_API_KEY: options.apiKey
        }
      : {})
  };

  const proc = activeSpawnFactory(options.command, options.args, {
    cwd: options.cwd,
    env
  });
  sharedConnection = new ManagedAcpConnection(proc, signature);
  return sharedConnection;
}

export async function runAntigravityAcpPrompt(options: AcpPromptOptions): Promise<string> {
  const connection = getOrCreateConnection({
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    apiKey: options.apiKey
  });

  return connection.runPrompt({
    cwd: options.cwd,
    prompt: options.prompt,
    model: options.model,
    timeoutMs: options.timeoutMs ?? 30_000,
    signal: options.signal
  });
}
