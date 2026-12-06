import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  getErrorMessage,
  type AiCompletionConfig,
  type AiCompletionProvider,
  type AiOpenAiWireFormat,
  type AiThinkingLevel
} from "@blog-system/content-core";

import {
  api,
  type AcpStatusPayload,
  type AiCompletionConfigPayload,
  type AiConnectionTestPayload,
  type OpenCodeGoAuthStatus,
  type OpenCodeGoModelItem
} from "../api";
import { applyAiCompletionPayload } from "../ai-inline-completion";

interface AiSettingsDialogProps {
  initialPayload: AiCompletionConfigPayload | null;
  onClose: () => void;
  onOpenJsonConfig: () => void;
  onSaved: (payload: AiCompletionConfigPayload) => void;
}

const DEFAULT_OPENCODE_GO_URL = "https://opencode.ai/inference/go/openai/v1";

const PROVIDER_PRESETS: Array<{
  id: AiCompletionProvider;
  title: string;
  badge: string;
  subtitle: string;
  defaultBaseUrl: string;
  placeholderModel: string;
}> = [
  {
    id: "opencode-go",
    title: "OpenCode Go Subscription",
    badge: "Go 订阅 OAuth",
    subtitle: "浏览器关联 OpenCode Go 订阅工作区（自动鉴别 Personal 按量账号与 Go 订阅，无需 API Key）",
    defaultBaseUrl: DEFAULT_OPENCODE_GO_URL,
    placeholderModel: "glm-5.3-flash"
  },
  {
    id: "openai",
    title: "OpenAI Completion",
    badge: "Compatible API",
    subtitle: "支持 OpenAI / DeepSeek / vLLM / OpenRouter（Chat、Completions 或 Responses 协议）",
    defaultBaseUrl: "https://api.openai.com/v1",
    placeholderModel: "gpt-5-mini"
  },
  {
    id: "antigravity-acp",
    title: "Antigravity ACP",
    badge: "Google OAuth",
    subtitle: "连接本地 Antigravity CLI（自动兼容 1.5+ 原生 ACP 与 1.4 无头模式，无需 API Key）",
    defaultBaseUrl: "acp://agy",
    placeholderModel: ""
  }
];

const THINKING_LEVEL_OPTIONS: Array<{
  value: AiThinkingLevel;
  label: string;
  shortLabel: string;
}> = [
  { value: "none", label: "关闭 (None)", shortLabel: "None" },
  { value: "low", label: "低 (Low)", shortLabel: "Low" },
  { value: "medium", label: "中 (Medium)", shortLabel: "Med" },
  { value: "high", label: "高 (High)", shortLabel: "High" },
  { value: "xhigh", label: "极高 (Max)", shortLabel: "Max" }
];

