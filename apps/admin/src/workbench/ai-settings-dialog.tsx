import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  cloneDefaultAiProofreadRules,
  DEFAULT_AI_COMPLETION_LIMITS,
  getErrorMessage,
  normalizeAiProofreadRules,
  type AiCompletionConfig,
  type AiCompletionProvider,
  type AiOpenAiWireFormat,
  type AiProofreadRule,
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
  onOpenKeybindingsConfig?: () => void;
  onSaved: (payload: AiCompletionConfigPayload) => void;
}

const DEFAULT_OPENCODE_GO_URL = "https://opencode.ai/inference/go/openai/v1";

const PROVIDER_TABS: Array<{
  id: AiCompletionProvider;
  label: string;
  defaultBaseUrl: string;
  placeholderModel: string;
}> = [
  {
    id: "opencode-go",
    label: "OpenCode Go",
    defaultBaseUrl: DEFAULT_OPENCODE_GO_URL,
    placeholderModel: "glm-5.3-flash"
  },
  {
    id: "openai",
    label: "OpenAI",
    defaultBaseUrl: "https://api.openai.com/v1",
    placeholderModel: "gpt-5-mini"
  },
  {
    id: "antigravity-acp",
    label: "Antigravity ACP",
    defaultBaseUrl: "acp://agy",
    placeholderModel: ""
  }
];

const THINKING_LEVEL_OPTIONS: Array<{
  value: AiThinkingLevel;
  label: string;
}> = [
  { value: "none", label: "Off" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Med" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Max" }
];

