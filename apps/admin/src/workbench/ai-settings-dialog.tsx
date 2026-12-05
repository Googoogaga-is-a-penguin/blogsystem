import { useEffect, useState } from "react";

import {
  getErrorMessage,
  type AiCompletionConfig,
  type AiCompletionProvider,
  type AiOpenAiWireFormat
} from "@blog-system/content-core";

import {
  api,
  type AiCompletionConfigPayload,
  type AiConnectionTestPayload
} from "../api";
import { applyAiCompletionPayload } from "../ai-inline-completion";

interface AiSettingsDialogProps {
  initialPayload: AiCompletionConfigPayload | null;
  onClose: () => void;
  onOpenJsonConfig: () => void;
  onSaved: (payload: AiCompletionConfigPayload) => void;
}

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
    title: "OpenCode Go",
    badge: "Subscription",
    subtitle: "直连 opencode.ai/zen/go/v1 订阅网关（GLM-5 / Kimi K2.5 / MiniMax M2.5）",
    defaultBaseUrl: "https://opencode.ai/zen/go/v1",
    placeholderModel: "glm-5"
  },
  {
    id: "openai",
    title: "OpenAI Completion",
    badge: "Compatible API",
    subtitle: "支持 OpenAI / DeepSeek / vLLM / Ollama（Chat、Completions 或 Responses 协议）",
    defaultBaseUrl: "https://api.openai.com/v1",
    placeholderModel: "gpt-4o-mini"
  },
  {
    id: "antigravity-acp",
    title: "Antigravity ACP",
    badge: "JSON-RPC stdio",
    subtitle: "通过本地 Antigravity CLI（agy acp）建立 Agent Client Protocol 会话",
    defaultBaseUrl: "acp://agy",
    placeholderModel: "gemini-2.5-pro"
  }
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
    initialPayload?.value.baseUrl ?? "https://opencode.ai/zen/go/v1"
  );
  const [model, setModel] = useState(initialPayload?.value.model ?? "glm-5");
  const [apiKey, setApiKey] = useState(initialPayload?.value.apiKey ?? "");
  const [acpCommand, setAcpCommand] = useState(initialPayload?.value.acpCommand ?? "agy");
  const [acpArgsText, setAcpArgsText] = useState(
    (initialPayload?.value.acpArgs ?? ["acp"]).join(" ")
  );
  const [maxTokens, setMaxTokens] = useState(String(initialPayload?.value.maxTokens ?? 160));
  const [temperature, setTemperature] = useState(String(initialPayload?.value.temperature ?? 0.2));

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
        setTemperature(String(payload.value.temperature ?? 0.2));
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

  const handleSelectProvider = (nextProvider: AiCompletionProvider) => {
    setProvider(nextProvider);
    setTestResult(null);
    setError(null);
    const preset = PROVIDER_PRESETS.find((item) => item.id === nextProvider);
    if (!preset) {
      return;
    }
    if (
      !baseUrl.trim() ||
      baseUrl === "https://api.openai.com/v1" ||
      baseUrl === "https://opencode.ai/zen/go/v1" ||
      baseUrl === "acp://agy"
    ) {
      setBaseUrl(preset.defaultBaseUrl);
    }
    if (!model.trim()) {
      setModel(preset.placeholderModel);
    }
  };

  const buildSerializedConfig = (): string => {
    const parsedMaxTokens = Math.max(16, Math.min(4096, Number.parseInt(maxTokens, 10) || 160));
    const parsedTemp = Math.max(0, Math.min(2, Number.parseFloat(temperature) || 0.2));
    const parsedArgs = acpArgsText
      .split(/\s+/)
      .map((token) => token.trim())
      .filter((token) => token.length > 0);

    const nextConfig: AiCompletionConfig = {
      enabled,
      provider,
      wireFormat,
      inlineCompletion,
      autoProofread,
      baseUrl: baseUrl.trim() || (provider === "opencode-go" ? "https://opencode.ai/zen/go/v1" : "https://api.openai.com/v1"),
      model: model.trim(),
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      acpCommand: acpCommand.trim() || "agy",
      acpArgs: parsedArgs.length > 0 ? parsedArgs : ["acp"],
      maxTokens: parsedMaxTokens,
      temperature: parsedTemp
    };
    return `${JSON.stringify(nextConfig, null, 2)}\n`;
  };

  const handleTestConnection = async () => {
    setTesting(true);
    setError(null);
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
              {provider === "antigravity-acp" ? (
                <div className="ai-field-grid">
                  <label>
                    <span>ACP CLI 可执行命令</span>
                    <input
                      value={acpCommand}
                      onChange={(e) => setAcpCommand(e.target.value)}
                      placeholder="agy"
                    />
                  </label>
                  <label>
                    <span>ACP 启动参数（空格分隔）</span>
                    <input
                      value={acpArgsText}
                      onChange={(e) => setAcpArgsText(e.target.value)}
                      placeholder="acp"
                    />
                  </label>
                  <label>
                    <span>模型标识（可选，支持 session/set_model）</span>
                    <input
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      placeholder={activePreset?.placeholderModel ?? "gemini-2.5-pro"}
                    />
                  </label>
                  <label>
                    <span>API Key（可选，注入 GEMINI_API_KEY）</span>
                    <input
                      type="password"
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                      placeholder="留空则沿用本地 Antigravity 登录态或环境变量"
                    />
                  </label>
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
                    <span>
                      模型名称
                      {provider === "opencode-go" ? "（支持 glm-5 / kimi-k2.5 / minimax-m2.5）" : ""}
                    </span>
                    <input
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      placeholder={activePreset?.placeholderModel ?? "gpt-4o-mini"}
                    />
                  </label>
                  {provider === "openai" ? (
                    <label>
                      <span>OpenAI 协议格式（Wire Format）</span>
                      <select
                        value={wireFormat}
                        onChange={(e) => setWireFormat(e.target.value as AiOpenAiWireFormat)}
                      >
                        <option value="chat">Chat Completions (/v1/chat/completions)</option>
                        <option value="completions">Text Completions (/v1/completions)</option>
                        <option value="responses">Responses API (/v1/responses)</option>
                      </select>
                    </label>
                  ) : null}
                  <label>
                    <span>
                      API Key
                      {provider === "opencode-go"
                        ? "（或使用环境变量 OPENCODE_GO_API_KEY）"
                        : "（或使用 AI_COMPLETION_API_KEY）"}
                    </span>
                    <input
                      type="password"
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                      placeholder="sk-..."
                    />
                  </label>
                </div>
              )}

              <div className="ai-field-grid ai-field-grid--compact">
                <label>
                  <span>最大补全 Token 数（maxTokens）</span>
                  <input
                    type="number"
                    min={16}
                    max={4096}
                    value={maxTokens}
                    onChange={(e) => setMaxTokens(e.target.value)}
                  />
                </label>
                <label>
                  <span>采样温度（temperature）</span>
                  <input
                    type="number"
                    min={0}
                    max={2}
                    step={0.05}
                    value={temperature}
                    onChange={(e) => setTemperature(e.target.value)}
                  />
                </label>
              </div>
            </div>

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
