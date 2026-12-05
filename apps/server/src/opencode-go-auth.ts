import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { getErrorMessage, type AiThinkingLevel } from "@blog-system/content-core";

import { ApiError } from "./errors.js";

/**
 * OpenCode Go Subscription OAuth 2.0 Device Authorization (RFC 8628) + Model Discovery.
 *
 * OpenCode 2.0 authenticates Go subscriptions exclusively through browser-linked
 * OAuth device grants against OpenCode Console (`https://opencode.ai/console`) —
 * never via static API keys.
 */

export const OPENCODE_ORIGIN = "https://opencode.ai";
export const DEFAULT_OPENCODE_CONSOLE_SERVER = `${OPENCODE_ORIGIN}/console`;
export const CONSOLE_ALIAS_HOST = "console.opencode.ai";
export const OPENCODE_CLIENT_ID = "opencode-cli";
export const OPENCODE_CLIENT_HEADER = "blog-system-workbench";
export const OPENCODE_INFERENCE_BASE = `${OPENCODE_ORIGIN}/inference`;
export const OPENCODE_GO_CATALOG_BASE = `${OPENCODE_INFERENCE_BASE}/go/v1`;
export const DEFAULT_OPENCODE_GO_BASE_URL = `${OPENCODE_INFERENCE_BASE}/go/openai/v1`;

const OPENCODE_OAUTH_FILE = "opencode-go-oauth.local.json";
const TOKEN_REFRESH_SKEW_MS = 5 * 60_000;

export interface OpenCodeGoOrg {
  id: string;
  name: string;
}

export interface OpenCodeGoSession {
  server: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  accountId: string;
  email: string;
  orgs: OpenCodeGoOrg[];
  orgId?: string;
  orgName?: string;
  scopedOrgId?: string;
  source: "workbench" | "local-cli";
}

export interface OpenCodeGoPendingDeviceAuth {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  expiresAt: number;
  intervalMs: number;
  server: string;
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
  pending?: {
    userCode: string;
    verificationUrl: string;
    expiresAt: number;
    intervalSeconds: number;
  };
}

export interface OpenCodeGoModelDescriptor {
  id: string;
  name: string;
  reasoning: boolean;
  efforts?: string[];
}

export const GO_FALLBACK_MODELS: readonly OpenCodeGoModelDescriptor[] = [
  { id: "glm-5.3-flash", name: "GLM-5.3 Flash", reasoning: true, efforts: ["low", "high", "max"] },
  { id: "glm-5.3", name: "GLM-5.3", reasoning: true, efforts: ["low", "high", "max"] },
  { id: "glm-5.1", name: "GLM-5.1", reasoning: true, efforts: ["low", "high", "max"] },
  { id: "glm-5", name: "GLM-5", reasoning: true, efforts: ["low", "high", "max"] },
  { id: "kimi-k3", name: "Kimi K3", reasoning: true },
  { id: "kimi-k2.7-code", name: "Kimi K2.7 Code", reasoning: true },
  { id: "kimi-k2.6", name: "Kimi K2.6", reasoning: true },
  { id: "kimi-k2.5", name: "Kimi K2.5", reasoning: true },
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", reasoning: true, efforts: ["low", "high", "max"] },
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", reasoning: true },
  { id: "minimax-m3.1-flash-free", name: "MiniMax M3.1 Flash", reasoning: true },
  { id: "minimax-m3", name: "MiniMax M3", reasoning: true },
  { id: "minimax-m2.7", name: "MiniMax M2.7", reasoning: true },
  { id: "minimax-m2.5", name: "MiniMax M2.5", reasoning: true },
  { id: "qwen3.8-flash", name: "Qwen 3.8 Flash", reasoning: true },
  { id: "qwen3.8-max", name: "Qwen 3.8 Max", reasoning: true },
  { id: "qwen3.6-plus", name: "Qwen 3.6 Plus", reasoning: true },
  { id: "mimo-v2.6-flash", name: "MiMo V2.6 Flash", reasoning: true, efforts: ["none", "low", "high"] },
  { id: "mimo-v2.6-pro", name: "MiMo V2.6 Pro", reasoning: true, efforts: ["none", "low", "high"] },
  { id: "gpt-5.6-luna", name: "GPT-5.6 Luna", reasoning: true },
  { id: "grok-4.7", name: "Grok 4.7", reasoning: true, efforts: ["low", "medium", "high", "xhigh"] },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", reasoning: true }
];

