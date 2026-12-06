import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { getErrorMessage, type AiThinkingLevel } from "@blog-system/content-core";

import { ApiError } from "./errors.js";

/**
 * OpenCode Go Subscription OAuth 2.0 Device Authorization (RFC 8628),
 * Workspace Entitlement Verification (Go Subscription vs. OpenCode Personal),
 * and Live Per-Model Protocol/Effort Routing.
 *
 * Key architectural invariants verified against OpenCode Console & OpenClaw:
 * 1. OpenCode Personal (`opencode`, pay-as-you-go / free models at `/inference/v1`)
 *    and OpenCode Go Subscription (`opencode-go`, monthly subscription at `/inference/go/...`)
 *    are two distinct provider entitlements on OpenCode Console (`GET /console/api/v1/models`).
 * 2. Local CLI `auth.json["opencode"]` belongs to OpenCode Personal and uses single-use
 *    rotating refresh tokens — NEVER hijack or refresh `opencode` / `opencode-console` entries.
 * 3. Workbench signs in with its own `client_id` (`blog-system-workbench`) and sends a
 *    dedicated coding-agent `User-Agent` (`blog-system-workbench/0.1.0`) + `x-opencode-session`.
 */

export const OPENCODE_ORIGIN = "https://opencode.ai";
export const DEFAULT_OPENCODE_CONSOLE_SERVER = `${OPENCODE_ORIGIN}/console`;
export const CONSOLE_ALIAS_HOST = "console.opencode.ai";
export const OPENCODE_CLIENT_ID = "blog-system-workbench";
export const LEGACY_OPENCODE_CLIENT_ID = "opencode-cli";
export const OPENCODE_CLIENT_HEADER = "blog-system-workbench";
export const OPENCODE_USER_AGENT = "blog-system-workbench/0.1.0";
export const OPENCODE_INFERENCE_BASE = `${OPENCODE_ORIGIN}/inference`;
export const OPENCODE_GO_CATALOG_BASE = `${OPENCODE_INFERENCE_BASE}/go/v1`;
export const OPENCODE_GO_USAGE_URL = `${OPENCODE_GO_CATALOG_BASE}/usage`;
export const DEFAULT_OPENCODE_GO_BASE_URL = `${OPENCODE_INFERENCE_BASE}/go/openai/v1`;

const OPENCODE_OAUTH_FILE = "opencode-go-oauth.local.json";
const TOKEN_REFRESH_SKEW_MS = 5 * 60_000;
const ENTITLEMENT_PROBE_TIMEOUT_MS = 8_000;

export type OpenCodeSubscriptionStatus = "go-active" | "personal-only" | "unknown";

export interface OpenCodeGoUsageWindow {
  status: string;
  percent: number;
  resetsAt?: string;
}

export interface OpenCodeGoUsageSummary {
  rolling?: OpenCodeGoUsageWindow;
  weekly?: OpenCodeGoUsageWindow;
  monthly?: OpenCodeGoUsageWindow;
}

export interface OpenCodeGoOrg {
  id: string;
  name: string;
  hasGoSubscription?: boolean;
  hasPersonalModels?: boolean;
}

export interface OpenCodeGoSession {
  server: string;
  clientId?: string;
  credentialType?: "oauth" | "api";
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  accountId: string;
  email: string;
  orgs: OpenCodeGoOrg[];
  orgId?: string;
  orgName?: string;
  scopedOrgId?: string;
  subscriptionStatus?: OpenCodeSubscriptionStatus;
  statusMessage?: string;
  usage?: OpenCodeGoUsageSummary;
  source: "workbench" | "local-cli";
}

export interface OpenCodeGoPendingDeviceAuth {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  expiresAt: number;
  intervalMs: number;
  server: string;
  clientId: string;
}

export interface OpenCodeGoAuthStatus {
  connected: boolean;
  source?: "workbench" | "local-cli";
  email?: string;
  accountId?: string;
  orgId?: string;
  orgName?: string;
  scopedOrgId?: string;
  orgs: OpenCodeGoOrg[];
  expiresAt?: number;
  subscriptionStatus?: OpenCodeSubscriptionStatus;
  statusMessage?: string;
  usage?: OpenCodeGoUsageSummary;
  pending?: {
    userCode: string;
    verificationUrl: string;
    expiresAt: number;
    intervalSeconds: number;
  };
}

export type OpenCodeGoGatewayProtocol =
  | "openai-chat"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generate-content";

export interface OpenCodeGoModelDescriptor {
  id: string;
  name: string;
  reasoning: boolean;
  efforts?: string[];
  recommendedProtocol?: OpenCodeGoGatewayProtocol;
  baseUrl?: string;
  supportsBudget?: boolean;
  toggleReasoning?: boolean;
  systemUpdates?: boolean;
}

/**
 * Snapshot of live `https://opencode.ai/inference/go/v1/models` chat models
 * with exact per-model `recommendedProtocol`, `baseUrl`, `efforts`, and `supportsBudget`.
 */
