import assert from "node:assert/strict";
import test from "node:test";

import {
  computeAiProofreadRulesSignature,
  DEFAULT_AI_PROOFREAD_RULES,
  isAiThinkingLevel,
  matchesSnippetScope,
  resolveActiveAiProofreadRules,
  normalizeAiCompletionConfig,
  parseJsoncConfig,
  parseSnippetConfigValue,
  serializeKeybindingConfig,
  serializeSnippetConfig
} from "./editor-config.js";

test("parseSnippetConfigValue supports VS Code object snippets", () => {
  const raw = `{
    // comment
    "divide": {
      "prefix": [
        "/",
        "\\\\frac"
      ],
      "body": "\\\\dfrac{$1}{$2} $0",
    },
    "lim": {
      "prefix": "\\\\lim",
      "body": "\\\\lim_{$1 \\\\to $2} $0"
    }
  }`;

  const parsed = parseSnippetConfigValue(parseJsoncConfig(raw, "latexSnippets"));

  assert.equal(parsed.format, "object");
  assert.equal(parsed.snippets.length, 2);
  assert.equal(parsed.snippets[0].name, "divide");
  assert.deepEqual(parsed.snippets[0].prefix, ["/", "\\frac"]);
  assert.equal(parsed.snippets[1].name, "lim");
});