export function AiSettingsDialog({
  initialPayload,
  onClose,
  onOpenJsonConfig,
  onOpenKeybindingsConfig,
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
  const [maxTokens, setMaxTokens] = useState(
    String(initialPayload?.value.maxTokens ?? DEFAULT_AI_COMPLETION_LIMITS.maxTokens)
  );
  const [proofreadMaxTokens, setProofreadMaxTokens] = useState(
    String(
      initialPayload?.value.proofreadMaxTokens ?? DEFAULT_AI_COMPLETION_LIMITS.proofreadMaxTokens
    )
  );
  const [inlinePrefixChars, setInlinePrefixChars] = useState(
    String(
      initialPayload?.value.inlinePrefixChars ?? DEFAULT_AI_COMPLETION_LIMITS.inlinePrefixChars
    )
  );
  const [inlineSuffixChars, setInlineSuffixChars] = useState(
    String(
      initialPayload?.value.inlineSuffixChars ?? DEFAULT_AI_COMPLETION_LIMITS.inlineSuffixChars
    )
  );
  const [inlineDebounceMs, setInlineDebounceMs] = useState(
    String(initialPayload?.value.inlineDebounceMs ?? DEFAULT_AI_COMPLETION_LIMITS.inlineDebounceMs)
  );
  const [proofreadContextChars, setProofreadContextChars] = useState(
    String(
      initialPayload?.value.proofreadContextChars ??
        DEFAULT_AI_COMPLETION_LIMITS.proofreadContextChars
    )
  );
  const [proofreadMaxParagraphChars, setProofreadMaxParagraphChars] = useState(
    String(
      initialPayload?.value.proofreadMaxParagraphChars ??
        DEFAULT_AI_COMPLETION_LIMITS.proofreadMaxParagraphChars
    )
  );
  const [proofreadIdleDebounceMs, setProofreadIdleDebounceMs] = useState(
    String(
      initialPayload?.value.proofreadIdleDebounceMs ??
        DEFAULT_AI_COMPLETION_LIMITS.proofreadIdleDebounceMs
    )
  );
  const [proofreadExitDebounceMs, setProofreadExitDebounceMs] = useState(
    String(
      initialPayload?.value.proofreadExitDebounceMs ??
        DEFAULT_AI_COMPLETION_LIMITS.proofreadExitDebounceMs
    )
  );
  const [completionThinkingLevel, setCompletionThinkingLevel] = useState<AiThinkingLevel>(
    initialPayload?.value.completionThinkingLevel ?? "none"
  );
  const [proofreadThinkingLevel, setProofreadThinkingLevel] = useState<AiThinkingLevel>(
    initialPayload?.value.proofreadThinkingLevel ?? "medium"
  );
  const [proofreadRules, setProofreadRules] = useState<AiProofreadRule[]>(
    () =>
      normalizeAiProofreadRules(initialPayload?.value.proofreadRules) ??
      cloneDefaultAiProofreadRules()
  );
  const [newRuleText, setNewRuleText] = useState("");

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
        setMaxTokens(String(payload.value.maxTokens ?? DEFAULT_AI_COMPLETION_LIMITS.maxTokens));
        setProofreadMaxTokens(
          String(
            payload.value.proofreadMaxTokens ?? DEFAULT_AI_COMPLETION_LIMITS.proofreadMaxTokens
          )
        );
        setInlinePrefixChars(
          String(payload.value.inlinePrefixChars ?? DEFAULT_AI_COMPLETION_LIMITS.inlinePrefixChars)
        );
        setInlineSuffixChars(
          String(payload.value.inlineSuffixChars ?? DEFAULT_AI_COMPLETION_LIMITS.inlineSuffixChars)
        );
        setInlineDebounceMs(
          String(payload.value.inlineDebounceMs ?? DEFAULT_AI_COMPLETION_LIMITS.inlineDebounceMs)
        );
        setProofreadContextChars(
          String(
            payload.value.proofreadContextChars ??
              DEFAULT_AI_COMPLETION_LIMITS.proofreadContextChars
          )
        );
        setProofreadMaxParagraphChars(
          String(
            payload.value.proofreadMaxParagraphChars ??
              DEFAULT_AI_COMPLETION_LIMITS.proofreadMaxParagraphChars
          )
        );
        setProofreadIdleDebounceMs(
          String(
            payload.value.proofreadIdleDebounceMs ??
              DEFAULT_AI_COMPLETION_LIMITS.proofreadIdleDebounceMs
          )
        );
        setProofreadExitDebounceMs(
          String(
            payload.value.proofreadExitDebounceMs ??
              DEFAULT_AI_COMPLETION_LIMITS.proofreadExitDebounceMs
          )
        );
        setCompletionThinkingLevel(payload.value.completionThinkingLevel ?? "none");
        setProofreadThinkingLevel(payload.value.proofreadThinkingLevel ?? "medium");
        setProofreadRules(
          normalizeAiProofreadRules(payload.value.proofreadRules) ??
            cloneDefaultAiProofreadRules()
        );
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
    const preset = PROVIDER_TABS.find((item) => item.id === nextProvider);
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
      if (!result.authenticated && result.message) {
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
    const clampInt = (raw: string, fallback: number, min: number, max: number): number => {
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isFinite(parsed)) {
        return fallback;
      }
      return Math.max(min, Math.min(max, parsed));
    };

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
      maxTokens: clampInt(maxTokens, DEFAULT_AI_COMPLETION_LIMITS.maxTokens, 16, 8192),
      proofreadMaxTokens: clampInt(
        proofreadMaxTokens,
        DEFAULT_AI_COMPLETION_LIMITS.proofreadMaxTokens,
        64,
        16384
      ),
      inlinePrefixChars: clampInt(
        inlinePrefixChars,
        DEFAULT_AI_COMPLETION_LIMITS.inlinePrefixChars,
        64,
        8000
      ),
      inlineSuffixChars: clampInt(
        inlineSuffixChars,
        DEFAULT_AI_COMPLETION_LIMITS.inlineSuffixChars,
        0,
        4000
      ),
      inlineDebounceMs: clampInt(
        inlineDebounceMs,
        DEFAULT_AI_COMPLETION_LIMITS.inlineDebounceMs,
        50,
        5000
      ),
      proofreadContextChars: clampInt(
        proofreadContextChars,
        DEFAULT_AI_COMPLETION_LIMITS.proofreadContextChars,
        0,
        4000
      ),
      proofreadMaxParagraphChars: clampInt(
        proofreadMaxParagraphChars,
        DEFAULT_AI_COMPLETION_LIMITS.proofreadMaxParagraphChars,
        200,
        30000
      ),
      proofreadIdleDebounceMs: clampInt(
        proofreadIdleDebounceMs,
        DEFAULT_AI_COMPLETION_LIMITS.proofreadIdleDebounceMs,
        200,
        15000
      ),
      proofreadExitDebounceMs: clampInt(
        proofreadExitDebounceMs,
        DEFAULT_AI_COMPLETION_LIMITS.proofreadExitDebounceMs,
        50,
        5000
      ),
      completionThinkingLevel,
      proofreadThinkingLevel,
      proofreadRules:
        normalizeAiProofreadRules(
          newRuleText.trim()
            ? [
                ...proofreadRules,
                {
                  id: `custom-${Date.now().toString(36)}`,
                  text: newRuleText.trim(),
                  enabled: true
                }
              ]
            : proofreadRules
        ) ?? []
    };
    return `${JSON.stringify(nextConfig, null, 2)}\n`;
  };

  const enabledRulesCount = useMemo(
    () => proofreadRules.filter((rule) => rule.enabled && rule.text.trim().length > 0).length,
    [proofreadRules]
  );

  const handleToggleRule = (id: string, nextEnabled: boolean) => {
    setProofreadRules((current) =>
      current.map((rule) => (rule.id === id ? { ...rule, enabled: nextEnabled } : rule))
    );
  };

  const handleEditRuleText = (id: string, nextText: string) => {
    setProofreadRules((current) =>
      current.map((rule) => (rule.id === id ? { ...rule, text: nextText } : rule))
    );
  };

  const handleDeleteRule = (id: string) => {
    setProofreadRules((current) => current.filter((rule) => rule.id !== id));
  };

  const handleAddRule = () => {
    const trimmed = newRuleText.trim();
    if (!trimmed) {
      return;
    }
    const id = `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    setProofreadRules((current) => [...current, { id, text: trimmed, enabled: true }]);
    setNewRuleText("");
  };

  const handleResetDefaultRules = () => {
    setProofreadRules(cloneDefaultAiProofreadRules());
    setNewRuleText("");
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

  const renderGoBadge = () => {
    if (!goAuth?.connected) {
      return <span className="status-badge draft">未连接</span>;
    }
    if (goAuth.subscriptionStatus === "personal-only") {
      return <span className="status-badge working">无 Go 订阅</span>;
    }
    return <span className="status-badge published">已连接</span>;
  };

  const renderAcpBadge = () => {
    if (acpBusy || acpUpgrading) {
      return <span className="status-badge working">{acpUpgrading ? "升级中…" : "检测中…"}</span>;
    }
    if (!acpStatus?.installed) {
      return <span className="status-badge draft">未安装</span>;
    }
    if (!acpStatus.authenticated) {
      return <span className="status-badge working">未登录</span>;
    }
    if (acpStatus.runtimeMode === "cli-print") {
      return <span className="status-badge published">已就绪 (--print)</span>;
    }
    return <span className="status-badge published">已就绪 (ACP)</span>;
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
          <h2>AI 设置</h2>
          <div className="ai-settings-header__actions">
            {onOpenKeybindingsConfig ? (
              <button
                className="action-button ghost"
                onClick={() => {
                  onClose();
                  onOpenKeybindingsConfig();
                }}
                type="button"
              >
                快捷键
              </button>
            ) : null}
            <button
              className="action-button ghost"
              onClick={() => {
                onClose();
                onOpenJsonConfig();
              }}
              type="button"
            >
              JSON
            </button>
          </div>
        </div>

        {loading ? (
          <p className="body-muted">加载中…</p>
        ) : (
          <>
            <div className="ai-toggle-bar">
              <label className="ai-toggle-chip">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                />
                <span>启用 AI</span>
              </label>
              <label className="ai-toggle-chip">
                <input
                  type="checkbox"
                  checked={inlineCompletion}
                  onChange={(e) => setInlineCompletion(e.target.checked)}
                />
                <span>行内 Tab 补全</span>
              </label>
              <label className="ai-toggle-chip">
                <input
                  type="checkbox"
                  checked={autoProofread}
                  onChange={(e) => setAutoProofread(e.target.checked)}
                />
                <span>段落自动纠错</span>
              </label>
            </div>

            <div className="ai-provider-tabs" role="tablist" aria-label="AI 提供商">
              {PROVIDER_TABS.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={provider === tab.id}
                  className={`ai-provider-tab ${provider === tab.id ? "is-active" : ""}`}
                  onClick={() => handleSelectProvider(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div className="ai-settings-fields">
              {provider === "opencode-go" ? (
                <div className="ai-provider-panel">
                  <div className="ai-connection-row">
                    <div className="ai-connection-row__info">
                      {renderGoBadge()}
                      {goAuth?.connected ? (
                        <span className="ai-connection-meta">
                          {goAuth.email || goAuth.orgName || "OpenCode Go"}
                          {goAuth.orgName && goAuth.email ? ` · ${goAuth.orgName}` : ""}
                          {goAuth.usage?.rolling ? ` · 5h ${goAuth.usage.rolling.percent}%` : ""}
                        </span>
                      ) : null}
                    </div>
                    <div className="ai-oauth-actions">
                      {goAuth?.connected && goAuth.orgs.length > 1 && !goAuth.scopedOrgId ? (
                        <select
                          aria-label="工作区"
                          value={goAuth.orgId ?? ""}
                          onChange={(e) => void handleSelectOpenCodeOrg(e.target.value)}
                          disabled={goAuthBusy}
                        >
                          {goAuth.orgs.map((org) => (
                            <option key={org.id} value={org.id}>
                              {org.name}
                              {org.hasGoSubscription === true
                                ? " (Go)"
                                : org.hasGoSubscription === false
                                  ? " (无 Go)"
                                  : ""}
                            </option>
                          ))}
                        </select>
                      ) : null}
                      <button
                        className={`action-button ${goAuth?.connected ? "ghost" : "primary"}`}
                        type="button"
                        disabled={goAuthBusy}
                        onClick={() => void handleStartOpenCodeGoAuth()}
                      >
                        {goAuthBusy
                          ? "授权中…"
                          : goAuth?.connected
                            ? "重新登录"
                            : "浏览器登录"}
                      </button>
                      {goAuth?.connected && goAuth.source === "workbench" ? (
                        <button
                          className="action-button ghost"
                          type="button"
                          disabled={goAuthBusy}
                          onClick={() => void handleLogoutOpenCodeGo()}
                        >
                          断开
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {goAuth?.subscriptionStatus === "personal-only" ? (
                    <p className="error-text">当前工作区未开通 Go 订阅，请切换工作区或重新登录。</p>
                  ) : null}

                  {goAuth?.pending ? (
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
                        {copiedCode ? "已复制" : "复制授权码"}
                      </button>
                      <a
                        href={goAuth.pending.verificationUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="action-button accent"
                      >
                        打开授权页
                      </a>
                    </div>
                  ) : null}

                  <label>
                    <span>模型</span>
                    <div className="ai-combo-row">
                      <select
                        aria-label="选择 OpenCode Go 模型"
                        value={goModels.some((m) => m.id === model) ? model : ""}
                        onChange={(e) => {
                          if (e.target.value) {
                            setModel(e.target.value);
                          }
                        }}
                      >
                        <option value="">选择模型 ({goModels.length})</option>
                        {goModels.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.name}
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

                  <details className="ai-advanced-details">
                    <summary>高级选项</summary>
                    <label>
                      <span>网关地址</span>
                      <input
                        value={baseUrl}
                        onChange={(e) => setBaseUrl(e.target.value)}
                        placeholder={DEFAULT_OPENCODE_GO_URL}
                      />
                    </label>
                  </details>
                </div>
              ) : provider === "antigravity-acp" ? (
                <div className="ai-provider-panel">
                  <div className="ai-connection-row">
                    <div className="ai-connection-row__info">
                      {renderAcpBadge()}
                      {acpStatus?.agentVersion ? (
                        <span className="ai-connection-meta">v{acpStatus.agentVersion}</span>
                      ) : null}
                    </div>
                    <div className="ai-oauth-actions">
                      {acpStatus && acpStatus.authMethods.length > 1 ? (
                        <select
                          aria-label="登录方式"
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
                          {acpBusy ? "登录中…" : "Google 登录"}
                        </button>
                      ) : null}
                      {acpStatus?.supportsUpgrade ? (
                        <button
                          className="action-button accent"
                          type="button"
                          disabled={acpBusy || acpUpgrading}
                          onClick={() => void handleUpgradeAntigravityCli()}
                        >
                          {acpUpgrading ? "升级中…" : "升级 CLI"}
                        </button>
                      ) : null}
                      <button
                        className="action-button ghost"
                        type="button"
                        disabled={acpBusy || acpUpgrading}
                        onClick={() => void handleRefreshAcpStatus()}
                      >
                        刷新
                      </button>
                    </div>
                  </div>

                  {acpStatus && !acpStatus.installed && acpStatus.message ? (
                    <p className="error-text">{acpStatus.message}</p>
                  ) : null}

                  <label>
                    <span>模型</span>
                    {acpStatus && acpStatus.models.length > 0 ? (
                      <div className="ai-combo-row">
                        <select
                          aria-label="选择 Antigravity 模型"
                          value={acpStatus.models.some((m) => m.value === model) ? model : ""}
                          onChange={(e) => setModel(e.target.value)}
                        >
                          <option value="">默认模型</option>
                          {acpStatus.models.map((item) => (
                            <option key={item.value} value={item.value}>
                              {item.name}
                            </option>
                          ))}
                        </select>
                        <input
                          value={model}
                          onChange={(e) => setModel(e.target.value)}
                          placeholder={acpStatus.currentModel ?? "留空使用默认"}
                        />
                      </div>
                    ) : (
                      <input
                        value={model}
                        onChange={(e) => setModel(e.target.value)}
                        placeholder="留空使用默认模型"
                      />
                    )}
                  </label>

                  <details className="ai-advanced-details">
                    <summary>高级选项</summary>
                    <div className="ai-field-grid">
                      <label>
                        <span>CLI 命令</span>
                        <input
                          value={acpCommand}
                          onChange={(e) => setAcpCommand(e.target.value)}
                          placeholder="agy"
                        />
                      </label>
                      <label>
                        <span>启动参数</span>
                        <input
                          value={acpArgsText}
                          onChange={(e) => setAcpArgsText(e.target.value)}
                          placeholder="acp"
                        />
                      </label>
                    </div>
                  </details>
                </div>
              ) : (
                <div className="ai-field-grid">
                  <label>
                    <span>Base URL</span>
                    <input
                      value={baseUrl}
                      onChange={(e) => setBaseUrl(e.target.value)}
                      placeholder="https://api.openai.com/v1"
                    />
                  </label>
                  <label>
                    <span>模型</span>
                    <input
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      placeholder="gpt-5-mini"
                    />
                  </label>
                  <label>
                    <span>协议</span>
                    <select
                      value={wireFormat}
                      onChange={(e) => setWireFormat(e.target.value as AiOpenAiWireFormat)}
                    >
                      <option value="chat">Chat Completions</option>
                      <option value="responses">Responses API</option>
                      <option value="completions">Text Completions</option>
                    </select>
                  </label>
                  <label>
                    <span>API Key</span>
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
                  <div className="ai-thinking-row">
                    <span className="ai-thinking-label">补全思考</span>
                    <div className="ai-thinking-pills" role="radiogroup" aria-label="行内补全思考等级">
                      {THINKING_LEVEL_OPTIONS.map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          role="radio"
                          aria-checked={completionThinkingLevel === opt.value}
                          className={`ai-thinking-pill ${
                            completionThinkingLevel === opt.value ? "is-active" : ""
                          }`}
                          onClick={() => setCompletionThinkingLevel(opt.value)}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="ai-thinking-row">
                    <span className="ai-thinking-label">纠错思考</span>
                    <div className="ai-thinking-pills" role="radiogroup" aria-label="段落纠错思考等级">
                      {THINKING_LEVEL_OPTIONS.map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          role="radio"
                          aria-checked={proofreadThinkingLevel === opt.value}
                          className={`ai-thinking-pill ${
                            proofreadThinkingLevel === opt.value ? "is-active" : ""
                          }`}
                          onClick={() => setProofreadThinkingLevel(opt.value)}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <details className="ai-advanced-details ai-rules-details">
                  <summary>
                    段落审核规则 ({enabledRulesCount}/{proofreadRules.length})
                  </summary>
                  <div className="ai-rules-list">
                    {proofreadRules.map((rule) => (
                      <div key={rule.id} className="ai-rule-row">
                        <input
                          type="checkbox"
                          checked={rule.enabled}
                          aria-label="启用该审核规则"
                          onChange={(e) => handleToggleRule(rule.id, e.target.checked)}
                        />
                        <input
                          type="text"
                          className="ai-rule-input"
                          value={rule.text}
                          placeholder="输入审核规则…"
                          onChange={(e) => handleEditRuleText(rule.id, e.target.value)}
                        />
                        <button
                          type="button"
                          className="ai-rule-delete"
                          aria-label="删除该审核规则"
                          title="删除"
                          onClick={() => handleDeleteRule(rule.id)}
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                  <div className="ai-rule-add-row">
                    <input
                      type="text"
                      className="ai-rule-input"
                      value={newRuleText}
                      placeholder="新增审核规则（回车添加）…"
                      onChange={(e) => setNewRuleText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          handleAddRule();
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="action-button ghost"
                      disabled={!newRuleText.trim()}
                      onClick={handleAddRule}
                    >
                      + 新增
                    </button>
                    <button
                      type="button"
                      className="action-button ghost"
                      onClick={handleResetDefaultRules}
                    >
                      恢复默认
                    </button>
                  </div>
                </details>

                <details className="ai-advanced-details">
                  <summary>上限与上下文参数</summary>
                  <div className="ai-field-grid">
                    <label>
                      <span>补全 Max Tokens</span>
                      <input
                        type="number"
                        min={16}
                        max={8192}
                        value={maxTokens}
                        onChange={(e) => setMaxTokens(e.target.value)}
                      />
                    </label>
                    <label>
                      <span>纠错 Max Tokens</span>
                      <input
                        type="number"
                        min={64}
                        max={16384}
                        value={proofreadMaxTokens}
                        onChange={(e) => setProofreadMaxTokens(e.target.value)}
                      />
                    </label>
                    <label>
                      <span>补全前文字符</span>
                      <input
                        type="number"
                        min={64}
                        max={8000}
                        value={inlinePrefixChars}
                        onChange={(e) => setInlinePrefixChars(e.target.value)}
                      />
                    </label>
                    <label>
                      <span>补全后文字符</span>
                      <input
                        type="number"
                        min={0}
                        max={4000}
                        value={inlineSuffixChars}
                        onChange={(e) => setInlineSuffixChars(e.target.value)}
                      />
                    </label>
                    <label>
                      <span>补全防抖 (ms)</span>
                      <input
                        type="number"
                        min={50}
                        max={5000}
                        value={inlineDebounceMs}
                        onChange={(e) => setInlineDebounceMs(e.target.value)}
                      />
                    </label>
                    <label>
                      <span>纠错前后文字符</span>
                      <input
                        type="number"
                        min={0}
                        max={4000}
                        value={proofreadContextChars}
                        onChange={(e) => setProofreadContextChars(e.target.value)}
                      />
                    </label>
                    <label>
                      <span>纠错单段上限字符</span>
                      <input
                        type="number"
                        min={200}
                        max={30000}
                        value={proofreadMaxParagraphChars}
                        onChange={(e) => setProofreadMaxParagraphChars(e.target.value)}
                      />
                    </label>
                    <label>
                      <span>纠错停顿防抖 (ms)</span>
                      <input
                        type="number"
                        min={200}
                        max={15000}
                        value={proofreadIdleDebounceMs}
                        onChange={(e) => setProofreadIdleDebounceMs(e.target.value)}
                      />
                    </label>
                    <label>
                      <span>纠错离段防抖 (ms)</span>
                      <input
                        type="number"
                        min={50}
                        max={5000}
                        value={proofreadExitDebounceMs}
                        onChange={(e) => setProofreadExitDebounceMs(e.target.value)}
                      />
                    </label>
                  </div>
                </details>
              </div>
            </div>

            {infoNotice ? <p className="ai-oauth-hint">{infoNotice}</p> : null}
            {error ? <p className="error-text">{error}</p> : null}
            {testResult ? (
              <div className="ai-test-banner">
                <span className="status-badge published">{testResult.latencyMs}ms</span>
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
            {testing ? "测试中…" : "测试连接"}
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
              {saving ? "保存中…" : "保存"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