export const GO_FALLBACK_MODELS: readonly OpenCodeGoModelDescriptor[] = [
  {
    id: "glm-5.3-flash",
    name: "GLM-5.3-Flash",
    reasoning: true,
    efforts: ["low", "high", "max"],
    recommendedProtocol: "openai-chat",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    systemUpdates: true,
    toggleReasoning: true
  },
  {
    id: "glm-5.4",
    name: "GLM-5.4",
    reasoning: true,
    efforts: ["low", "high", "max"],
    recommendedProtocol: "openai-chat",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    systemUpdates: true,
    toggleReasoning: true
  },
  {
    id: "glm-5.3",
    name: "GLM-5.3",
    reasoning: true,
    efforts: ["low", "high", "max"],
    recommendedProtocol: "openai-chat",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    systemUpdates: true,
    toggleReasoning: true
  },
  {
    id: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash 1017",
    reasoning: true,
    efforts: ["low", "high", "max"],
    recommendedProtocol: "openai-chat",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    systemUpdates: true,
    toggleReasoning: true
  },
  {
    id: "deepseek-v4-pro",
    name: "DeepSeek V4 Pro",
    reasoning: true,
    efforts: ["high", "max"],
    recommendedProtocol: "openai-chat",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    systemUpdates: false
  },
  {
    id: "kimi-k3",
    name: "Kimi K3",
    reasoning: true,
    efforts: ["max"],
    recommendedProtocol: "openai-chat",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    systemUpdates: true,
    toggleReasoning: true
  },
  {
    id: "kimi-k3.1-pro",
    name: "Kimi K3.1 Pro",
    reasoning: true,
    efforts: ["low", "high", "max"],
    recommendedProtocol: "openai-chat",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    systemUpdates: false,
    toggleReasoning: true
  },
  {
    id: "minimax-m3.1-flash",
    name: "MiniMax M3.1 Flash",
    reasoning: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    recommendedProtocol: "openai-chat",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    systemUpdates: true,
    toggleReasoning: true
  },
  {
    id: "minimax-m4",
    name: "MiniMax M4",
    reasoning: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    recommendedProtocol: "openai-chat",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    systemUpdates: false,
    toggleReasoning: true
  },
  {
    id: "minimax-m3",
    name: "MiniMax-M3",
    reasoning: true,
    recommendedProtocol: "anthropic-messages",
    baseUrl: "https://opencode.ai/inference/go/anthropic/v1",
    toggleReasoning: true,
    supportsBudget: false,
    systemUpdates: true
  },
  {
    id: "mimo-v2.6-flash",
    name: "MiMo-V2.6-Flash",
    reasoning: true,
    recommendedProtocol: "openai-chat",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    systemUpdates: true,
    toggleReasoning: true
  },
  {
    id: "mimo-v2.6-pro",
    name: "MiMo-V2.6-Pro",
    reasoning: true,
    recommendedProtocol: "openai-chat",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    systemUpdates: true,
    toggleReasoning: true
  },
  {
    id: "qwen3.8-flash",
    name: "Qwen3.8 Flash",
    reasoning: true,
    efforts: ["low", "medium", "xhigh"],
    recommendedProtocol: "anthropic-messages",
    baseUrl: "https://opencode.ai/inference/go/anthropic/v1",
    toggleReasoning: true,
    supportsBudget: true,
    systemUpdates: true
  },
  {
    id: "qwen3.8-max",
    name: "Qwen3.8 Max",
    reasoning: true,
    efforts: ["low", "medium", "xhigh"],
    recommendedProtocol: "anthropic-messages",
    baseUrl: "https://opencode.ai/inference/go/anthropic/v1",
    toggleReasoning: true,
    supportsBudget: true,
    systemUpdates: true
  },
  {
    id: "qwen3.7-plus",
    name: "Qwen3.7 Plus",
    reasoning: true,
    recommendedProtocol: "anthropic-messages",
    baseUrl: "https://opencode.ai/inference/go/anthropic/v1",
    toggleReasoning: true,
    supportsBudget: true,
    systemUpdates: true
  },
  {
    id: "qwen4-max",
    name: "Qwen4 Max",
    reasoning: true,
    efforts: ["low", "high", "xhigh"],
    recommendedProtocol: "anthropic-messages",
    baseUrl: "https://opencode.ai/inference/go/anthropic/v1",
    toggleReasoning: true,
    supportsBudget: true,
    systemUpdates: true
  },
  {
    id: "claude-haiku-5-5",
    name: "Claude Haiku 5.5",
    reasoning: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    recommendedProtocol: "anthropic-messages",
    baseUrl: "https://opencode.ai/inference/go/anthropic/v1",
    toggleReasoning: true,
    systemUpdates: true
  },
  {
    id: "gpt-5.6-luna",
    name: "GPT-5.6 Luna",
    reasoning: true,
    efforts: ["none", "low", "medium", "high", "xhigh", "max"],
    recommendedProtocol: "openai-responses",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    systemUpdates: true
  },
  {
    id: "gpt-6-luna",
    name: "GPT-6 Luna",
    reasoning: true,
    efforts: ["none", "low", "medium", "high", "xhigh", "max"],
    recommendedProtocol: "openai-responses",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    systemUpdates: true
  },
  {
    id: "grok-4.7",
    name: "Grok 4.7",
    reasoning: true,
    efforts: ["low", "medium", "high", "xhigh"],
    recommendedProtocol: "openai-responses",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    systemUpdates: true
  },
  {
    id: "gemini-4-argon",
    name: "Gemini 4 Argon",
    reasoning: true,
    efforts: ["low", "medium", "high"],
    recommendedProtocol: "google-generate-content",
    baseUrl: "https://opencode.ai/inference/go/google/v1beta",
    systemUpdates: false
  },
  {
    id: "hy4-flash",
    name: "Hy4 flash",
    reasoning: true,
    efforts: ["none", "high"],
    recommendedProtocol: "openai-chat",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    systemUpdates: false
  },
  {
    id: "hy4",
    name: "Hy4",
    reasoning: true,
    efforts: ["none", "high"],
    recommendedProtocol: "openai-chat",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    systemUpdates: false
  },
  {
    id: "hy4-preview",
    name: "Hy4 preview",
    reasoning: true,
    efforts: ["none", "high"],
    recommendedProtocol: "openai-chat",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    systemUpdates: false
  },
  {
    id: "hy3",
    name: "Hy3",
    reasoning: true,
    efforts: ["none", "low", "high"],
    recommendedProtocol: "openai-chat",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    systemUpdates: false
  },
  {
    id: "step-5",
    name: "Step 5",
    reasoning: true,
    recommendedProtocol: "openai-chat",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    systemUpdates: false
  },
  {
    id: "longcat-2.5",
    name: "LongCat-2.5",
    reasoning: true,
    recommendedProtocol: "openai-chat",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    toggleReasoning: true,
    systemUpdates: false
  },
  {
    id: "beam-contributor",
    name: "Beam Contributor",
    reasoning: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    recommendedProtocol: "openai-chat",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    systemUpdates: false
  },
  {
    id: "subq-savant-1.4-free",
    name: "SubQ Savant 1.4 Free",
    reasoning: true,
    efforts: ["low", "high", "max"],
    recommendedProtocol: "openai-responses",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    systemUpdates: false
  },
  {
    id: "iceman-contributor-free",
    name: "Iceman Contributor Free",
    reasoning: true,
    recommendedProtocol: "openai-chat",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    systemUpdates: false
  }
];

const pendingGrantsByConfigRoot = new Map<string, OpenCodeGoPendingDeviceAuth>();
const refreshInFlightByConfigRoot = new Map<string, Promise<OpenCodeGoSession>>();
const liveModelRegistry = new Map<string, OpenCodeGoModelDescriptor>();