export function AiSettingsDialog({
  initialPayload,
  onClose,
  onOpenJsonConfig,
  onSaved
}: AiSettingsDialogProps) {
  const [loading, setLoading] = useState(!initialPayload);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [infoNotice, setInfoNotice] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<AiConnectionTestPayload | null>(null);

  const [enabled, setEnabled] = useState(initialPayload?.value.enabled ?? false);
  const [provider, setProvider] = useState<AiCompletionProvider>(
    initialPayload?.value.provider ?? "opencode-go"
  );
  const [wireFormat, setWireFormat] = useState<AiOpenAiWireFormat>(
    initialPayload?.value.wireFormat ?? "chat"
  );
  const [inlineCompletion, setInlineCompletion] = useState(
    initialPayload?.value.inlineCompletion !== false
  );
  const [autoProofread, setAutoProofread] = useState(
    initialPayload?.value.autoProofread !== false
  );
  const [baseUrl, setBaseUrl] = useState(
    initialPayload?.value.baseUrl ?? DEFAULT_OPENCODE_GO_URL
  );
  const [model, setModel] = useState(initialPayload?.value.model ?? "glm-5.3-flash");
  const [apiKey, setApiKey] = useState(initialPayload?.value.apiKey ?? "");
  const [acpCommand, setAcpCommand] = useState(initialPayload?.value.acpCommand ?? "agy");
  const [acpArgsText, setAcpArgsText] = useState(
    (initialPayload?.value.acpArgs ?? ["acp"]).join(" ")
  );
  const [maxTokens, setMaxTokens] = useState(String(initialPayload?.value.maxTokens ?? 160));
  const [completionThinkingLevel, setCompletionThinkingLevel] = useState<AiThinkingLevel>(
    initialPayload?.value.completionThinkingLevel ?? "none"
  );
  const [proofreadThinkingLevel, setProofreadThinkingLevel] = useState<AiThinkingLevel>(
    initialPayload?.value.proofreadThinkingLevel ?? "medium"
  );

  // OpenCode Go OAuth state
  const [goAuth, setGoAuth] = useState<OpenCodeGoAuthStatus | null>(null);
  const [goAuthBusy, setGoAuthBusy] = useState(false);
  const [goModels, setGoModels] = useState<OpenCodeGoModelItem[]>([]);
  const [copiedCode, setCopiedCode] = useState(false);

  // Antigravity ACP / CLI discovery state
  const [acpStatus, setAcpStatus] = useState<AcpStatusPayload | null>(null);
  const [acpBusy, setAcpBusy] = useState(false);
  const [acpUpgrading, setAcpUpgrading] = useState(false);
  const [selectedAcpAuthMethod, setSelectedAcpAuthMethod] = useState("oauth-personal");

  const pollTimerRef = useRef<number | null>(null);

  const parsedAcpArgs = useMemo(
    () =>
      acpArgsText
        .split(/\s+/)
        .map((token) => token.trim())
        .filter((token) => token.length > 0),
    [acpArgsText]
  );

  useEffect(() => {
    if (initialPayload) {
      return;
    }
    let cancelled = false;
    api
      .getAiCompletionConfig()
      .then((payload) => {
        if (cancelled) {
          return;
        }
        setEnabled(payload.value.enabled);
        setProvider(payload.value.provider ?? "opencode-go");
        setWireFormat(payload.value.wireFormat ?? "chat");
        setInlineCompletion(payload.value.inlineCompletion !== false);
        setAutoProofread(payload.value.autoProofread !== false);
        setBaseUrl(payload.value.baseUrl);
        setModel(payload.value.model);
        setApiKey(payload.value.apiKey ?? "");
        setAcpCommand(payload.value.acpCommand ?? "agy");
        setAcpArgsText((payload.value.acpArgs ?? ["acp"]).join(" "));
        setMaxTokens(String(payload.value.maxTokens ?? 160));
        setCompletionThinkingLevel(payload.value.completionThinkingLevel ?? "none");
        setProofreadThinkingLevel(payload.value.proofreadThinkingLevel ?? "medium");
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(getErrorMessage(err));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [initialPayload]);

  const applyAcpStatusPayload = useCallback((status: AcpStatusPayload) => {
    setAcpStatus(status);
    if (status.authMethods.length > 0) {
      const preferred =
        status.authMethods.find((m) => m.id === "oauth-personal")?.id ??
        status.authMethods[0].id;
      setSelectedAcpAuthMethod(preferred);
    }
    if (status.currentModel) {
      setModel((prev) => prev.trim() || status.currentModel || "");
    }
  }, []);

  useEffect(() => {
    if (loading) {
      return;
    }
    let cancelled = false;

    if (provider === "opencode-go") {
      Promise.all([api.getOpenCodeGoAuthStatus(), api.listOpenCodeGoModels()])
        .then(([status, catalog]) => {
          if (cancelled) {
            return;
          }
          setGoAuth(
            catalog.subscriptionStatus && !status.subscriptionStatus
              ? { ...status, subscriptionStatus: catalog.subscriptionStatus }
              : status
          );
          setGoModels(catalog.models);
          setModel((prev) => prev.trim() || catalog.models[0]?.id || "glm-5.3-flash");
        })
        .catch((err: unknown) => {
          if (!cancelled) {
            setError(getErrorMessage(err));
          }
        });
    } else if (provider === "antigravity-acp") {
      api
        .getAntigravityAcpStatus({
          acpCommand: acpCommand.trim() || "agy",
          acpArgs: parsedAcpArgs.length > 0 ? parsedAcpArgs : ["acp"]
        })
        .then((status) => {
          if (!cancelled) {
            applyAcpStatusPayload(status);
          }
        })
        .catch((err: unknown) => {
          if (!cancelled) {
            setError(getErrorMessage(err));
          }
        });
    }

    return () => {
      cancelled = true;
    };
  }, [acpCommand, applyAcpStatusPayload, loading, parsedAcpArgs, provider]);

  // Automatic background polling while waiting for user to approve OpenCode Go in browser.
  useEffect(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    const pending = goAuth?.pending;
    if (provider !== "opencode-go" || !pending) {
      return;
    }

    let cancelled = false;
    const intervalMs = Math.max(2000, pending.intervalSeconds * 1000);

    const tick = async () => {
      try {
        const result = await api.pollOpenCodeGoAuth();
        if (cancelled) {
          return;
        }
        setGoAuth(result.auth);
        if (result.state === "connected") {
          if (result.auth.subscriptionStatus !== "personal-only") {
            setEnabled(true);
          }
          const catalog = await api.listOpenCodeGoModels();
          if (!cancelled) {
            setGoModels(catalog.models);
            setModel((prev) => prev.trim() || catalog.models[0]?.id || "glm-5.3-flash");
          }
          return;
        }
        pollTimerRef.current = window.setTimeout(() => void tick(), intervalMs);
      } catch (err) {
        if (!cancelled) {
          setError(getErrorMessage(err));
          setGoAuth((prev) => (prev ? { ...prev, pending: undefined } : prev));
        }
      }
    };

    pollTimerRef.current = window.setTimeout(() => void tick(), intervalMs);
    return () => {
      cancelled = true;
      if (pollTimerRef.current !== null) {
        window.clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [goAuth?.pending, provider]);

  const handleRefreshAcpStatus = async () => {
    setAcpBusy(true);
    setError(null);
    setInfoNotice(null);
    try {
      const status = await api.getAntigravityAcpStatus({
        acpCommand: acpCommand.trim() || "agy",
        acpArgs: parsedAcpArgs.length > 0 ? parsedAcpArgs : ["acp"]
      });
      applyAcpStatusPayload(status);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setAcpBusy(false);
    }
  };

  const handleSelectProvider = (nextProvider: AiCompletionProvider) => {
    setProvider(nextProvider);
    setTestResult(null);
    setError(null);
    setInfoNotice(null);
    const preset = PROVIDER_PRESETS.find((item) => item.id === nextProvider);
    if (!preset) {
      return;
    }
    if (
      !baseUrl.trim() ||
      baseUrl === "https://api.openai.com/v1" ||
      baseUrl === "https://opencode.ai/zen/go/v1" ||
      baseUrl === DEFAULT_OPENCODE_GO_URL ||
      baseUrl === "acp://agy"
    ) {
      setBaseUrl(preset.defaultBaseUrl);
    }
    if (nextProvider !== "antigravity-acp" && !model.trim() && preset.placeholderModel) {
      setModel(preset.placeholderModel);
    }
  };

  const handleStartOpenCodeGoAuth = async () => {
    setGoAuthBusy(true);
    setError(null);
    setInfoNotice(null);
    const popup = window.open("about:blank", "_blank");
    try {
      const status = await api.startOpenCodeGoAuth();
      setGoAuth(status);
      const url = status.pending?.verificationUrl;
      if (url) {
        if (popup && !popup.closed) {
          popup.location.href = url;
        } else {
          window.open(url, "_blank", "noopener,noreferrer");
        }
      } else if (popup && !popup.closed) {
        popup.close();
      }
    } catch (err) {
      if (popup && !popup.closed) {
        popup.close();
      }
      setError(getErrorMessage(err));
    } finally {
      setGoAuthBusy(false);
    }
  };

  const handleLogoutOpenCodeGo = async () => {
    setGoAuthBusy(true);
    setError(null);
    setInfoNotice(null);
    try {
      const status = await api.logoutOpenCodeGoAuth();
      setGoAuth(status);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setGoAuthBusy(false);
    }
  };

  const handleSelectOpenCodeOrg = async (orgId: string) => {
    setGoAuthBusy(true);
    setError(null);
    setInfoNotice(null);
    try {
      const status = await api.selectOpenCodeGoOrg(orgId);
      setGoAuth(status);
      const catalog = await api.listOpenCodeGoModels();
      setGoModels(catalog.models);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setGoAuthBusy(false);
    }
  };

  const handleLoginAntigravityAcp = async () => {
    setAcpBusy(true);
    setError(null);
    setInfoNotice(null);
    try {
      const result = await api.loginAntigravityAcp({
        methodId: selectedAcpAuthMethod,
        acpCommand: acpCommand.trim() || "agy",
        acpArgs: parsedAcpArgs.length > 0 ? parsedAcpArgs : ["acp"]
      });
      applyAcpStatusPayload(result.status);
      if (result.authUrl) {
        window.open(result.authUrl, "_blank", "noopener,noreferrer");
      }
      if (result.authenticated) {
        setEnabled(true);
      }
      if (result.message) {
        setInfoNotice(result.message);
      }
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setAcpBusy(false);
    }
  };

  const handleUpgradeAntigravityCli = async () => {
    setAcpUpgrading(true);
    setError(null);
    setInfoNotice(null);
    try {
      const result = await api.upgradeAntigravityAcp({
        acpCommand: acpCommand.trim() || "agy",
        acpArgs: parsedAcpArgs.length > 0 ? parsedAcpArgs : ["acp"]
      });
      applyAcpStatusPayload(result.status);
      setInfoNotice(result.message);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setAcpUpgrading(false);
    }
  };

  const buildSerializedConfig = (): string => {
    const parsedMaxTokens = Math.max(16, Math.min(4096, Number.parseInt(maxTokens, 10) || 160));
    const resolvedBaseUrl =
      baseUrl.trim() ||
      (provider === "opencode-go"
        ? DEFAULT_OPENCODE_GO_URL
        : provider === "antigravity-acp"
          ? "acp://agy"
          : "https://api.openai.com/v1");

    const nextConfig: AiCompletionConfig = {
      enabled,
      provider,
      ...(provider === "openai" ? { wireFormat } : {}),
      inlineCompletion,
      autoProofread,
      baseUrl: resolvedBaseUrl,
      model: model.trim(),
      ...(provider === "openai" && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      acpCommand: acpCommand.trim() || "agy",
      acpArgs: parsedAcpArgs.length > 0 ? parsedAcpArgs : ["acp"],
      maxTokens: parsedMaxTokens,
      completionThinkingLevel,
      proofreadThinkingLevel
    };
    return `${JSON.stringify(nextConfig, null, 2)}\n`;
  };

  const handleTestConnection = async () => {
    setTesting(true);
    setError(null);
    setInfoNotice(null);
    setTestResult(null);
    try {
      const raw = buildSerializedConfig();
      const result = await api.testAiConnection(raw);
      setTestResult(result);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      const raw = buildSerializedConfig();
      const saved = await api.saveAiCompletionConfig(raw);
      applyAiCompletionPayload(saved);
      onSaved(saved);
      onClose();
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const activePreset = PROVIDER_PRESETS.find((item) => item.id === provider);

  const renderGoBadge = () => {
    if (!goAuth?.connected) {
      return <span className="status-badge draft">未关联 Go 订阅</span>;
    }
    if (goAuth.subscriptionStatus === "personal-only") {
      return <span className="status-badge working">仅 Personal（无 Go 订阅）</span>;
    }
    if (goAuth.subscriptionStatus === "go-active") {
      return <span className="status-badge published">Go 订阅已激活</span>;
    }
    return (
      <span className="status-badge published">
        {goAuth.source === "local-cli" ? "已复用本机 Go 凭证" : "已关联账号"}
      </span>
    );
  };

  const renderAcpBadge = () => {
    if (acpBusy || acpUpgrading) {
      return <span className="status-badge working">{acpUpgrading ? "升级中…" : "检测中…"}</span>;
    }
    if (!acpStatus?.installed) {
      return <span className="status-badge draft">未检测到 CLI</span>;
    }
    if (!acpStatus.authenticated) {
      return <span className="status-badge working">待 Google 登录</span>;
    }
    if (acpStatus.runtimeMode === "cli-print") {
      return <span className="status-badge published">已就绪 · --print 兼容模式</span>;
    }
    return <span className="status-badge published">Google OAuth · 原生 ACP</span>;
  };

  return (
    <div
      className="dialog-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="dialog-card ai-settings-dialog" role="dialog" aria-modal="true">
        <div className="ai-settings-header">
          <div>
            <p className="title-overline">Tokyo Night · AI Copilot & Proofreader</p>
            <h2>AI 智能写作与审查设置</h2>
          </div>
          <button
            className="action-button ghost"
            onClick={() => {
              onClose();
              onOpenJsonConfig();
            }}
            type="button"
          >
            打开 JSON 配置
          </button>
        </div>

        {loading ? (
          <p className="body-muted">正在加载 AI 配置…</p>
        ) : (
          <>
            <div className="ai-toggle-strip">
              <label className="m3-switch-card">
                <div>
                  <strong>启用 AI 助手</strong>
                  <span>开启编辑器全局 AI 能力连接</span>
                </div>
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                />
              </label>

              <label className="m3-switch-card">
                <div>
                  <strong>行内 Tab 补全</strong>
                  <span>VS Code 风格幽灵文本（Tab 采纳 / Alt+\ 手动触发）</span>
                </div>
                <input
                  type="checkbox"
                  checked={inlineCompletion}
                  onChange={(e) => setInlineCompletion(e.target.checked)}
                />
              </label>

              <label className="m3-switch-card">
                <div>
                  <strong>段落自动纠错</strong>
                  <span>写完一段自动审查，右侧悬浮 Fix / Ignore 与悬浮预览</span>
                </div>
                <input
                  type="checkbox"
                  checked={autoProofread}
                  onChange={(e) => setAutoProofread(e.target.checked)}
                />
              </label>
            </div>

            <div className="ai-provider-grid">
              {PROVIDER_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className={`ai-provider-card ${provider === preset.id ? "is-selected" : ""}`}
                  onClick={() => handleSelectProvider(preset.id)}
                >
                  <div className="ai-provider-card__top">
                    <strong>{preset.title}</strong>
                    <span className="status-badge draft">{preset.badge}</span>
                  </div>
                  <p>{preset.subtitle}</p>
                </button>
              ))}
            </div>

            <div className="ai-settings-fields">
              {provider === "opencode-go" ? (
                <div className="ai-provider-panel">
                  <div className="ai-oauth-card">
                    <div className="ai-oauth-card__header">
                      <div>
                        <strong>OpenCode Go 订阅浏览器关联（严格区分 Go 订阅与 Personal）</strong>
                        <p>
                          无需 API Key。注意：<strong>OpenCode Personal</strong>（个人按量/免费账号 <code>opencode</code>）与{" "}
                          <strong>OpenCode Go 订阅</strong>（包月订阅 <code>opencode-go</code>）并非同一服务，授权时请选择已开通 Go / Go Plus / Go Teams 订阅的工作区。
                        </p>
                      </div>
                      {renderGoBadge()}
                    </div>

                    {goAuth?.statusMessage ? (
                      <p
                        className={
                          goAuth.subscriptionStatus === "personal-only"
                            ? "error-text"
                            : "ai-oauth-hint"
                        }
                      >
                        {goAuth.statusMessage}
                      </p>
                    ) : null}

                    {goAuth?.usage ? (
                      <p className="ai-oauth-hint">
                        订阅额度已用：
                        {goAuth.usage.rolling ? ` 5h 窗口 ${goAuth.usage.rolling.percent}%` : ""}
                        {goAuth.usage.weekly ? ` · 本周 ${goAuth.usage.weekly.percent}%` : ""}
                        {goAuth.usage.monthly ? ` · 本月 ${goAuth.usage.monthly.percent}%` : ""}
                      </p>
                    ) : null}

                    {goAuth?.connected ? (
                      <div className="ai-oauth-meta-row">
                        <div className="ai-oauth-account-info">
                          {goAuth.email ? (
                            <span>
                              账号：<strong>{goAuth.email}</strong>
                            </span>
                          ) : null}
                          {goAuth.orgName || goAuth.orgId ? (
                            <span>
                              当前工作区：<strong>{goAuth.orgName ?? goAuth.orgId}</strong>
                            </span>
                          ) : null}
                        </div>
                        <div className="ai-oauth-actions">
                          {goAuth.orgs.length > 1 && !goAuth.scopedOrgId ? (
                            <select
                              aria-label="选择 OpenCode 工作区"
                              value={goAuth.orgId ?? ""}
                              onChange={(e) => void handleSelectOpenCodeOrg(e.target.value)}
                              disabled={goAuthBusy}
                            >
                              {goAuth.orgs.map((org) => (
                                <option key={org.id} value={org.id}>
                                  {org.name}
                                  {org.hasGoSubscription === true
                                    ? " [Go 订阅已开通]"
                                    : org.hasGoSubscription === false
                                      ? " [仅 Personal · 无 Go 订阅]"
                                      : ""}
                                </option>
                              ))}
                            </select>
                          ) : null}
                          <button
                            className="action-button ghost"
                            type="button"
                            disabled={goAuthBusy}
                            onClick={() => void handleStartOpenCodeGoAuth()}
                          >
                            重新选择订阅工作区
                          </button>
                          {goAuth.source === "workbench" ? (
                            <button
                              className="action-button ghost"
                              type="button"
                              disabled={goAuthBusy}
                              onClick={() => void handleLogoutOpenCodeGo()}
                            >
                              断开关联
                            </button>
                          ) : null}
                        </div>
                      </div>
                    ) : (
                      <div className="ai-oauth-actions">
                        <button
                          className="action-button primary"
                          type="button"
                          disabled={goAuthBusy}
                          onClick={() => void handleStartOpenCodeGoAuth()}
                        >
                          {goAuthBusy ? "正在生成浏览器授权链接…" : "在浏览器中关联 OpenCode Go 订阅"}
                        </button>
                      </div>
                    )}

                    {goAuth?.pending ? (
                      <div className="ai-device-code-banner">
                        <div className="ai-device-code-banner__left">
                          <span>请在打开的浏览器窗口中选择开通了 Go 订阅的工作区并确认授权码：</span>
                          <div className="ai-device-code-row">
                            <code className="ai-user-code">{goAuth.pending.userCode}</code>
                            <button
                              type="button"
                              className="action-button ghost"
                              onClick={() => {
                                void navigator.clipboard
                                  ?.writeText(goAuth.pending?.userCode ?? "")
                                  .then(() => {
                                    setCopiedCode(true);
                                    window.setTimeout(() => setCopiedCode(false), 1600);
                                  });
                              }}
                            >
                              {copiedCode ? "已复制" : "复制验证码"}
                            </button>
                            <a
                              href={goAuth.pending.verificationUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="action-button accent"
                            >
                              重新打开授权页
                            </a>
                          </div>
                        </div>
                      </div>
                    ) : null}
                  </div>

                  <div className="ai-field-grid">
                    <label>
                      <span>Go 订阅可用模型（自动按模型匹配 Chat / Responses / Anthropic / Gemini 协议与思考等级）</span>
                      <div className="ai-combo-row">
                        <select
                          aria-label="快速选择 OpenCode Go 模型"
                          value={goModels.some((m) => m.id === model) ? model : ""}
                          onChange={(e) => {
                            if (e.target.value) {
                              setModel(e.target.value);
                            }
                          }}
                        >
                          <option value="">-- 从 Go 订阅目录选择 ({goModels.length}) --</option>
                          {goModels.map((item) => (
                            <option key={item.id} value={item.id}>
                              {item.name} ({item.id})
                            </option>
                          ))}
                        </select>
                        <input
                          value={model}
                          onChange={(e) => setModel(e.target.value)}
                          placeholder="glm-5.3-flash"
                        />
                      </div>
                    </label>
                    <label>
                      <span>网关地址（默认官方 Go 网关，按模型自动路由子协议）</span>
                      <input
                        value={baseUrl}
                        onChange={(e) => setBaseUrl(e.target.value)}
                        placeholder={DEFAULT_OPENCODE_GO_URL}
                      />
                    </label>
                  </div>
                </div>
              ) : provider === "antigravity-acp" ? (
                <div className="ai-provider-panel">
                  <div className="ai-oauth-card">
                    <div className="ai-oauth-card__header">
                      <div>
                        <strong>Antigravity 本地进程与 Google OAuth 连接</strong>
                        <p>
                          无需 API Key。优先使用 <code>agy acp</code>（1.5+ 原生 JSON-RPC）；若检测到旧版 <code>agy 1.4.x</code>（无 <code>acp</code> 子命令）会自动无缝回退至 <code>agy --print</code> 无头模式。
                        </p>
                      </div>
                      {renderAcpBadge()}
                    </div>

                    {acpStatus?.message ? (
                      <p className="ai-oauth-hint">
                        {acpStatus.agentName
                          ? `${acpStatus.agentName}${acpStatus.agentVersion ? ` v${acpStatus.agentVersion}` : ""} · `
                          : ""}
                        {acpStatus.message}
                      </p>
                    ) : null}

                    <div className="ai-oauth-actions">
                      {acpStatus && acpStatus.authMethods.length > 1 ? (
                        <select
                          aria-label="选择 Antigravity 登录方式"
                          value={selectedAcpAuthMethod}
                          onChange={(e) => setSelectedAcpAuthMethod(e.target.value)}
                          disabled={acpBusy || acpUpgrading}
                        >
                          {acpStatus.authMethods.map((method) => (
                            <option key={method.id} value={method.id}>
                              {method.name}
                            </option>
                          ))}
                        </select>
                      ) : null}
                      {acpStatus?.runtimeMode !== "cli-print" || !acpStatus.authenticated ? (
                        <button
                          className="action-button primary"
                          type="button"
                          disabled={acpBusy || acpUpgrading}
                          onClick={() => void handleLoginAntigravityAcp()}
                        >
                          {acpBusy ? "正在唤起登录…" : "在浏览器中登录 Antigravity"}
                        </button>
                      ) : null}
                      {acpStatus?.supportsUpgrade ? (
                        <button
                          className="action-button accent"
                          type="button"
                          disabled={acpBusy || acpUpgrading}
                          onClick={() => void handleUpgradeAntigravityCli()}
                        >
                          {acpUpgrading ? "正在执行 agy update…" : "升级 CLI (agy update)"}
                        </button>
                      ) : null}
                      <button
                        className="action-button ghost"
                        type="button"
                        disabled={acpBusy || acpUpgrading}
                        onClick={() => void handleRefreshAcpStatus()}
                      >
                        刷新状态与模型
                      </button>
                    </div>
                  </div>

                  <div className="ai-field-grid">
                    <label>
                      <span>CLI 可执行命令（默认自动查找 agy / agy.exe）</span>
                      <input
                        value={acpCommand}
                        onChange={(e) => setAcpCommand(e.target.value)}
                        placeholder="agy"
                      />
                    </label>
                    <label>
                      <span>ACP 启动参数（1.4 旧版或 agy_acp_server 会自动适配）</span>
                      <input
                        value={acpArgsText}
                        onChange={(e) => setAcpArgsText(e.target.value)}
                        placeholder="acp"
                      />
                    </label>
                    <label className="ai-field-span-full">
                      <span>模型选择（留空则沿用 Antigravity 账号默认模型）</span>
                      {acpStatus && acpStatus.models.length > 0 ? (
                        <div className="ai-combo-row">
                          <select
                            aria-label="选择 Antigravity 可用模型"
                            value={acpStatus.models.some((m) => m.value === model) ? model : ""}
                            onChange={(e) => setModel(e.target.value)}
                          >
                            <option value="">-- 使用账号默认模型 --</option>
                            {acpStatus.models.map((item) => (
                              <option key={item.value} value={item.value}>
                                {item.name} ({item.value})
                              </option>
                            ))}
                          </select>
                          <input
                            value={model}
                            onChange={(e) => setModel(e.target.value)}
                            placeholder={acpStatus.currentModel ?? "留空使用默认模型"}
                          />
                        </div>
                      ) : (
                        <input
                          value={model}
                          onChange={(e) => setModel(e.target.value)}
                          placeholder="留空使用 Antigravity 账号默认模型"
                        />
                      )}
                    </label>
                  </div>
                </div>
              ) : (
                <div className="ai-field-grid">
                  <label>
                    <span>接口地址（Base URL）</span>
                    <input
                      value={baseUrl}
                      onChange={(e) => setBaseUrl(e.target.value)}
                      placeholder={activePreset?.defaultBaseUrl ?? "https://api.openai.com/v1"}
                    />
                  </label>
                  <label>
                    <span>模型名称（Model）</span>
                    <input
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      placeholder={activePreset?.placeholderModel ?? "gpt-5-mini"}
                    />
                  </label>
                  <label>
                    <span>OpenAI 协议格式（Wire Format）</span>
                    <select
                      value={wireFormat}
                      onChange={(e) => setWireFormat(e.target.value as AiOpenAiWireFormat)}
                    >
                      <option value="chat">Chat Completions (/v1/chat/completions)</option>
                      <option value="responses">Responses API (/v1/responses)</option>
                      <option value="completions">Legacy Text Completions (/v1/completions)</option>
                    </select>
                  </label>
                  <label>
                    <span>API Key（或使用环境变量 AI_COMPLETION_API_KEY）</span>
                    <input
                      type="password"
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                      placeholder="sk-..."
                    />
                  </label>
                </div>
              )}

              <div className="ai-thinking-section">
                <div className="ai-thinking-grid">
                  <div className="ai-thinking-card">
                    <div className="ai-thinking-card__title">
                      <strong>行内补全思考等级</strong>
                      <span>Tab 幽灵续写追求极低延迟，建议设为 None 或 Low</span>
                    </div>
                    <div className="ai-thinking-pills" role="radiogroup" aria-label="行内补全思考等级">
                      {THINKING_LEVEL_OPTIONS.map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          role="radio"
                          aria-checked={completionThinkingLevel === opt.value}
                          title={opt.label}
                          className={`ai-thinking-pill ${
                            completionThinkingLevel === opt.value ? "is-active" : ""
                          }`}
                          onClick={() => setCompletionThinkingLevel(opt.value)}
                        >
                          {opt.shortLabel}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="ai-thinking-card">
                    <div className="ai-thinking-card__title">
                      <strong>段落纠错思考等级</strong>
                      <span>段末自动审校语病、逻辑与 LaTeX 公式，建议设为 Med 或 High</span>
                    </div>
                    <div className="ai-thinking-pills" role="radiogroup" aria-label="段落纠错思考等级">
                      {THINKING_LEVEL_OPTIONS.map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          role="radio"
                          aria-checked={proofreadThinkingLevel === opt.value}
                          title={opt.label}
                          className={`ai-thinking-pill ${
                            proofreadThinkingLevel === opt.value ? "is-active" : ""
                          }`}
                          onClick={() => setProofreadThinkingLevel(opt.value)}
                        >
                          {opt.shortLabel}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="ai-token-limit-row">
                  <label>
                    <span>正文输出 Token 上限（思考 Token 预算将按思考等级自动额外预留）</span>
                    <input
                      type="number"
                      min={16}
                      max={4096}
                      value={maxTokens}
                      onChange={(e) => setMaxTokens(e.target.value)}
                    />
                  </label>
                </div>
              </div>
            </div>

            {infoNotice ? <p className="ai-oauth-hint">{infoNotice}</p> : null}
            {error ? <p className="error-text">{error}</p> : null}
            {testResult ? (
              <div className="ai-test-banner">
                <span className="status-badge published">连接成功 · {testResult.latencyMs}ms</span>
                <span>{testResult.message}</span>
              </div>
            ) : null}
          </>
        )}

        <div className="dialog-actions ai-settings-footer">
          <button
            className="action-button accent"
            disabled={loading || testing || saving}
            onClick={() => void handleTestConnection()}
            type="button"
          >
            {testing ? "测试连接中…" : "测试连接"}
          </button>
          <div className="ai-settings-footer__right">
            <button className="action-button ghost" onClick={onClose} type="button">
              取消
            </button>
            <button
              className="action-button primary"
              disabled={loading || saving}
              onClick={() => void handleSave()}
              type="button"
            >
              {saving ? "保存中…" : "保存并生效"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