const pendingGrantsByConfigRoot = new Map<string, OpenCodeGoPendingDeviceAuth>();
const refreshInFlightByConfigRoot = new Map<string, Promise<OpenCodeGoSession>>();

export function resetOpenCodeGoPendingGrantsForTests(): void {
  pendingGrantsByConfigRoot.clear();
  refreshInFlightByConfigRoot.clear();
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
      orgs.push({ id, name });
    }
  }
  orgs.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return orgs;
}

function getWorkbenchOAuthFilePath(configRoot: string): string {
  return path.join(configRoot, OPENCODE_OAUTH_FILE);
}

function getCandidateLocalCliAuthPaths(): string[] {
  const explicit = process.env.OPENCODE_AUTH_FILE?.trim();
  if (explicit) {
    return [explicit];
  }
  // When running isolated tests without an explicit OPENCODE_AUTH_FILE override,
  // avoid leaking host developer credentials into unit test assertions.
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
    const refreshToken = stringField(parsed, "refreshToken");
    if (!accessToken || !refreshToken) {
      return null;
    }
    return {
      server: stringField(parsed, "server") ?? resolveConsoleServer(),
      accessToken,
      refreshToken,
      expiresAt: positiveNumber(parsed, "expiresAt", Date.now() + 3600_000),
      accountId: stringField(parsed, "accountId") ?? "",
      email: stringField(parsed, "email") ?? "",
      orgs: normalizeOrgs(parsed.orgs),
      ...(stringField(parsed, "orgId") ? { orgId: stringField(parsed, "orgId") } : {}),
      ...(stringField(parsed, "orgName") ? { orgName: stringField(parsed, "orgName") } : {}),
      ...(stringField(parsed, "scopedOrgId") ? { scopedOrgId: stringField(parsed, "scopedOrgId") } : {}),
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

async function readLocalCliOAuthSession(): Promise<OpenCodeGoSession | null> {
  const providerKeys = [
    "opencode-go-console",
    "opencode-go",
    "opencode-console",
    "opencode"
  ] as const;

  for (const candidatePath of getCandidateLocalCliAuthPaths()) {
    try {
      const raw = await fs.readFile(candidatePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!isObject(parsed)) {
        continue;
      }
      for (const key of providerKeys) {
        const entry = parsed[key];
        if (!isObject(entry) || entry.type !== "oauth") {
          continue;
        }
        const accessToken = stringField(entry, "access") ?? stringField(entry, "accessToken");
        const refreshToken = stringField(entry, "refresh") ?? stringField(entry, "refreshToken");
        if (!accessToken || !refreshToken) {
          continue;
        }
        const env = isObject(entry.env) ? entry.env : {};
        let orgs: OpenCodeGoOrg[] = [];
        const rawOrgs = stringField(env, "OPENCODE_CONSOLE_ORGS");
        if (rawOrgs) {
          try {
            orgs = normalizeOrgs(JSON.parse(rawOrgs));
          } catch {
            orgs = [];
          }
        }
        return {
          server: stringField(env, "OPENCODE_CONSOLE_SERVER") ?? resolveConsoleServer(),
          accessToken,
          refreshToken,
          expiresAt: positiveNumber(entry, "expires", Date.now() + 3600_000),
          accountId: stringField(env, "OPENCODE_CONSOLE_ACCOUNT_ID") ?? "",
          email: stringField(env, "OPENCODE_CONSOLE_EMAIL") ?? "",
          orgs,
          ...(stringField(env, "OPENCODE_CONSOLE_ORG_ID")
            ? { orgId: stringField(env, "OPENCODE_CONSOLE_ORG_ID") }
            : {}),
          ...(stringField(env, "OPENCODE_CONSOLE_ORG_NAME")
            ? { orgName: stringField(env, "OPENCODE_CONSOLE_ORG_NAME") }
            : {}),
          ...(stringField(env, "OPENCODE_CONSOLE_SCOPED_ORG_ID")
            ? { scopedOrgId: stringField(env, "OPENCODE_CONSOLE_SCOPED_ORG_ID") }
            : {}),
          source: "local-cli"
        };
      }
    } catch {
      continue;
    }
  }
  return null;
}

async function loadAnyOpenCodeGoSession(configRoot: string): Promise<OpenCodeGoSession | null> {
  return (await readWorkbenchOAuthSession(configRoot)) ?? (await readLocalCliOAuthSession());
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
  pending?: OpenCodeGoPendingDeviceAuth
): OpenCodeGoAuthStatus {
  const activePending = toPendingSummary(pending);
  if (!session) {
    return {
      connected: false,
      orgs: [],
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
    ...(activePending ? { pending: activePending } : {})
  };
}

export async function getOpenCodeGoAuthStatus(configRoot: string): Promise<OpenCodeGoAuthStatus> {
  const pending = pendingGrantsByConfigRoot.get(configRoot);
  if (pending && pending.expiresAt <= Date.now()) {
    pendingGrantsByConfigRoot.delete(configRoot);
  }
  const session = await loadAnyOpenCodeGoSession(configRoot);
  return toAuthStatus(session, pendingGrantsByConfigRoot.get(configRoot));
}

export async function startOpenCodeGoDeviceAuth(configRoot: string): Promise<OpenCodeGoAuthStatus> {
  const server = resolveConsoleServer();
  let response: Response;
  try {
    response = await fetch(`${server}/auth/device/code`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        client_id: OPENCODE_CLIENT_ID,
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
    server
  };

  pendingGrantsByConfigRoot.set(configRoot, pending);
  const existingSession = await loadAnyOpenCodeGoSession(configRoot);
  return toAuthStatus(existingSession, pending);
}

async function fetchOptionalJson(url: string, accessToken: string): Promise<unknown> {
  try {
    const response = await fetch(url, {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`
      }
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
    throw new ApiError(400, "当前没有进行中的浏览器授权请求，请点击「在浏览器中关联 OpenCode Go」。");
  }

  if (Date.now() >= pending.expiresAt) {
    pendingGrantsByConfigRoot.delete(configRoot);
    throw new ApiError(400, "OpenCode Go 浏览器授权码已过期，请重新发起关联。");
  }

  let response: Response;
  try {
    response = await fetch(`${pending.server}/auth/device/token`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: pending.deviceCode,
        client_id: OPENCODE_CLIENT_ID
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
  const orgs = normalizeOrgs(orgsRaw);
  const grantedOrgId = stringField(record, "org_id");
  const scopedOrg = grantedOrgId
    ? orgs.find((item) => item.id === grantedOrgId) ?? { id: grantedOrgId, name: grantedOrgId }
    : undefined;
  const selectedOrg = scopedOrg ?? (orgs.length >= 1 ? orgs[0] : undefined);

  const session: OpenCodeGoSession = {
    server: pending.server,
    accessToken,
    refreshToken,
    expiresAt: Date.now() + positiveNumber(record, "expires_in", 3600) * 1000,
    accountId,
    email,
    orgs: scopedOrg && !orgs.some((item) => item.id === scopedOrg.id) ? [scopedOrg, ...orgs] : orgs,
    ...(selectedOrg ? { orgId: selectedOrg.id, orgName: selectedOrg.name } : {}),
    ...(scopedOrg ? { scopedOrgId: scopedOrg.id } : {}),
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
    throw new ApiError(400, "尚未关联 OpenCode Go 账号。");
  }
  if (session.scopedOrgId && session.scopedOrgId !== orgId) {
    throw new ApiError(400, "当前授权已在浏览器端绑定到固定工作区，如需切换工作区请重新关联登录。");
  }
  const matched = session.orgs.find((org) => org.id === orgId);
  if (!matched) {
    throw new ApiError(400, "未找到对应的 OpenCode 工作区。");
  }
  const updated: OpenCodeGoSession = {
    ...session,
    orgId: matched.id,
    orgName: matched.name,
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
  const fallbackCliSession = await readLocalCliOAuthSession();
  return toAuthStatus(fallbackCliSession);
}

async function refreshOpenCodeGoSession(
  configRoot: string,
  session: OpenCodeGoSession,
  signal?: AbortSignal
): Promise<OpenCodeGoSession> {
  const response = await fetch(`${stripTrailingSlash(session.server)}/auth/device/token`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      grant_type: "refresh_token",
      refresh_token: session.refreshToken,
      client_id: OPENCODE_CLIENT_ID
    }),
    signal
  });

  if (!response.ok) {
    throw new ApiError(
      401,
      `OpenCode Go 登录凭证已失效或过期 (HTTP ${response.status})，请在 AI 设置中重新点击浏览器关联登录。`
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
    source: "workbench"
  };

  await writeWorkbenchOAuthSession(configRoot, updated);
  return updated;
}

export async function ensureValidOpenCodeGoCredentials(
  configRoot: string,
  options?: { forceRefresh?: boolean; signal?: AbortSignal }
): Promise<{ accessToken: string; orgId?: string; server: string }> {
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
    throw new ApiError(
      401,
      "尚未关联 OpenCode Go 订阅账号，请在 AI 设置中点击「在浏览器中关联 OpenCode Go」完成登录（无需 API Key）。"
    );
  }

  const isFresh =
    !options?.forceRefresh && session.expiresAt > Date.now() + TOKEN_REFRESH_SKEW_MS;
  if (isFresh) {
    return {
      accessToken: session.accessToken,
      ...(session.orgId ? { orgId: session.orgId } : {}),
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
    server: refreshed.server
  };
}

export async function listOpenCodeGoModels(
  configRoot: string,
  options?: { signal?: AbortSignal }
): Promise<{ models: OpenCodeGoModelDescriptor[]; source: "live" | "fallback" }> {
  const session = await loadAnyOpenCodeGoSession(configRoot);
  let token: string | undefined;
  if (session) {
    try {
      const fresh = await ensureValidOpenCodeGoCredentials(configRoot, { signal: options?.signal });
      token = fresh.accessToken;
    } catch {
      token = session.accessToken;
    }
  }

  try {
    const response = await fetch(`${OPENCODE_GO_CATALOG_BASE}/models`, {
      headers: {
        Accept: "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      signal: options?.signal
    });
    if (!response.ok) {
      return { models: [...GO_FALLBACK_MODELS], source: "fallback" };
    }
    const payload = (await response.json()) as unknown;
    const rows = isObject(payload) && Array.isArray(payload.data) ? payload.data : [];
    const discovered: OpenCodeGoModelDescriptor[] = [];

    for (const item of rows) {
      const row = isObject(item) ? item : undefined;
      const id =
        typeof item === "string"
          ? item.trim()
          : stringField(row, "id") ?? "";
      if (!id || /^test(?:[-_.]|$)/i.test(id) || /^jev(?:-|$)/i.test(id)) {
        continue;
      }
      if (row?.disabled === true || row?.status === "deprecated") {
        continue;
      }
      const fallbackMeta = GO_FALLBACK_MODELS.find((entry) => entry.id === id);
      const capabilities = isObject(row?.capabilities) ? row.capabilities : undefined;
      const reasoningCap = isObject(capabilities?.reasoning) ? capabilities.reasoning : undefined;
      const rawEfforts = Array.isArray(reasoningCap?.effort)
        ? reasoningCap.effort.filter((v): v is string => typeof v === "string")
        : fallbackMeta?.efforts;

      discovered.push({
        id,
        name: stringField(row, "name") ?? fallbackMeta?.name ?? id,
        reasoning: typeof row?.reasoning === "boolean" ? row.reasoning : (fallbackMeta?.reasoning ?? true),
        ...(rawEfforts && rawEfforts.length > 0 ? { efforts: rawEfforts } : {})
      });
    }

    if (discovered.length > 0) {
      return { models: discovered, source: "live" };
    }
  } catch {
    // Offline or blocked; fall back to bundled Go subscription catalog.
  }

  return { models: [...GO_FALLBACK_MODELS], source: "fallback" };
}

export type OpenCodeGoGatewayProtocol =
  | "openai-chat"
  | "openai-responses"
  | "anthropic-messages";

/**
 * Resolves an OpenCode Go model ID and configured `baseUrl` to the exact gateway
 * URL and wire protocol used by OpenCode 2.0 (`/inference/go/openai/v1` vs
 * `/inference/go/anthropic/v1`). Custom third-party proxy URLs outside `opencode.ai`
 * preserve their configured origin/path.
 */
export function resolveOpenCodeGoGatewayTarget(
  configuredBaseUrl: string,
  rawModelId: string
): {
  protocol: OpenCodeGoGatewayProtocol;
  url: string;
  wireModelId: string;
} {
  const wireModelId = rawModelId.trim().replace(/^opencode[-_]go(?:-console)?\//i, "");
  const trimmedBase = stripTrailingSlash(configuredBaseUrl.trim() || DEFAULT_OPENCODE_GO_BASE_URL);

  let parsedUrl: URL | null = null;
  try {
    parsedUrl = new URL(trimmedBase);
  } catch {
    parsedUrl = null;
  }

  const isOfficialOpenCodeOrigin = parsedUrl?.origin === OPENCODE_ORIGIN;

  if (isOfficialOpenCodeOrigin) {
    // Route model families to their native OpenCode Go inference protocol:
    // - gpt-*, grok-*, muse-spark-* -> /inference/go/openai/v1/responses
    // - claude-*, qwen* -> /inference/go/anthropic/v1/messages
    // - minimax-*, glm-*, kimi-*, deepseek-*, mimo-*, hy*, etc. -> /inference/go/openai/v1/chat/completions
    if (/^(?:gpt-|grok(?:-|$)|muse-spark-)/i.test(wireModelId)) {
      return {
        protocol: "openai-responses",
        url: `${OPENCODE_INFERENCE_BASE}/go/openai/v1/responses`,
        wireModelId
      };
    }
    if (/^(?:claude-|qwen)/i.test(wireModelId)) {
      return {
        protocol: "anthropic-messages",
        url: `${OPENCODE_INFERENCE_BASE}/go/anthropic/v1/messages`,
        wireModelId
      };
    }
    return {
      protocol: "openai-chat",
      url: `${OPENCODE_INFERENCE_BASE}/go/openai/v1/chat/completions`,
      wireModelId
    };
  }

  // Custom/self-hosted gateway URL: infer protocol from suffix.
  if (trimmedBase.endsWith("/messages")) {
    return { protocol: "anthropic-messages", url: trimmedBase, wireModelId };
  }
  if (trimmedBase.endsWith("/responses")) {
    return { protocol: "openai-responses", url: trimmedBase, wireModelId };
  }
  const chatUrl = trimmedBase.endsWith("/chat/completions")
    ? trimmedBase
    : `${trimmedBase}/chat/completions`;
  return { protocol: "openai-chat", url: chatUrl, wireModelId };
}

/**
 * Maps our 5-tier `AiThinkingLevel` (`none | low | medium | high | xhigh`) onto
 * the exact `reasoning_effort` string accepted by each OpenCode Go model family,
 * avoiding HTTP 400 errors on thinking-only models (e.g. `glm-5*` accepts `low|high|max`)
 * or models without `medium` (`mimo-*` accepts `none|low|high`).
 */
export function mapThinkingLevelForOpenCodeGoModel(
  wireModelId: string,
  level: AiThinkingLevel
): string | undefined {
  const id = wireModelId.toLowerCase();

  // GLM-5 / GLM-5.1 / GLM-5.2 / GLM-5.3 on OpenCode Go are thinking-only (`low | high | max`).
  if (id.startsWith("glm-5")) {
    switch (level) {
      case "none":
      case "low":
      case "medium":
        return "low";
      case "high":
        return "high";
      case "xhigh":
        return "max";
    }
  }

  // DeepSeek V4.1 Flash / Omen Alpha (`low | high | max` when effort is set; omit for `none` if toggle-capable).
  if (id.startsWith("deepseek-flash") || id.startsWith("deepseek-v4.1-flash") || id.startsWith("omen-")) {
    switch (level) {
      case "none":
        return id.startsWith("omen-") ? "none" : "low";
      case "low":
      case "medium":
        return "low";
      case "high":
        return "high";
      case "xhigh":
        return "max";
    }
  }

  // MiMo V2 family (`none | low | high` — `medium` is rejected upstream).
  if (id.startsWith("mimo-") || id.startsWith("hy3")) {
    switch (level) {
      case "none":
        return "none";
      case "low":
      case "medium":
        return "low";
      case "high":
      case "xhigh":
        return "high";
    }
  }

  // Grok 4.6/4.7 (`low | medium | high | xhigh`).
  if (id.startsWith("grok-")) {
    return level === "none" ? "low" : level;
  }

  // General OpenCode Go models: map xhigh -> high for standard OpenAI-compatible backends.
  if (level === "xhigh") {
    return "high";
  }
  return level;
}