export function resetOpenCodeGoPendingGrantsForTests(): void {
  pendingGrantsByConfigRoot.clear();
  refreshInFlightByConfigRoot.clear();
  liveModelRegistry.clear();
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringField(obj: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = obj?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function positiveNumber(obj: Record<string, unknown> | undefined, key: string, fallback: number): number {
  const value = obj?.[key];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function resolveConsoleServer(): string {
  const envServer = process.env.OPENCODE_CONSOLE_SERVER?.trim();
  return stripTrailingSlash(envServer && envServer.length > 0 ? envServer : DEFAULT_OPENCODE_CONSOLE_SERVER);
}

function consoleRequestHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    "User-Agent": OPENCODE_USER_AGENT,
    Accept: "application/json",
    ...(extra ?? {})
  };
}

/**
 * Resolves `verification_uri_complete` / `verification_uri` returned by OpenCode Console
 * without doubling `/console` when the server returns an origin-absolute path.
 */
export function resolveConsoleVerificationUrl(server: string, verification: string): string {
  let url: URL;
  try {
    url = new URL(verification, `${stripTrailingSlash(server)}/`);
  } catch {
    throw new ApiError(502, "OpenCode Console 返回了无效的浏览器授权地址。");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ApiError(502, "OpenCode Console 返回了非法的授权协议地址。");
  }
  if (url.hostname === CONSOLE_ALIAS_HOST) {
    const next = new URL(url.href);
    next.hostname = "opencode.ai";
    if (next.pathname !== "/console" && !next.pathname.startsWith("/console/")) {
      next.pathname = `/console${next.pathname.startsWith("/") ? next.pathname : `/${next.pathname}`}`;
    }
    return next.href;
  }
  return url.href;
}

function normalizeOrgs(raw: unknown): OpenCodeGoOrg[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const orgs: OpenCodeGoOrg[] = [];
  for (const entry of raw) {
    if (!isObject(entry)) {
      continue;
    }
    const id = stringField(entry, "id");
    const name = stringField(entry, "name");
    if (id && name) {
      orgs.push({
        id,
        name,
        ...(typeof entry.hasGoSubscription === "boolean"
          ? { hasGoSubscription: entry.hasGoSubscription }
          : {}),
        ...(typeof entry.hasPersonalModels === "boolean"
          ? { hasPersonalModels: entry.hasPersonalModels }
          : {})
      });
    }
  }
  return orgs;
}

function parseUsageSummary(raw: unknown): OpenCodeGoUsageSummary | undefined {
  if (!isObject(raw)) {
    return undefined;
  }
  const usageNode = isObject(raw.usage) ? raw.usage : raw;
  const parseWindow = (value: unknown): OpenCodeGoUsageWindow | undefined => {
    if (!isObject(value) || typeof value.percent !== "number") {
      return undefined;
    }
    return {
      status: stringField(value, "status") ?? "ok",
      percent: Math.max(0, Math.min(100, Math.round(value.percent))),
      ...(stringField(value, "resetsAt") ? { resetsAt: stringField(value, "resetsAt") } : {})
    };
  };
  const rolling = parseWindow(usageNode.rolling);
  const weekly = parseWindow(usageNode.weekly);
  const monthly = parseWindow(usageNode.monthly);
  if (!rolling && !weekly && !monthly) {
    return undefined;
  }
  return {
    ...(rolling ? { rolling } : {}),
    ...(weekly ? { weekly } : {}),
    ...(monthly ? { monthly } : {})
  };
}

function getWorkbenchOAuthFilePath(configRoot: string): string {
  return path.join(configRoot, OPENCODE_OAUTH_FILE);
}

function getCandidateLocalCliAuthPaths(): string[] {
  const explicit = process.env.OPENCODE_AUTH_FILE?.trim();
  if (explicit) {
    return [explicit];
  }
  if (process.env.OPENCODE_DISABLE_HOST_AUTH_DISCOVERY === "1") {
    return [];
  }

  const home = os.homedir();
  const candidates: string[] = [];
  const xdgData = process.env.XDG_DATA_HOME?.trim();
  if (xdgData) {
    candidates.push(path.join(xdgData, "opencode", "auth.json"));
  }
  if (home) {
    candidates.push(path.join(home, ".local", "share", "opencode", "auth.json"));
    candidates.push(path.join(home, ".pi", "agent", "auth.json"));
  }
  const localAppData = process.env.LOCALAPPDATA?.trim();
  if (localAppData) {
    candidates.push(path.join(localAppData, "opencode", "auth.json"));
  }
  return candidates;
}

async function readWorkbenchOAuthSession(configRoot: string): Promise<OpenCodeGoSession | null> {
  const filePath = getWorkbenchOAuthFilePath(configRoot);
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!isObject(parsed)) {
      return null;
    }
    const accessToken = stringField(parsed, "accessToken");
    const credentialType = parsed.credentialType === "api" ? "api" : "oauth";
    const refreshToken = stringField(parsed, "refreshToken") ?? "";
    if (!accessToken || (credentialType === "oauth" && !refreshToken)) {
      return null;
    }
    const subStatus = parsed.subscriptionStatus;
    const validSubStatus: OpenCodeSubscriptionStatus | undefined =
      subStatus === "go-active" || subStatus === "personal-only" || subStatus === "unknown"
        ? subStatus
        : undefined;

    return {
      server: stringField(parsed, "server") ?? resolveConsoleServer(),
      clientId: stringField(parsed, "clientId") ?? LEGACY_OPENCODE_CLIENT_ID,
      credentialType,
      accessToken,
      refreshToken,
      expiresAt: positiveNumber(parsed, "expiresAt", Date.now() + 3600_000),
      accountId: stringField(parsed, "accountId") ?? "",
      email: stringField(parsed, "email") ?? "",
      orgs: normalizeOrgs(parsed.orgs),
      ...(stringField(parsed, "orgId") ? { orgId: stringField(parsed, "orgId") } : {}),
      ...(stringField(parsed, "orgName") ? { orgName: stringField(parsed, "orgName") } : {}),
      ...(stringField(parsed, "scopedOrgId") ? { scopedOrgId: stringField(parsed, "scopedOrgId") } : {}),
      ...(validSubStatus ? { subscriptionStatus: validSubStatus } : {}),
      ...(stringField(parsed, "statusMessage") ? { statusMessage: stringField(parsed, "statusMessage") } : {}),
      ...(parseUsageSummary(parsed.usage) ? { usage: parseUsageSummary(parsed.usage) } : {}),
      source: "workbench"
    };
  } catch {
    return null;
  }
}