test("serializeSnippetConfig preserves object snippet shape", () => {
  const raw = serializeSnippetConfig(
    [
      {
        name: "divide",
        prefix: ["/", "\\frac"],
        body: "\\dfrac{$1}{$2} $0"
      }
    ],
    "object"
  );

  assert.match(raw, /"divide": \{/);
  assert.doesNotMatch(raw, /"name": "divide"/);
});

test("serializeKeybindingConfig emits canonical json array", () => {
  const raw = serializeKeybindingConfig([
    {
      key: "ctrl+p",
      command: "workbench.action.showCommands"
    }
  ]);

  assert.match(raw, /"workbench\.action\.showCommands"/);
  assert.match(raw, /^\[/);
});

test("matchesSnippetScope treats markdown and latex aliases as equivalent", () => {
  assert.equal(matchesSnippetScope({ scope: "latex,tex" }, "latex"), true);
  assert.equal(matchesSnippetScope({ scope: "markdown,quarto" }, "markdown"), true);
  assert.equal(matchesSnippetScope({ scope: "markdown" }, "latex"), false);
  assert.equal(matchesSnippetScope({ scope: undefined }, "latex"), true);
});

test("parseSnippetConfigValue accepts string array bodies", () => {
  const parsed = parseSnippetConfigValue([{ name: "env", body: ["\\begin", "\\end"] }]);

  assert.equal(parsed.format, "array");
  assert.equal(parsed.snippets.length, 1);
  assert.deepEqual(parsed.snippets[0].body, ["\\begin", "\\end"]);
});

test("parseSnippetConfigValue rejects array snippets with invalid body", () => {
  assert.throws(
    () =>
      parseSnippetConfigValue([
        { name: "ok", body: "fine" },
        { name: "bad", body: 42 }
      ]),
    /Snippet "bad" body must be a string or an array of strings\./
  );

  assert.throws(
    () => parseSnippetConfigValue([{ name: "bad", body: ["ok", 1] }]),
    /Snippet "bad" body must be a string or an array of strings\./
  );
});

test("parseSnippetConfigValue rejects object snippets that are not objects", () => {
  assert.throws(
    () => parseSnippetConfigValue({ broken: null }),
    /Snippet "broken" must be an object\./
  );

  assert.throws(
    () => parseSnippetConfigValue({ broken: { prefix: "x" } }),
    /Snippet "broken" body must be a string or an array of strings\./
  );
});

test("normalizeAiCompletionConfig fills separate thinking level defaults and omits legacy temperature", () => {
  assert.deepEqual(normalizeAiCompletionConfig(undefined), {
    enabled: false,
    baseUrl: "https://api.openai.com/v1",
    model: "",
    maxTokens: 128,
    completionThinkingLevel: "none",
    proofreadThinkingLevel: "medium"
  });

  const withLegacyTemp = normalizeAiCompletionConfig({
    enabled: true,
    model: "demo",
    temperature: 0.7
  });
  assert.deepEqual(withLegacyTemp, {
    enabled: true,
    baseUrl: "https://api.openai.com/v1",
    model: "demo",
    maxTokens: 128,
    completionThinkingLevel: "none",
    proofreadThinkingLevel: "medium"
  });
  assert.equal("temperature" in withLegacyTemp, false);
});

test("normalizeAiCompletionConfig drops fields with the wrong type", () => {
  const normalized = normalizeAiCompletionConfig({
    enabled: "yes",
    baseUrl: 42,
    model: null,
    apiKey: 7,
    provider: "gpt",
    maxTokens: "64",
    completionThinkingLevel: "ultra",
    proofreadThinkingLevel: 3
  });

  assert.deepEqual(normalized, {
    enabled: false,
    baseUrl: "https://api.openai.com/v1",
    model: "",
    maxTokens: 128,
    completionThinkingLevel: "none",
    proofreadThinkingLevel: "medium"
  });
  assert.equal("apiKey" in normalized, false);
  assert.equal("provider" in normalized, false);
});

test("normalizeAiCompletionConfig keeps well-typed optional fields and separate thinking levels", () => {
  assert.equal(isAiThinkingLevel("none"), true);
  assert.equal(isAiThinkingLevel("xhigh"), true);
  assert.equal(isAiThinkingLevel("turbo"), false);

  const normalized = normalizeAiCompletionConfig({
    enabled: true,
    baseUrl: "https://llm.example.com/v1",
    model: "demo-model",
    apiKey: "sk-test",
    provider: "openai",
    maxTokens: 32,
    completionThinkingLevel: "low",
    proofreadThinkingLevel: "high"
  });

  assert.deepEqual(normalized, {
    enabled: true,
    baseUrl: "https://llm.example.com/v1",
    model: "demo-model",
    apiKey: "sk-test",
    provider: "openai",
    maxTokens: 32,
    completionThinkingLevel: "low",
    proofreadThinkingLevel: "high"
  });
});

test("normalizeAiCompletionConfig supports opencode-go and antigravity-acp without apiKey", () => {
  const goConfig = normalizeAiCompletionConfig({
    enabled: true,
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    model: "glm-5.3-flash",
    provider: "opencode-go",
    inlineCompletion: true,
    autoProofread: true,
    completionThinkingLevel: "none",
    proofreadThinkingLevel: "high"
  });
  assert.equal(goConfig.provider, "opencode-go");
  assert.equal(goConfig.inlineCompletion, true);
  assert.equal(goConfig.autoProofread, true);
  assert.equal(goConfig.completionThinkingLevel, "none");
  assert.equal(goConfig.proofreadThinkingLevel, "high");
  assert.equal("apiKey" in goConfig, false);

  const acpConfig = normalizeAiCompletionConfig({
    enabled: true,
    baseUrl: "",
    model: "gemini-2.5-pro",
    provider: "antigravity-acp",
    acpCommand: "agy",
    acpArgs: ["acp"],
    completionThinkingLevel: "low",
    proofreadThinkingLevel: "xhigh"
  });
  assert.equal(acpConfig.provider, "antigravity-acp");
  assert.equal(acpConfig.acpCommand, "agy");
  assert.deepEqual(acpConfig.acpArgs, ["acp"]);
  assert.equal(acpConfig.completionThinkingLevel, "low");
  assert.equal(acpConfig.proofreadThinkingLevel, "xhigh");
});

test("normalizeAiCompletionConfig normalizes custom proofreadRules, supports empty/disabled lists, and computes rule signatures", () => {
  const sigDefault = computeAiProofreadRulesSignature();
  assert.equal(resolveActiveAiProofreadRules().length, DEFAULT_AI_PROOFREAD_RULES.length);

  const custom = normalizeAiCompletionConfig({
    enabled: true,
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-5-mini",
    proofreadRules: [
      { id: "r1", text: "  禁止使用第一人称“我”，统一改为“本文”  ", enabled: true },
      { id: "r1", text: "检查数学符号集定义一致性", enabled: false },
      { id: "empty", text: "   ", enabled: true },
      "统一将 iff 写为当且仅当"
    ]
  });

  assert.deepEqual(custom.proofreadRules, [
    { id: "r1", text: "禁止使用第一人称“我”，统一改为“本文”", enabled: true },
    { id: "r1-2", text: "检查数学符号集定义一致性", enabled: false },
    { id: "rule-4", text: "统一将 iff 写为当且仅当", enabled: true }
  ]);
  assert.equal(resolveActiveAiProofreadRules(custom.proofreadRules).length, 2);
  const sigCustom = computeAiProofreadRulesSignature(custom.proofreadRules);
  assert.notEqual(sigCustom, sigDefault);

  // Explicit empty rule array is preserved when user deletes all rules
  const cleared = normalizeAiCompletionConfig({
    enabled: true,
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-5-mini",
    proofreadRules: []
  });
  assert.deepEqual(cleared.proofreadRules, []);
  assert.equal(resolveActiveAiProofreadRules(cleared.proofreadRules).length, 0);
});