async function writeWorkbenchOAuthSession(
  configRoot: string,
  session: OpenCodeGoSession
): Promise<void> {
  const filePath = getWorkbenchOAuthFilePath(configRoot);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const persisted: OpenCodeGoSession = {
    ...session,
    source: "workbench"
  };
  await fs.writeFile(filePath, `${JSON.stringify(persisted, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600
  });
}

/**
 * Strictly reads ONLY explicit OpenCode Go credentials (`opencode-go-console` / `opencode-go`)
 * from local CLI `auth.json`. NEVER falls back to `opencode` or `opencode-console`, which belong
 * to OpenCode Personal (pay-as-you-go / free tier) and share single-use rotating refresh tokens.
 */
async function readLocalCliGoSession(): Promise<{
  session: OpenCodeGoSession | null;
  hasPersonalOnlyCliAuth: boolean;
}> {
  const goProviderKeys = ["opencode-go-console", "opencode-go"] as const;
  const personalProviderKeys = ["opencode-console", "opencode"] as const;
  let hasPersonalOnlyCliAuth = false;

  for (const candidatePath of getCandidateLocalCliAuthPaths()) {
    try {
      const raw = await fs.readFile(candidatePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!isObject(parsed)) {
        continue;
      }

      for (const pKey of personalProviderKeys) {
        if (isObject(parsed[pKey])) {
          hasPersonalOnlyCliAuth = true;
        }
      }

      for (const key of goProviderKeys) {
        const entry = parsed[key];
        if (!isObject(entry)) {
          continue;
        }

        if (entry.type === "api" || entry.type === "key") {
          const apiKey = stringField(entry, "key") ?? stringField(entry, "apiKey");
          if (!apiKey) {
            continue;
          }
          return {
            hasPersonalOnlyCliAuth,
            session: {
              server: resolveConsoleServer(),
              credentialType: "api",
              accessToken: apiKey,
              refreshToken: "",
              expiresAt: Date.now() + 365 * 24 * 3600_000,
              accountId: "",
              email: "",
              orgs: [],
              source: "local-cli"
            }
          };
        }

        if (entry.type === "oauth") {
          const accessToken = stringField(entry, "access") ?? stringField(entry, "accessToken");
          const refreshToken = stringField(entry, "refresh") ?? stringField(entry, "refreshToken");
          if (!accessToken || !refreshToken) {
            continue;
          }
          const env = isObject(entry.env) ? entry.env : {};
          const metadata = isObject(entry.metadata) ? entry.metadata : {};
          let orgs: OpenCodeGoOrg[] = [];
          const rawOrgs = stringField(env, "OPENCODE_CONSOLE_ORGS");
          if (rawOrgs) {
            try {
              orgs = normalizeOrgs(JSON.parse(rawOrgs));
            } catch {
              orgs = [];
            }
          }
          const orgId =
            stringField(env, "OPENCODE_CONSOLE_ORG_ID") ?? stringField(metadata, "orgID");
          const orgName =
            stringField(env, "OPENCODE_CONSOLE_ORG_NAME") ?? stringField(metadata, "orgName");

          return {
            hasPersonalOnlyCliAuth,
            session: {
              server:
                stringField(env, "OPENCODE_CONSOLE_SERVER") ??
                stringField(metadata, "server") ??
                resolveConsoleServer(),
              clientId: stringField(entry, "clientId") ?? LEGACY_OPENCODE_CLIENT_ID,
              credentialType: "oauth",
              accessToken,
              refreshToken,
              expiresAt: positiveNumber(entry, "expires", Date.now() + 3600_000),
              accountId:
                stringField(env, "OPENCODE_CONSOLE_ACCOUNT_ID") ??
                stringField(metadata, "accountID") ??
                "",
              email:
                stringField(env, "OPENCODE_CONSOLE_EMAIL") ??
                stringField(metadata, "email") ??
                "",
              orgs,
              ...(orgId ? { orgId } : {}),
              ...(orgName ? { orgName } : {}),
              ...(stringField(env, "OPENCODE_CONSOLE_SCOPED_ORG_ID")
                ? { scopedOrgId: stringField(env, "OPENCODE_CONSOLE_SCOPED_ORG_ID") }
                : {}),
              source: "local-cli"
            }
          };
        }
      }
    } catch {
      continue;
    }
  }

  return { session: null, hasPersonalOnlyCliAuth };
}

async function loadAnyOpenCodeGoSession(configRoot: string): Promise<OpenCodeGoSession | null> {
  const workbench = await readWorkbenchOAuthSession(configRoot);
  if (workbench) {
    return workbench;
  }
  const { session } = await readLocalCliGoSession();
  return session;
}

function parseModelApiEntry(
  apiMap: Record<string, unknown> | undefined,
  recommendedKey?: string
): { protocol?: OpenCodeGoGatewayProtocol; baseUrl?: string } {
  if (!apiMap) {
    return {};
  }
  const orderedKeys = [
    ...(recommendedKey ? [recommendedKey] : []),
    "chat-completions",
    "responses",
    "messages",
    "generate-content",
    "interactions"
  ];
  for (const key of orderedKeys) {
    const spec = apiMap[key];
    if (!isObject(spec)) {
      continue;
    }
    const baseUrl = stringField(spec, "base_url");
    if (key === "chat-completions") {
      return { protocol: "openai-chat", baseUrl };
    }
    if (key === "responses") {
      return { protocol: "openai-responses", baseUrl };
    }
    if (key === "messages") {
      return { protocol: "anthropic-messages", baseUrl };
    }
    if (key === "generate-content" || key === "interactions") {
      return { protocol: "google-generate-content", baseUrl };
    }
  }
  return {};
}

function parseCatalogModelRow(
  id: string,
  row: Record<string, unknown> | undefined
): OpenCodeGoModelDescriptor | null {
  if (!id || /^test(?:[-_.]|$)/i.test(id) || /^jev(?:-|$)/i.test(id)) {
    return null;
  }
  if (row?.disabled === true || row?.status === "deprecated") {
    return null;
  }
  const modelType = stringField(row, "type");
  if (modelType && modelType !== "chat") {
    return null;
  }

  const fallbackMeta = GO_FALLBACK_MODELS.find(
    (entry) => entry.id.toLowerCase() === id.toLowerCase()
  );
  const capabilities = isObject(row?.capabilities) ? row.capabilities : undefined;
  const reasoningCap = isObject(capabilities?.reasoning) ? capabilities.reasoning : undefined;

  const hasLiveCapabilities = Boolean(capabilities);
  const rawEfforts = Array.isArray(reasoningCap?.effort)
    ? reasoningCap.effort.filter((v): v is string => typeof v === "string")
    : hasLiveCapabilities
      ? undefined
      : fallbackMeta?.efforts;

  const apiObj = isObject(row?.api) ? row.api : undefined;
  const recommendedApi = stringField(row, "recommended_api");
  const parsedApi = parseModelApiEntry(apiObj, recommendedApi);

  const descriptor: OpenCodeGoModelDescriptor = {
    id,
    name: stringField(row, "name") ?? fallbackMeta?.name ?? id,
    reasoning:
      typeof reasoningCap?.supported === "boolean"
        ? reasoningCap.supported
        : typeof row?.reasoning === "boolean"
          ? row.reasoning
          : (fallbackMeta?.reasoning ?? true),
    ...(rawEfforts && rawEfforts.length > 0 ? { efforts: rawEfforts } : {}),
    recommendedProtocol: parsedApi.protocol ?? fallbackMeta?.recommendedProtocol,
    baseUrl: parsedApi.baseUrl ?? fallbackMeta?.baseUrl,
    toggleReasoning:
      typeof reasoningCap?.toggle === "boolean"
        ? reasoningCap.toggle
        : fallbackMeta?.toggleReasoning,
    supportsBudget: isObject(reasoningCap?.budget)
      ? true
      : hasLiveCapabilities
        ? false
        : fallbackMeta?.supportsBudget,
    systemUpdates:
      typeof capabilities?.system_updates === "boolean"
        ? capabilities.system_updates
        : fallbackMeta?.systemUpdates
  };

  liveModelRegistry.set(id.toLowerCase(), descriptor);
  return descriptor;
}

/**
 * Probes Console `/api/v1/models` and `/inference/go/v1/usage` to distinguish:
 * - Active **OpenCode Go Subscription (`opencode-go`)**
 * - **OpenCode Personal (`opencode` only — pay-as-you-go / free tier, no Go subscription)**
 */
async function probeOrgGoEntitlement(
  server: string,
  accessToken: string,
  orgId?: string
): Promise<{
  status: OpenCodeSubscriptionStatus;
  hasPersonalModels: boolean;
  models: OpenCodeGoModelDescriptor[];
  usage?: OpenCodeGoUsageSummary;
  errorReason?: string;
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ENTITLEMENT_PROBE_TIMEOUT_MS);

  const headers = consoleRequestHeaders({
    Authorization: `Bearer ${accessToken}`,
    ...(orgId ? { "x-org-id": orgId } : {})
  });

  try {
    const [consoleModelsRes, usageRes] = await Promise.all([
      fetch(`${stripTrailingSlash(server)}/api/v1/models`, {
        headers,
        signal: controller.signal
      }).catch(() => null),
      fetch(OPENCODE_GO_USAGE_URL, {
        headers,
        signal: controller.signal
      }).catch(() => null)
    ]);

    let usage: OpenCodeGoUsageSummary | undefined;
    let usageStatus: "go-active" | "personal-only" | "unknown" = "unknown";
    let errorReason: string | undefined;

    if (usageRes) {
      if (usageRes.ok) {
        const usageJson = await usageRes.json().catch(() => null);
        usage = parseUsageSummary(usageJson);
        usageStatus = "go-active";
      } else if (usageRes.status === 403) {
        const errJson = (await usageRes.json().catch(() => null)) as unknown;
        const errObj = isObject(errJson) && isObject(errJson.error) ? errJson.error : undefined;
        const msg = stringField(errObj, "message") ?? "";
        const errType = stringField(errObj, "type") ?? "";
        if (errType === "EntitlementError" || /subscription required|no active.*go/i.test(msg)) {
          usageStatus = "personal-only";
          errorReason = msg;
        }
      }
    }

    if (consoleModelsRes && consoleModelsRes.ok) {
      const payload = (await consoleModelsRes.json().catch(() => null)) as unknown;
      if (isObject(payload)) {
        const hasPersonal = isObject(payload.opencode);
        const goProvider = isObject(payload["opencode-go"]) ? payload["opencode-go"] : undefined;
        const goModelsMap =
          goProvider && isObject(goProvider.models) ? goProvider.models : undefined;

        if (goModelsMap) {
          const parsedModels: OpenCodeGoModelDescriptor[] = [];
          for (const [modelId, rawModel] of Object.entries(goModelsMap)) {
            const parsed = parseCatalogModelRow(
              modelId,
              isObject(rawModel) ? rawModel : undefined
            );
            if (parsed) {
              parsedModels.push(parsed);
            }
          }
          return {
            status: "go-active",
            hasPersonalModels: hasPersonal,
            models: parsedModels,
            ...(usage ? { usage } : {})
          };
        }

        if (hasPersonal || Object.keys(payload).length > 0) {
          return {
            status: usageStatus === "go-active" ? "go-active" : "personal-only",
            hasPersonalModels: hasPersonal,
            models: [],
            ...(usage ? { usage } : {}),
            ...(errorReason ? { errorReason } : {})
          };
        }
      }
    }

    return {
      status: usageStatus,
      hasPersonalModels: false,
      models: [],
      ...(usage ? { usage } : {}),
      ...(errorReason ? { errorReason } : {})
    };
  } finally {
    clearTimeout(timer);
  }
}

function buildSubscriptionStatusMessage(
  status: OpenCodeSubscriptionStatus,
  orgName: string | undefined,
  orgs: readonly OpenCodeGoOrg[]
): string | undefined {
  const label = orgName || "当前工作区";
  if (status === "go-active") {
    return `已连接 OpenCode Go 订阅工作区「${label}」（非 Personal 按量通道）。`;
  }
  if (status === "personal-only") {
    const goCapableOrg = orgs.find((o) => o.hasGoSubscription);
    if (goCapableOrg) {
      return `当前工作区「${label}」仅为 OpenCode Personal（个人按量/免费模型，无 Go 订阅）；检测到您的工作区「${goCapableOrg.name}」已开通 Go 订阅，请切换到该工作区或重新浏览器关联选择该工作区。`;
    }
    return `当前关联的「${label}」为 OpenCode Personal（个人按量/免费账号），未检测到有效的 OpenCode Go 订阅（opencode-go）。OpenCode Personal 与 OpenCode Go 订阅并非同一服务，请前往 opencode.ai/console/go 确认订阅，或在浏览器授权时选择已开通 Go 订阅的工作区。`;
  }
  return undefined;
}

function toPendingSummary(pending: OpenCodeGoPendingDeviceAuth | undefined) {
  if (!pending || pending.expiresAt <= Date.now()) {
    return undefined;
  }
  return {
    userCode: pending.userCode,
    verificationUrl: pending.verificationUrl,
    expiresAt: pending.expiresAt,
    intervalSeconds: Math.max(1, Math.round(pending.intervalMs / 1000))
  };
}

function toAuthStatus(
  session: OpenCodeGoSession | null,
  pending?: OpenCodeGoPendingDeviceAuth,
  hasPersonalOnlyCliAuth?: boolean
): OpenCodeGoAuthStatus {
  const activePending = toPendingSummary(pending);
  if (!session) {
    return {
      connected: false,
      orgs: [],
      ...(hasPersonalOnlyCliAuth
        ? {
            statusMessage:
              "检测到本机 OpenCode CLI 登录的是 OpenCode Personal（个人按量/免费账号），未复用该凭证。请点击下方按钮在浏览器中关联已开通 OpenCode Go 订阅的工作区。"
          }
        : {}),
      ...(activePending ? { pending: activePending } : {})
    };
  }

  return {
    connected: true,
    source: session.source,
    ...(session.email ? { email: session.email } : {}),
    ...(session.accountId ? { accountId: session.accountId } : {}),
    ...(session.orgId ? { orgId: session.orgId } : {}),
    ...(session.orgName ? { orgName: session.orgName } : {}),
    ...(session.scopedOrgId ? { scopedOrgId: session.scopedOrgId } : {}),
    orgs: session.orgs,
    expiresAt: session.expiresAt,
    ...(session.subscriptionStatus ? { subscriptionStatus: session.subscriptionStatus } : {}),
    ...(session.statusMessage ? { statusMessage: session.statusMessage } : {}),
    ...(session.usage ? { usage: session.usage } : {}),
    ...(activePending ? { pending: activePending } : {})
  };
}

export async function getOpenCodeGoAuthStatus(configRoot: string): Promise<OpenCodeGoAuthStatus> {
  const pending = pendingGrantsByConfigRoot.get(configRoot);
  if (pending && pending.expiresAt <= Date.now()) {
    pendingGrantsByConfigRoot.delete(configRoot);
  }
  const workbench = await readWorkbenchOAuthSession(configRoot);
  if (workbench) {
    return toAuthStatus(workbench, pendingGrantsByConfigRoot.get(configRoot));
  }
  const { session, hasPersonalOnlyCliAuth } = await readLocalCliGoSession();
  return toAuthStatus(session, pendingGrantsByConfigRoot.get(configRoot), hasPersonalOnlyCliAuth);
}

export async function startOpenCodeGoDeviceAuth(configRoot: string): Promise<OpenCodeGoAuthStatus> {
  const server = resolveConsoleServer();
  const clientId = OPENCODE_CLIENT_ID;
  let response: Response;
  try {
    response = await fetch(`${server}/auth/device/code`, {
      method: "POST",
      headers: consoleRequestHeaders({
        "Content-Type": "application/json"
      }),
      body: JSON.stringify({
        client_id: clientId,
        supports_org_scope: true
      })
    });
  } catch (error) {
    throw new ApiError(502, `无法连接 OpenCode Console 授权服务: ${getErrorMessage(error)}`);
  }

  if (!response.ok) {
    throw new ApiError(502, `OpenCode Console 设备码请求失败 (HTTP ${response.status})。`);
  }

  const payload = (await response.json().catch(() => null)) as unknown;
  if (!isObject(payload)) {
    throw new ApiError(502, "OpenCode Console 返回了无法解析的设备码响应。");
  }

  const deviceCode = stringField(payload, "device_code");
  const userCode = stringField(payload, "user_code");
  const rawVerification =
    stringField(payload, "verification_uri_complete") ?? stringField(payload, "verification_uri");
  const expiresIn = positiveNumber(payload, "expires_in", 600);
  const interval = Math.max(1, positiveNumber(payload, "interval", 5));

  if (!deviceCode || !userCode || !rawVerification) {
    throw new ApiError(502, "OpenCode Console 返回的浏览器关联授权字段不完整。");
  }

  const verificationUrl = resolveConsoleVerificationUrl(server, rawVerification);
  const pending: OpenCodeGoPendingDeviceAuth = {
    deviceCode,
    userCode,
    verificationUrl,
    expiresAt: Date.now() + expiresIn * 1000,
    intervalMs: interval * 1000,
    server,
    clientId
  };

  pendingGrantsByConfigRoot.set(configRoot, pending);
  const existingSession = await loadAnyOpenCodeGoSession(configRoot);
  return toAuthStatus(existingSession, pending);
}

async function fetchOptionalJson(url: string, accessToken: string): Promise<unknown> {
  try {
    const response = await fetch(url, {
      headers: consoleRequestHeaders({
        Authorization: `Bearer ${accessToken}`
      })
    });
    if (!response.ok) {
      return null;
    }
    return await response.json();
  } catch {
    return null;
  }
}

export async function pollOpenCodeGoDeviceAuth(
  configRoot: string
): Promise<{
  state: "pending" | "connected";
  auth: OpenCodeGoAuthStatus;
}> {
  const pending = pendingGrantsByConfigRoot.get(configRoot);
  if (!pending) {
    const status = await getOpenCodeGoAuthStatus(configRoot);
    if (status.connected) {
      return { state: "connected", auth: status };
    }
    throw new ApiError(400, "当前没有进行中的浏览器授权请求，请点击「在浏览器中关联 OpenCode Go 订阅」。");
  }

  if (Date.now() >= pending.expiresAt) {
    pendingGrantsByConfigRoot.delete(configRoot);
    throw new ApiError(400, "OpenCode Go 浏览器授权码已过期，请重新发起关联。");
  }

  let response: Response;
  try {
    response = await fetch(`${pending.server}/auth/device/token`, {
      method: "POST",
      headers: consoleRequestHeaders({
        "Content-Type": "application/json"
      }),
      body: JSON.stringify({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: pending.deviceCode,
        client_id: pending.clientId
      })
    });
  } catch (error) {
    throw new ApiError(502, `轮询 OpenCode Go 授权状态失败: ${getErrorMessage(error)}`);
  }

  const payload = (await response.json().catch(() => ({}))) as unknown;
  const record = isObject(payload) ? payload : {};
  const oauthError = stringField(record, "error");

  if (oauthError === "authorization_pending") {
    const existing = await loadAnyOpenCodeGoSession(configRoot);
    return {
      state: "pending",
      auth: toAuthStatus(existing, pending)
    };
  }

  if (oauthError === "slow_down") {
    pending.intervalMs += 5000;
    const existing = await loadAnyOpenCodeGoSession(configRoot);
    return {
      state: "pending",
      auth: toAuthStatus(existing, pending)
    };
  }

  if (oauthError === "expired_token") {
    pendingGrantsByConfigRoot.delete(configRoot);
    throw new ApiError(400, "OpenCode Go 浏览器授权码已过期，请重新发起关联。");
  }

  if (oauthError === "access_denied") {
    pendingGrantsByConfigRoot.delete(configRoot);
    throw new ApiError(403, "浏览器端取消或拒绝了 OpenCode Go 授权。");
  }

  if (oauthError) {
    pendingGrantsByConfigRoot.delete(configRoot);
    throw new ApiError(502, `OpenCode Go 授权失败: ${oauthError}`);
  }

  const accessToken = stringField(record, "access_token");
  const refreshToken = stringField(record, "refresh_token");
  if (!response.ok || !accessToken || !refreshToken) {
    throw new ApiError(502, `OpenCode Go 令牌交换失败 (HTTP ${response.status})。`);
  }

  const [userRaw, orgsRaw] = await Promise.all([
    fetchOptionalJson(`${pending.server}/api/user`, accessToken),
    fetchOptionalJson(`${pending.server}/api/orgs`, accessToken)
  ]);

  const userObj = isObject(userRaw) ? userRaw : undefined;
  const accountId = stringField(userObj, "id") ?? "";
  const email = stringField(userObj, "email") ?? "";
  const rawOrgs = normalizeOrgs(orgsRaw);
  const grantedOrgId = stringField(record, "org_id");
  const scopedOrg = grantedOrgId
    ? rawOrgs.find((item) => item.id === grantedOrgId) ?? { id: grantedOrgId, name: grantedOrgId }
    : undefined;
  const candidateOrgs =
    scopedOrg && !rawOrgs.some((item) => item.id === scopedOrg.id)
      ? [scopedOrg, ...rawOrgs]
      : rawOrgs;

  // Probe entitlement across candidate workspaces so we distinguish Go Subscription vs Personal
  // and automatically pick a Go-subscribed workspace when the token is unscoped!
  let selectedOrg = scopedOrg ?? candidateOrgs[0];
  let subscriptionStatus: OpenCodeSubscriptionStatus = "unknown";
  let usage: OpenCodeGoUsageSummary | undefined;

  if (candidateOrgs.length > 0) {
    const probes = await Promise.all(
      candidateOrgs.slice(0, 6).map(async (org) => ({
        org,
        result: await probeOrgGoEntitlement(pending.server, accessToken, org.id)
      }))
    );

    for (const { org, result } of probes) {
      if (result.status === "go-active") {
        org.hasGoSubscription = true;
      } else if (result.status === "personal-only") {
        org.hasGoSubscription = false;
      }
      if (result.hasPersonalModels) {
        org.hasPersonalModels = true;
      }
    }

    if (scopedOrg) {
      const scopedProbe = probes.find((p) => p.org.id === scopedOrg.id)?.result;
      subscriptionStatus = scopedProbe?.status ?? "unknown";
      usage = scopedProbe?.usage;
    } else {
      const goSubscribedProbe = probes.find((p) => p.result.status === "go-active");
      const chosenProbe = goSubscribedProbe ?? probes[0];
      if (chosenProbe) {
        selectedOrg = chosenProbe.org;
        subscriptionStatus = chosenProbe.result.status;
        usage = chosenProbe.result.usage;
      }
    }
  } else {
    const singleProbe = await probeOrgGoEntitlement(pending.server, accessToken, undefined);
    subscriptionStatus = singleProbe.status;
    usage = singleProbe.usage;
  }

  const statusMessage = buildSubscriptionStatusMessage(
    subscriptionStatus,
    selectedOrg?.name,
    candidateOrgs
  );

  const session: OpenCodeGoSession = {
    server: pending.server,
    clientId: pending.clientId,
    credentialType: "oauth",
    accessToken,
    refreshToken,
    expiresAt: Date.now() + positiveNumber(record, "expires_in", 3600) * 1000,
    accountId,
    email,
    orgs: candidateOrgs,
    ...(selectedOrg ? { orgId: selectedOrg.id, orgName: selectedOrg.name } : {}),
    ...(scopedOrg ? { scopedOrgId: scopedOrg.id } : {}),
    ...(subscriptionStatus !== "unknown" ? { subscriptionStatus } : {}),
    ...(statusMessage ? { statusMessage } : {}),
    ...(usage ? { usage } : {}),
    source: "workbench"
  };

  await writeWorkbenchOAuthSession(configRoot, session);
  pendingGrantsByConfigRoot.delete(configRoot);

  return {
    state: "connected",
    auth: toAuthStatus(session)
  };
}

export async function selectOpenCodeGoOrg(
  configRoot: string,
  orgId: string
): Promise<OpenCodeGoAuthStatus> {
  const session = await loadAnyOpenCodeGoSession(configRoot);
  if (!session) {
    throw new ApiError(400, "尚未关联 OpenCode Go 订阅账号。");
  }
  if (session.scopedOrgId && session.scopedOrgId !== orgId) {
    throw new ApiError(
      400,
      "当前授权已在浏览器端绑定到固定工作区，如需切换到已开通 Go 订阅的工作区，请点击「重新在浏览器关联」。"
    );
  }
  const matched = session.orgs.find((org) => org.id === orgId);
  if (!matched) {
    throw new ApiError(400, "未找到对应的 OpenCode 工作区。");
  }

  const probe = await probeOrgGoEntitlement(session.server, session.accessToken, matched.id);
  const nextStatus = probe.status !== "unknown" ? probe.status : session.subscriptionStatus;
  if (probe.status === "go-active") {
    matched.hasGoSubscription = true;
  } else if (probe.status === "personal-only") {
    matched.hasGoSubscription = false;
  }

  const statusMessage =
    nextStatus && nextStatus !== "unknown"
      ? buildSubscriptionStatusMessage(nextStatus, matched.name, session.orgs)
      : session.statusMessage;

  const updated: OpenCodeGoSession = {
    ...session,
    orgId: matched.id,
    orgName: matched.name,
    ...(nextStatus ? { subscriptionStatus: nextStatus } : {}),
    ...(statusMessage ? { statusMessage } : {}),
    ...(probe.usage ? { usage: probe.usage } : {}),
    source: "workbench"
  };
  await writeWorkbenchOAuthSession(configRoot, updated);
  return toAuthStatus(updated, pendingGrantsByConfigRoot.get(configRoot));
}

export async function logoutOpenCodeGo(configRoot: string): Promise<OpenCodeGoAuthStatus> {
  pendingGrantsByConfigRoot.delete(configRoot);
  try {
    await fs.unlink(getWorkbenchOAuthFilePath(configRoot));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  const { session, hasPersonalOnlyCliAuth } = await readLocalCliGoSession();
  return toAuthStatus(session, undefined, hasPersonalOnlyCliAuth);
}

async function refreshOpenCodeGoSession(
  configRoot: string,
  session: OpenCodeGoSession,
  signal?: AbortSignal
): Promise<OpenCodeGoSession> {
  if (session.credentialType === "api" || !session.refreshToken) {
    return session;
  }

  const response = await fetch(`${stripTrailingSlash(session.server)}/auth/device/token`, {
    method: "POST",
    headers: consoleRequestHeaders({
      "Content-Type": "application/json"
    }),
    body: JSON.stringify({
      grant_type: "refresh_token",
      refresh_token: session.refreshToken,
      client_id: session.clientId ?? OPENCODE_CLIENT_ID
    }),
    signal
  });

  if (!response.ok) {
    throw new ApiError(
      401,
      `OpenCode Go 登录凭证已失效或已在其他客户端轮换 (HTTP ${response.status})，请在 AI 设置中重新点击「在浏览器中关联 OpenCode Go 订阅」。`
    );
  }

  const payload = (await response.json().catch(() => null)) as unknown;
  if (!isObject(payload)) {
    throw new ApiError(502, "OpenCode Go 令牌刷新响应格式异常。");
  }

  const accessToken = stringField(payload, "access_token");
  if (!accessToken) {
    throw new ApiError(401, "OpenCode Go 令牌刷新未返回有效 access_token，请重新浏览器关联登录。");
  }

  const refreshedOrgId = stringField(payload, "org_id");
  const refreshedOrg = refreshedOrgId
    ? session.orgs.find((org) => org.id === refreshedOrgId)
    : undefined;

  const updated: OpenCodeGoSession = {
    ...session,
    accessToken,
    refreshToken: stringField(payload, "refresh_token") ?? session.refreshToken,
    expiresAt: Date.now() + positiveNumber(payload, "expires_in", 3600) * 1000,
    ...(refreshedOrg ? { orgId: refreshedOrg.id, orgName: refreshedOrg.name } : {}),
    ...(refreshedOrgId ? { scopedOrgId: refreshedOrgId } : {}),
    source: "workbench"
  };

  await writeWorkbenchOAuthSession(configRoot, updated);
  return updated;
}

export async function ensureValidOpenCodeGoCredentials(
  configRoot: string,
  options?: { forceRefresh?: boolean; signal?: AbortSignal }
): Promise<{
  accessToken: string;
  orgId?: string;
  scopedOrgId?: string;
  subscriptionStatus?: OpenCodeSubscriptionStatus;
  orgName?: string;
  server: string;
}> {
  const envToken = process.env.OPENCODE_GO_ACCESS_TOKEN?.trim();
  if (envToken) {
    return {
      accessToken: envToken,
      ...(process.env.OPENCODE_CONSOLE_ORG_ID?.trim()
        ? { orgId: process.env.OPENCODE_CONSOLE_ORG_ID.trim() }
        : {}),
      server: resolveConsoleServer()
    };
  }

  const session = await loadAnyOpenCodeGoSession(configRoot);
  if (!session) {
    const { hasPersonalOnlyCliAuth } = await readLocalCliGoSession();
    throw new ApiError(
      401,
      hasPersonalOnlyCliAuth
        ? "本机仅检测到 OpenCode Personal（个人按量/免费账号），未关联 OpenCode Go 订阅。请在 AI 设置中点击「在浏览器中关联 OpenCode Go 订阅」并选择已订阅 Go 的工作区。"
        : "尚未关联 OpenCode Go 订阅账号，请在 AI 设置中点击「在浏览器中关联 OpenCode Go 订阅」完成登录（无需 API Key）。"
    );
  }

  if (session.credentialType === "api") {
    return {
      accessToken: session.accessToken,
      ...(session.orgId ? { orgId: session.orgId } : {}),
      ...(session.scopedOrgId ? { scopedOrgId: session.scopedOrgId } : {}),
      ...(session.subscriptionStatus ? { subscriptionStatus: session.subscriptionStatus } : {}),
      ...(session.orgName ? { orgName: session.orgName } : {}),
      server: session.server
    };
  }

  const isFresh =
    !options?.forceRefresh && session.expiresAt > Date.now() + TOKEN_REFRESH_SKEW_MS;
  if (isFresh) {
    return {
      accessToken: session.accessToken,
      ...(session.orgId ? { orgId: session.orgId } : {}),
      ...(session.scopedOrgId ? { scopedOrgId: session.scopedOrgId } : {}),
      ...(session.subscriptionStatus ? { subscriptionStatus: session.subscriptionStatus } : {}),
      ...(session.orgName ? { orgName: session.orgName } : {}),
      server: session.server
    };
  }

  let inFlight = refreshInFlightByConfigRoot.get(configRoot);
  if (!inFlight) {
    inFlight = refreshOpenCodeGoSession(configRoot, session, options?.signal).finally(() => {
      refreshInFlightByConfigRoot.delete(configRoot);
    });
    refreshInFlightByConfigRoot.set(configRoot, inFlight);
  }

  const refreshed = await inFlight;
  return {
    accessToken: refreshed.accessToken,
    ...(refreshed.orgId ? { orgId: refreshed.orgId } : {}),
    ...(refreshed.scopedOrgId ? { scopedOrgId: refreshed.scopedOrgId } : {}),
    ...(refreshed.subscriptionStatus ? { subscriptionStatus: refreshed.subscriptionStatus } : {}),
    ...(refreshed.orgName ? { orgName: refreshed.orgName } : {}),
    server: refreshed.server
  };
}

export async function listOpenCodeGoModels(
  configRoot: string,
  options?: { signal?: AbortSignal }
): Promise<{
  models: OpenCodeGoModelDescriptor[];
  source: "live" | "fallback";
  subscriptionStatus?: OpenCodeSubscriptionStatus;
}> {
  const session = await loadAnyOpenCodeGoSession(configRoot);
  let token: string | undefined;
  let orgId: string | undefined = session?.orgId;
  let server = session?.server ?? resolveConsoleServer();
  let observedSubStatus: OpenCodeSubscriptionStatus | undefined = session?.subscriptionStatus;

  if (session) {
    try {
      const fresh = await ensureValidOpenCodeGoCredentials(configRoot, { signal: options?.signal });
      token = fresh.accessToken;
      orgId = fresh.orgId;
      server = fresh.server;
    } catch {
      token = session.accessToken;
    }
  }

  // 1. Prefer authenticated `/console/api/v1/models` (`opencode-go` key) when signed in:
  //    this verifies Go entitlement AND returns exact workspace-allowed Go models + APIs!
  if (token) {
    try {
      const probe = await probeOrgGoEntitlement(server, token, orgId);
      if (probe.status !== "unknown") {
        observedSubStatus = probe.status;
      }
      if (probe.models.length > 0) {
        return {
          models: probe.models,
          source: "live",
          ...(observedSubStatus ? { subscriptionStatus: observedSubStatus } : {})
        };
      }
    } catch {
      // Fall through to public Go model inventory endpoint.
    }
  }

  // 2. Query `/inference/go/v1/models` inventory (chat models only) and populate liveModelRegistry.
  try {
    const response = await fetch(`${OPENCODE_GO_CATALOG_BASE}/models`, {
      headers: consoleRequestHeaders({
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(orgId ? { "x-org-id": orgId } : {})
      }),
      signal: options?.signal
    });
    if (response.ok) {
      const payload = (await response.json()) as unknown;
      const rows = isObject(payload) && Array.isArray(payload.data) ? payload.data : [];
      const discovered: OpenCodeGoModelDescriptor[] = [];

      for (const item of rows) {
        const row = isObject(item) ? item : undefined;
        const id =
          typeof item === "string"
            ? item.trim()
            : stringField(row, "id") ?? "";
        const parsed = parseCatalogModelRow(id, row);
        if (parsed) {
          discovered.push(parsed);
        }
      }

      if (discovered.length > 0) {
        return {
          models: discovered,
          source: "live",
          ...(observedSubStatus ? { subscriptionStatus: observedSubStatus } : {})
        };
      }
    }
  } catch {
    // Offline or blocked; fall back to bundled Go subscription catalog.
  }

  return {
    models: [...GO_FALLBACK_MODELS],
    source: "fallback",
    ...(observedSubStatus ? { subscriptionStatus: observedSubStatus } : {})
  };
}

/**
 * Looks up known live or bundled metadata for an OpenCode Go model ID.
 */
export function getOpenCodeGoModelSpec(rawModelId: string): OpenCodeGoModelDescriptor | undefined {
  const wireModelId = rawModelId
    .trim()
    .replace(/^opencode[-_]go(?:-console)?\//i, "")
    .toLowerCase();
  return (
    liveModelRegistry.get(wireModelId) ??
    GO_FALLBACK_MODELS.find((m) => m.id.toLowerCase() === wireModelId)
  );
}

/**
 * Resolves an OpenCode Go model ID and configured `baseUrl` to the exact gateway
 * URL and wire protocol used by OpenCode Go (`/inference/go/openai/v1`,
 * `/inference/go/anthropic/v1`, or `/inference/go/google/v1beta`).
 * Custom third-party proxy URLs outside `opencode.ai` preserve their configured origin/path.
 */
export function resolveOpenCodeGoGatewayTarget(
  configuredBaseUrl: string,
  rawModelId: string
): {
  protocol: OpenCodeGoGatewayProtocol;
  url: string;
  wireModelId: string;
  spec?: OpenCodeGoModelDescriptor;
} {
  const wireModelId = rawModelId.trim().replace(/^opencode[-_]go(?:-console)?\//i, "");
  const spec = getOpenCodeGoModelSpec(wireModelId);
  const trimmedBase = stripTrailingSlash(configuredBaseUrl.trim() || DEFAULT_OPENCODE_GO_BASE_URL);

  let parsedUrl: URL | null = null;
  try {
    parsedUrl = new URL(trimmedBase);
  } catch {
    parsedUrl = null;
  }

  const isOfficialOpenCodeOrigin = parsedUrl?.origin === OPENCODE_ORIGIN;

  if (isOfficialOpenCodeOrigin) {
    const protocol: OpenCodeGoGatewayProtocol =
      spec?.recommendedProtocol ??
      (/^(?:gpt-|grok(?:-|$)|muse-spark-|subq-savant-)/i.test(wireModelId)
        ? "openai-responses"
        : /^(?:claude-|qwen|minimax-m3$|minimax-m2\.)/i.test(wireModelId)
          ? "anthropic-messages"
          : /^gemini-/i.test(wireModelId)
            ? "google-generate-content"
            : "openai-chat");

    if (protocol === "openai-responses") {
      const base = stripTrailingSlash(spec?.baseUrl ?? `${OPENCODE_INFERENCE_BASE}/go/openai/v1`);
      return {
        protocol,
        url: base.endsWith("/responses") ? base : `${base}/responses`,
        wireModelId,
        spec
      };
    }
    if (protocol === "anthropic-messages") {
      const base = stripTrailingSlash(
        spec?.baseUrl ?? `${OPENCODE_INFERENCE_BASE}/go/anthropic/v1`
      );
      return {
        protocol,
        url: base.endsWith("/messages")
          ? base
          : base.endsWith("/v1")
            ? `${base}/messages`
            : `${base}/v1/messages`,
        wireModelId,
        spec
      };
    }
    if (protocol === "google-generate-content") {
      const base = stripTrailingSlash(
        spec?.baseUrl ?? `${OPENCODE_INFERENCE_BASE}/go/google/v1beta`
      );
      return {
        protocol,
        url: `${base}/models/${encodeURIComponent(wireModelId)}:generateContent`,
        wireModelId,
        spec
      };
    }
    const chatBase = stripTrailingSlash(spec?.baseUrl ?? `${OPENCODE_INFERENCE_BASE}/go/openai/v1`);
    return {
      protocol: "openai-chat",
      url: chatBase.endsWith("/chat/completions") ? chatBase : `${chatBase}/chat/completions`,
      wireModelId,
      spec
    };
  }

  // Custom/self-hosted gateway URL: infer protocol from suffix.
  if (trimmedBase.endsWith("/messages")) {
    return { protocol: "anthropic-messages", url: trimmedBase, wireModelId, spec };
  }
  if (trimmedBase.endsWith("/responses")) {
    return { protocol: "openai-responses", url: trimmedBase, wireModelId, spec };
  }
  const chatUrl = trimmedBase.endsWith("/chat/completions")
    ? trimmedBase
    : `${trimmedBase}/chat/completions`;
  return { protocol: "openai-chat", url: chatUrl, wireModelId, spec };
}

/**
 * Clamps our 5-tier `AiThinkingLevel` (`none | low | medium | high | xhigh`) strictly onto
 * the exact `capabilities.reasoning.effort` values supported by a given OpenCode Go model.
 * When a model exposes no selectable `efforts` (e.g. `mimo-v2.6-*`, `minimax-m3`, `step-5`),
 * returns `undefined` so `reasoning_effort` is omitted instead of triggering HTTP 400!
 */
export function mapThinkingLevelForOpenCodeGoModel(
  wireModelId: string,
  level: AiThinkingLevel
): string | undefined {
  const spec = getOpenCodeGoModelSpec(wireModelId);
  if (spec) {
    // OpenCode Go honors explicit `reasoning_effort: "none"` (0 reasoning tokens)
    // whenever `capabilities.reasoning.toggle` is true or `"none"` is in `efforts`.
    // Leaving `reasoning_effort` unset or falling back to `"low"`/`"max"` keeps thinking ON.
    if (level === "none") {
      if (spec.toggleReasoning || spec.efforts?.includes("none")) {
        return "none";
      }
    }
    if (!spec.efforts || spec.efforts.length === 0) {
      return undefined;
    }
    const allowed = spec.efforts;
    const preferenceOrders: Record<AiThinkingLevel, readonly string[]> = {
      none: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
      low: ["low", "minimal", "none", "medium", "high", "xhigh", "max"],
      medium: ["medium", "low", "high", "minimal", "xhigh", "max", "none"],
      high: ["high", "xhigh", "max", "medium", "low", "minimal", "none"],
      xhigh: ["max", "xhigh", "high", "medium", "low", "minimal", "none"]
    };
    for (const candidate of preferenceOrders[level]) {
      if (allowed.includes(candidate)) {
        return candidate;
      }
    }
    return allowed[0];
  }

  // Unknown future model ID fallback heuristics:
  if (level === "none") {
    return "none";
  }
  const id = wireModelId.toLowerCase();
  if (id.startsWith("mimo-") || id.startsWith("step-") || id.startsWith("longcat-")) {
    return undefined;
  }
  if (id.startsWith("glm-5") || id.startsWith("deepseek-v4.1") || id.startsWith("kimi-k3.1")) {
    if (level === "xhigh") return "max";
    if (level === "high") return "high";
    return "low";
  }
  if (id === "kimi-k3") {
    return "max";
  }
  if (id.startsWith("hy4")) {
    return "high";
  }
  if (level === "xhigh") {
    return "high";
  }
  return level;
}
