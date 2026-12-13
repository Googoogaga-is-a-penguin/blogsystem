import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import request from "supertest";

import {
  buildAgyEnv,
  isLegacyAgyNoAcpSubcommandError,
  normalizeAcpLaunchArgs,
  parseLegacyAgyModelsOutput,
  resetManagedAcpConnection,
  resolveAcpThoughtLevelValue,
  setAcpSpawnFactoryForTests,
  type AcpProcessLike
} from "./acp-client.js";
import {
  completeAiInline,
  loadAiCompletionConfig,
  parseProofreadIssuesFromModelOutput,
  proofreadAiParagraph,
  resolveAiCompletionStatus,
  saveAiCompletionConfig,
  streamAiInlineCompletion,
  trimCompletionBoundaryOverlap
} from "./ai-completion-service.js";
import { createApp } from "./app.js";
import { ApiError, ConfigValidationError } from "./errors.js";
import {
  mapThinkingLevelForOpenCodeGoModel,
  OPENCODE_CLIENT_ID,
  OPENCODE_USER_AGENT,
  resetOpenCodeGoPendingGrantsForTests,
  resolveConsoleVerificationUrl,
  resolveOpenCodeGoGatewayTarget
} from "./opencode-go-auth.js";

const AI_COMPLETION_ENV_KEYS = [
  "AI_COMPLETION_ENABLED",
  "AI_COMPLETION_BASE_URL",
  "AI_COMPLETION_MODEL",
  "AI_COMPLETION_API_KEY",
  "AI_COMPLETION_PROVIDER",
  "AI_COMPLETION_THINKING_LEVEL",
  "AI_PROOFREAD_THINKING_LEVEL",
  "OPENCODE_AUTH_FILE",
  "OPENCODE_DISABLE_HOST_AUTH_DISCOVERY",
  "OPENCODE_GO_ACCESS_TOKEN",
  "OPENCODE_CONSOLE_ORG_ID",
  "OPENCODE_CONSOLE_SERVER"
] as const;

function snapshotAiCompletionEnv() {
  return new Map(AI_COMPLETION_ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreAiCompletionEnv(snapshot: Map<string, string | undefined>) {
  for (const key of AI_COMPLETION_ENV_KEYS) {
    const value = snapshot.get(key);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function clearAiCompletionEnv() {
  const snapshot = snapshotAiCompletionEnv();
  for (const key of AI_COMPLETION_ENV_KEYS) {
    delete process.env[key];
  }
  process.env.OPENCODE_DISABLE_HOST_AUTH_DISCOVERY = "1";
  resetOpenCodeGoPendingGrantsForTests();
  return () => {
    resetOpenCodeGoPendingGrantsForTests();
    restoreAiCompletionEnv(snapshot);
  };
}

function stubFetch(handler: (url: string, init?: RequestInit) => Promise<Response>) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = handler as typeof fetch;
  return () => {
    globalThis.fetch = originalFetch;
  };
}

async function setupConfigRoot() {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "blog-system-ai-completion-"));
  return path.join(tempRoot, "config");
}

test("loadAiCompletionConfig returns separate thinking level defaults and no temperature", async () => {
  const configRoot = await setupConfigRoot();

  const payload = await loadAiCompletionConfig(configRoot);

  assert.equal(payload.value.enabled, false);
  assert.equal(payload.value.baseUrl, "https://api.openai.com/v1");
  assert.equal(payload.value.model, "");
  assert.equal(payload.value.maxTokens, 128);
  assert.equal(payload.value.completionThinkingLevel, "none");
  assert.equal(payload.value.proofreadThinkingLevel, "medium");
  assert.equal("temperature" in payload.value, false);
  assert.doesNotMatch(payload.raw, /"temperature"/);
});

test("saveAiCompletionConfig persists separate thinking levels, strips legacy temperature, and drops apiKey on OAuth providers", async () => {
  const configRoot = await setupConfigRoot();

  const saved = await saveAiCompletionConfig(
    configRoot,
    `{
  "enabled": true,
  "baseUrl": "https://llm.example.com/v1/",
  "model": "demo-model",
  "apiKey": "sk-test",
  "provider": "openai",
  "maxTokens": 64,
  "completionThinkingLevel": "low",
  "proofreadThinkingLevel": "high",
  "temperature": 0.5
}`
  );
  assert.equal(saved.value.enabled, true);
  assert.equal(saved.value.model, "demo-model");
  assert.equal(saved.value.provider, "openai");
  assert.equal(saved.value.completionThinkingLevel, "low");
  assert.equal(saved.value.proofreadThinkingLevel, "high");
  assert.equal("temperature" in saved.value, false);

  const loaded = await loadAiCompletionConfig(configRoot);
  assert.deepEqual(loaded.value, saved.value);
  assert.doesNotMatch(loaded.raw, /temperature/);

  // OAuth providers (`opencode-go`, `antigravity-acp`) strip any accidental apiKey field.
  const goSaved = await saveAiCompletionConfig(
    configRoot,
    JSON.stringify({
      enabled: true,
      baseUrl: "https://opencode.ai/inference/go/openai/v1",
      model: "glm-5.3-flash",
      provider: "opencode-go",
      apiKey: "should-not-be-stored"
    })
  );
  assert.equal("apiKey" in goSaved.value, false);

  const acpSaved = await saveAiCompletionConfig(
    configRoot,
    JSON.stringify({
      enabled: true,
      baseUrl: "acp://agy",
      model: "gemini-2.5-pro",
      provider: "antigravity-acp",
      apiKey: "should-not-be-stored"
    })
  );
  assert.equal("apiKey" in acpSaved.value, false);
});

test("saveAiCompletionConfig rejects invalid JSON and invalid field types", async () => {
  const configRoot = await setupConfigRoot();

  await assert.rejects(() => saveAiCompletionConfig(configRoot, "{ not json"), SyntaxError);
  await assert.rejects(
    () => saveAiCompletionConfig(configRoot, `{"enabled": "yes", "baseUrl": "x", "model": "m"}`),
    ConfigValidationError
  );
  await assert.rejects(
    () => saveAiCompletionConfig(configRoot, `{"enabled": true, "baseUrl": 3, "model": "m"}`),
    ConfigValidationError
  );
  await assert.rejects(
    () => saveAiCompletionConfig(configRoot, `{"enabled": true, "baseUrl": "x", "model": 2}`),
    ConfigValidationError
  );
  await assert.rejects(
    () => saveAiCompletionConfig(configRoot, `{"enabled": true, "baseUrl": "x", "model": "m", "provider": "gpt"}`),
    ConfigValidationError
  );
  await assert.rejects(
    () => saveAiCompletionConfig(configRoot, `{"enabled": true, "baseUrl": "x", "model": "m", "maxTokens": "64"}`),
    ConfigValidationError
  );
  await assert.rejects(
    () =>
      saveAiCompletionConfig(
        configRoot,
        `{"enabled": true, "baseUrl": "x", "model": "m", "completionThinkingLevel": "turbo"}`
      ),
    ConfigValidationError
  );
  await assert.rejects(
    () =>
      saveAiCompletionConfig(
        configRoot,
        `{"enabled": true, "baseUrl": "x", "model": "m", "proofreadThinkingLevel": 2}`
      ),
    ConfigValidationError
  );
});

test("resolveAiCompletionStatus applies env overrides without leaking apiKey", async () => {
  const restoreEnv = clearAiCompletionEnv();

  try {
    const configRoot = await setupConfigRoot();

    await saveAiCompletionConfig(
      configRoot,
      `{
  "enabled": false,
  "baseUrl": "https://file.example.com/v1",
  "model": "file-model",
  "apiKey": "sk-secret"
}`
    );

    const fileStatus = await resolveAiCompletionStatus(configRoot);
    assert.deepEqual(fileStatus, {
      enabled: false,
      provider: "openai",
      model: "file-model",
      baseUrl: "https://file.example.com/v1"
    });
    assert.equal("apiKey" in fileStatus, false);

    process.env.AI_COMPLETION_ENABLED = "1";
    process.env.AI_COMPLETION_BASE_URL = "https://env.example.com/v1";
    process.env.AI_COMPLETION_MODEL = "env-model";

    const envStatus = await resolveAiCompletionStatus(configRoot);
    assert.deepEqual(envStatus, {
      enabled: true,
      provider: "openai",
      model: "env-model",
      baseUrl: "https://env.example.com/v1"
    });

    process.env.AI_COMPLETION_ENABLED = "off";
    const ignoredStatus = await resolveAiCompletionStatus(configRoot);
    assert.equal(ignoredStatus.enabled, false);
  } finally {
    restoreEnv();
  }
});

test("completeAiInline and proofreadAiParagraph send distinct thinking levels and zero temperature on OpenAI", async () => {
  const restoreEnv = clearAiCompletionEnv();
  const configRoot = await setupConfigRoot();
  await saveAiCompletionConfig(
    configRoot,
    JSON.stringify({
      enabled: true,
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-5-mini",
      apiKey: "sk-test",
      provider: "openai",
      maxTokens: 128,
      completionThinkingLevel: "none",
      proofreadThinkingLevel: "high"
    })
  );

  const capturedBodies: Array<Record<string, unknown>> = [];
  const restoreFetch = stubFetch(async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    capturedBodies.push(body);
    const isProofread = JSON.stringify(body.messages ?? "").includes("<target_paragraph>");
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: isProofread
                ? '{"issues":[{"original":"既使","replacement":"即使","reason":"错别字","severity":"error"}]}'
                : "```latex\n\\\\end{align*}\n```"
            }
          }
        ]
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  });

  try {
    const inlineResult = await completeAiInline(configRoot, {
      prefix: "\\begin{align*}\n  x &= 1",
      suffix: "",
      language: "latex"
    });
    assert.equal(inlineResult.completion, "\\\\end{align*}");

    const proofreadResult = await proofreadAiParagraph(configRoot, {
      paragraph: "既使在有限样本下，该估计仍然无偏。"
    });
    assert.equal(proofreadResult.issues.length, 1);
    assert.equal(proofreadResult.issues[0].replacement, "即使");

    assert.equal(capturedBodies.length, 2);
    assert.equal("temperature" in capturedBodies[0], false);
    assert.equal(capturedBodies[0].reasoning_effort, "none");
    assert.equal(capturedBodies[0].max_completion_tokens, 128);
    assert.deepEqual(capturedBodies[0].stop, ["\n\n"]);

    assert.equal("temperature" in capturedBodies[1], false);
    assert.equal(capturedBodies[1].reasoning_effort, "high");
    assert.ok(Number(capturedBodies[1].max_completion_tokens) > 512);
    assert.equal("stop" in capturedBodies[1], false);
  } finally {
    restoreFetch();
    restoreEnv();
  }
});

test("OpenAI Responses wireFormat maps separate thinking levels to reasoning.effort without temperature", async () => {
  const restoreEnv = clearAiCompletionEnv();
  const configRoot = await setupConfigRoot();
  await saveAiCompletionConfig(
    configRoot,
    JSON.stringify({
      enabled: true,
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-5",
      apiKey: "sk-resp",
      provider: "openai",
      wireFormat: "responses",
      completionThinkingLevel: "low",
      proofreadThinkingLevel: "xhigh"
    })
  );

  const capturedBodies: Array<Record<string, unknown>> = [];
  const restoreFetch = stubFetch(async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    capturedBodies.push(body);
    return new Response(JSON.stringify({ output_text: '{"issues":[]}' }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  });

  try {
    await completeAiInline(configRoot, { prefix: "Hello ", suffix: "", language: "markdown" });
    await proofreadAiParagraph(configRoot, { paragraph: "这是一段完全正常的文本。" });

    assert.equal(capturedBodies.length, 2);
    assert.equal("temperature" in capturedBodies[0], false);
    assert.deepEqual(capturedBodies[0].reasoning, { effort: "low" });
    assert.equal("temperature" in capturedBodies[1], false);
    assert.deepEqual(capturedBodies[1].reasoning, { effort: "xhigh" });
  } finally {
    restoreFetch();
    restoreEnv();
  }
});

test("completeAiInline automatically patches and retries once if a non-reasoning compatible endpoint rejects reasoning_effort with HTTP 400", async () => {
  const restoreEnv = clearAiCompletionEnv();
  const configRoot = await setupConfigRoot();
  await saveAiCompletionConfig(
    configRoot,
    JSON.stringify({
      enabled: true,
      baseUrl: "https://compat.example.com/v1",
      model: "legacy-non-reasoning",
      apiKey: "sk-compat",
      provider: "openai",
      completionThinkingLevel: "low"
    })
  );

  const attempts: Array<Record<string, unknown>> = [];
  const restoreFetch = stubFetch(async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    attempts.push(body);
    if (attempts.length === 1) {
      return new Response(
        JSON.stringify({ error: { message: "Unrecognized request argument supplied: reasoning_effort" } }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "fallback-ok" } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  });

  try {
    const res = await completeAiInline(configRoot, { prefix: "test ", suffix: "", language: "markdown" });
    assert.equal(res.completion, "fallback-ok");
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].reasoning_effort, "low");
    assert.equal("reasoning_effort" in attempts[1], false);
  } finally {
    restoreFetch();
    restoreEnv();
  }
});

async function setupTempApp() {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "blog-system-server-ai-"));
  const assetsRoot = path.join(tempRoot, "assets");
  const configRoot = path.join(tempRoot, "config");
  const contentRoot = path.join(tempRoot, "content");
  const projectsRoot = path.join(tempRoot, "projects");
  const editorConfigDir = path.join(configRoot, "editor");
  await fs.mkdir(path.join(contentRoot, "notes"), { recursive: true });
  await fs.mkdir(assetsRoot, { recursive: true });
  await fs.mkdir(editorConfigDir, { recursive: true });
  await fs.mkdir(projectsRoot, { recursive: true });

  await fs.writeFile(path.join(editorConfigDir, "snippets.json"), "[]\n", "utf8");
  await fs.writeFile(path.join(editorConfigDir, "keybindings.json"), "[]\n", "utf8");
  await fs.writeFile(path.join(tempRoot, "index.html"), "<!doctype html><title>Site Home</title>", "utf8");
  await fs.writeFile(path.join(tempRoot, "404.html"), "<!doctype html><title>Site 404</title>", "utf8");

  const app = createApp({
    contentRoot,
    editorConfigDir,
    adminUsername: "admin",
    adminPassword: "secret",
    sessionSecret: "test-secret",
    adminDistDir: tempRoot,
    siteDistDir: tempRoot,
    port: 0,
    npmCommand: process.platform === "win32" ? "npm.cmd" : "npm",
    projectRoot: tempRoot,
    projectsRoot,
    workspaceRoot: tempRoot,
    configRoot,
    assetsRoot
  });
  const agent = request.agent(app);

  await agent.post("/api/auth/login").send({ username: "admin", password: "secret" }).expect(200);

  return { tempRoot, configRoot, app, agent };
}

test("OpenCode Go Browser OAuth 2.0 distinguishes Personal vs Go Subscription workspaces, auto-selects Go org, sends coding-agent User-Agent, and routes per-model protocols", async () => {
  const restoreEnv = clearAiCompletionEnv();
  try {
    // Verify URL canonicalization never doubles `/console`
    assert.equal(
      resolveConsoleVerificationUrl(
        "https://opencode.ai/console",
        "/console/device?user_code=ABCD-1234"
      ),
      "https://opencode.ai/console/device?user_code=ABCD-1234"
    );
    assert.equal(
      resolveConsoleVerificationUrl("https://console.opencode.ai", "/device?user_code=WXYZ-9999"),
      "https://opencode.ai/console/device?user_code=WXYZ-9999"
    );

    // Verify per-model gateway protocol & effort clamping against live OpenCode Go rules:
    assert.equal(
      resolveOpenCodeGoGatewayTarget("https://opencode.ai/inference/go/openai/v1", "minimax-m3").url,
      "https://opencode.ai/inference/go/anthropic/v1/messages"
    );
    assert.equal(
      resolveOpenCodeGoGatewayTarget("https://opencode.ai/inference/go/openai/v1", "gemini-4-argon").url,
      "https://opencode.ai/inference/go/google/v1beta/models/gemini-4-argon:generateContent"
    );
    assert.equal(mapThinkingLevelForOpenCodeGoModel("kimi-k3", "medium"), "max");
    assert.equal(mapThinkingLevelForOpenCodeGoModel("mimo-v2.6-flash", "low"), undefined);
    assert.equal(mapThinkingLevelForOpenCodeGoModel("hy4-flash", "medium"), "high");
    assert.equal(mapThinkingLevelForOpenCodeGoModel("deepseek-v4-pro", "low"), "high");

    const { agent, configRoot } = await setupTempApp();

    let pollCount = 0;
    let inferenceCalls = 0;
    const seenInferenceHeaders: Array<Record<string, string>> = [];
    const seenInferenceBodies: Array<Record<string, unknown>> = [];
    const seenInferenceUrls: string[] = [];

    const restoreFetch = stubFetch(async (url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const reqOrgId = headers["x-org-id"];

      if (url === "https://opencode.ai/console/auth/device/code") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        assert.equal(body.client_id, OPENCODE_CLIENT_ID);
        assert.equal(body.supports_org_scope, true);
        return new Response(
          JSON.stringify({
            device_code: "dev_code_123",
            user_code: "GOAI-8848",
            verification_uri_complete: "/console/device?user_code=GOAI-8848",
            expires_in: 600,
            interval: 2
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url === "https://opencode.ai/console/auth/device/token") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (body.grant_type === "refresh_token") {
          assert.equal(body.refresh_token, "oc_refresh_1");
          assert.equal(body.client_id, OPENCODE_CLIENT_ID);
          return new Response(
            JSON.stringify({
              access_token: "oc_access_refreshed_2",
              refresh_token: "oc_refresh_2",
              expires_in: 3600
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        pollCount += 1;
        if (pollCount === 1) {
          return new Response(JSON.stringify({ error: "authorization_pending" }), {
            status: 400,
            headers: { "Content-Type": "application/json" }
          });
        }
        return new Response(
          JSON.stringify({
            access_token: "oc_access_1",
            refresh_token: "oc_refresh_1",
            expires_in: 3600
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url === "https://opencode.ai/console/api/user") {
        return new Response(JSON.stringify({ id: "usr_01", email: "researcher@example.edu" }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }

      if (url === "https://opencode.ai/console/api/orgs") {
        // Note: `org_personal` comes FIRST alphabetically, whereas `org_go_team` has the Go subscription!
        return new Response(
          JSON.stringify([
            { id: "org_personal", name: "Alpha Personal" },
            { id: "org_go_team", name: "Zeta Go Subscription" }
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url === "https://opencode.ai/console/api/v1/models") {
        if (reqOrgId === "org_personal") {
          // Personal workspace ONLY has `opencode` (pay-as-you-go), NO `opencode-go`!
          return new Response(
            JSON.stringify({
              opencode: {
                id: "opencode",
                name: "Alpha Personal / OpenCode",
                models: {}
              }
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        // `org_go_team` has active `opencode-go` subscription!
        return new Response(
          JSON.stringify({
            "opencode-go": {
              id: "opencode-go",
              name: "Zeta Go Subscription / Go",
              models: {
                "glm-5.3-flash": {
                  id: "glm-5.3-flash",
                  name: "GLM-5.3 Flash",
                  type: "chat",
                  recommended_api: "chat-completions",
                  api: {
                    "chat-completions": { base_url: "https://opencode.ai/inference/go/openai/v1" }
                  },
                  capabilities: { reasoning: { supported: true, effort: ["low", "high", "max"] } }
                },
                "minimax-m3": {
                  id: "minimax-m3",
                  name: "MiniMax-M3",
                  type: "chat",
                  recommended_api: "messages",
                  api: {
                    messages: { base_url: "https://opencode.ai/inference/go/anthropic/v1" }
                  },
                  capabilities: { reasoning: { supported: true, toggle: true } }
                }
              }
            }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url === "https://opencode.ai/inference/go/v1/usage") {
        if (reqOrgId === "org_personal") {
          return new Response(
            JSON.stringify({
              type: "error",
              error: { type: "EntitlementError", message: "OpenCode Go subscription required." }
            }),
            { status: 403, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            usage: {
              rolling: { status: "ok", percent: 12 },
              weekly: { status: "ok", percent: 28 },
              monthly: { status: "ok", percent: 40 }
            }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.startsWith("https://opencode.ai/inference/go/")) {
        inferenceCalls += 1;
        seenInferenceUrls.push(url);
        seenInferenceHeaders.push(headers);
        seenInferenceBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);

        // If routed to Personal org without Go subscription, simulate real Go 403 EntitlementError!
        if (reqOrgId === "org_personal") {
          return new Response(
            JSON.stringify({
              type: "error",
              error: { type: "EntitlementError", message: "OpenCode Go subscription required." }
            }),
            { status: 403, headers: { "Content-Type": "application/json" } }
          );
        }

        // Simulate token expiration 401 on the 2nd inference request to verify transparent OAuth refresh!
        if (inferenceCalls === 2 && headers.Authorization === "Bearer oc_access_1") {
          return new Response("token expired", { status: 401 });
        }

        if (url.endsWith("/anthropic/v1/messages")) {
          return new Response(
            JSON.stringify({
              content: [{ type: "text", text: " + \\gamma" }]
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }

        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    inferenceCalls === 1
                      ? " + \\beta$"
                      : '{"issues":[{"original":"的地得误用","replacement":"正确助词","reason":"助词不当","severity":"warning"}]}'
                }
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      throw new Error(`Unexpected URL in test: ${url}`);
    });

    try {
      await saveAiCompletionConfig(
        configRoot,
        JSON.stringify({
          enabled: true,
          baseUrl: "https://opencode.ai/inference/go/openai/v1",
          model: "glm-5.3-flash",
          provider: "opencode-go",
          completionThinkingLevel: "none",
          proofreadThinkingLevel: "xhigh"
        })
      );

      // 1. Start browser device-code flow
      const startRes = await agent.post("/api/ai/opencode-go/auth/start").expect(200);
      assert.equal(startRes.body.connected, false);
      assert.equal(startRes.body.pending.userCode, "GOAI-8848");

      // 2. First poll -> pending; second poll -> connected AND auto-selected `org_go_team` over `org_personal`!
      const poll1 = await agent.post("/api/ai/opencode-go/auth/poll").expect(200);
      assert.equal(poll1.body.state, "pending");

      const poll2 = await agent.post("/api/ai/opencode-go/auth/poll").expect(200);
      assert.equal(poll2.body.state, "connected");
      assert.equal(poll2.body.auth.orgId, "org_go_team");
      assert.equal(poll2.body.auth.orgName, "Zeta Go Subscription");
      assert.equal(poll2.body.auth.subscriptionStatus, "go-active");
      assert.equal(poll2.body.auth.usage.rolling.percent, 12);

      const personalEntry = poll2.body.auth.orgs.find((o: { id: string }) => o.id === "org_personal");
      const goEntry = poll2.body.auth.orgs.find((o: { id: string }) => o.id === "org_go_team");
      assert.equal(personalEntry.hasGoSubscription, false);
      assert.equal(goEntry.hasGoSubscription, true);

      // 3. Inline completion with `glm-5.3-flash`:
      //    - Sends `User-Agent: blog-system-workbench/0.1.0` + `x-opencode-session`
      //    - Clamps `"none"` -> `"low"` AND omits `stop` when reasoning is active!
      const inlineRes = await completeAiInline(configRoot, {
        prefix: "$\\alpha",
        suffix: "$ text",
        language: "latex"
      });
      assert.equal(inlineRes.completion, " + \\beta");
      assert.equal(seenInferenceHeaders[0]["User-Agent"], OPENCODE_USER_AGENT);
      assert.match(seenInferenceHeaders[0]["x-opencode-session"], /^blog-system-/);
      assert.equal(seenInferenceHeaders[0]["x-org-id"], "org_go_team");
      assert.equal(seenInferenceBodies[0].reasoning_effort, "none");
      assert.equal("stop" in seenInferenceBodies[0], true);
      assert.equal("temperature" in seenInferenceBodies[0], false);

      // 4. Paragraph proofread refreshes expired token (401 -> refresh -> 200) and sends `reasoning_effort: "max"`!
      const proofRes = await agent
        .post("/api/ai/proofread")
        .send({ paragraph: "本段包含的地得误用现象。" })
        .expect(200);
      assert.equal(proofRes.body.issues.length, 1);
      assert.equal(seenInferenceHeaders.at(-1)?.Authorization, "Bearer oc_access_refreshed_2");
      assert.equal(seenInferenceBodies.at(-1)?.reasoning_effort, "max");

      // 5. Switching to `minimax-m3` routes to `/inference/go/anthropic/v1/messages` WITHOUT `budget_tokens`!
      await saveAiCompletionConfig(
        configRoot,
        JSON.stringify({
          enabled: true,
          baseUrl: "https://opencode.ai/inference/go/openai/v1",
          model: "minimax-m3",
          provider: "opencode-go",
          completionThinkingLevel: "high",
          proofreadThinkingLevel: "high"
        })
      );
      const minimaxRes = await completeAiInline(configRoot, {
        prefix: "$x",
        suffix: "$",
        language: "latex"
      });
      assert.equal(minimaxRes.completion, " + \\gamma");
      assert.equal(
        seenInferenceUrls.at(-1),
        "https://opencode.ai/inference/go/anthropic/v1/messages"
      );
      assert.equal("thinking" in (seenInferenceBodies.at(-1) ?? {}), false);

      // 6. If user manually switches to `org_personal`, status reports `personal-only` and inference surfaces clear Go vs Personal message (NOT opaque "AI completion request failed.")!
      const switchedPersonal = await agent
        .post("/api/ai/opencode-go/auth/org")
        .send({ orgId: "org_personal" })
        .expect(200);
      assert.equal(switchedPersonal.body.subscriptionStatus, "personal-only");
      assert.match(String(switchedPersonal.body.statusMessage), /OpenCode Personal/);

      await assert.rejects(
        () => completeAiInline(configRoot, { prefix: "test", suffix: "", language: "markdown" }),
        (err: unknown) =>
          err instanceof ApiError &&
          err.status === 403 &&
          /OpenCode Personal/.test(err.message) &&
          /OpenCode Go/.test(err.message)
      );

      // 7. Logout clears session
      const logoutRes = await agent.post("/api/ai/opencode-go/auth/logout").expect(200);
      assert.equal(logoutRes.body.connected, false);
    } finally {
      restoreFetch();
    }
  } finally {
    restoreEnv();
  }
});

test("OpenCode Go never hijacks OpenCode Personal (opencode) from local CLI auth.json, while accepting explicit opencode-go entries", async () => {
  const restoreEnv = clearAiCompletionEnv();
  try {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-cli-auth-"));
    const cliAuthFile = path.join(tempDir, "auth.json");

    // 1. Only `"opencode"` (Personal!) is in `auth.json` -> MUST NOT report connected!
    await fs.writeFile(
      cliAuthFile,
      JSON.stringify({
        opencode: {
          type: "oauth",
          access: "personal_only_token",
          refresh: "personal_only_refresh",
          expires: Date.now() + 3600_000
        }
      }),
      "utf8"
    );
    process.env.OPENCODE_AUTH_FILE = cliAuthFile;

    const { agent } = await setupTempApp();
    const personalStatus = await agent.get("/api/ai/opencode-go/auth/status").expect(200);
    assert.equal(personalStatus.body.connected, false);
    assert.match(String(personalStatus.body.statusMessage), /OpenCode Personal/);

    // 2. Explicit `"opencode-go-console"` IS reused cleanly!
    await fs.writeFile(
      cliAuthFile,
      JSON.stringify({
        "opencode-go-console": {
          type: "oauth",
          access: "cli_oauth_access_token",
          refresh: "cli_oauth_refresh_token",
          expires: Date.now() + 3600_000,
          env: {
            OPENCODE_CONSOLE_EMAIL: "cli-user@opencode.ai",
            OPENCODE_CONSOLE_ORG_ID: "org_cli_1",
            OPENCODE_CONSOLE_ORG_NAME: "CLI Go Workspace"
          }
        }
      }),
      "utf8"
    );

    const goStatus = await agent.get("/api/ai/opencode-go/auth/status").expect(200);
    assert.equal(goStatus.body.connected, true);
    assert.equal(goStatus.body.source, "local-cli");
    assert.equal(goStatus.body.email, "cli-user@opencode.ai");
    assert.equal(goStatus.body.orgId, "org_cli_1");
  } finally {
    restoreEnv();
  }
});

test("Antigravity ACP supports zero-API-key Google OAuth browser login, configOptions discovery, env sanitization, and separate thought_level per task", async () => {
  const restoreEnv = clearAiCompletionEnv();
  const { agent, configRoot } = await setupTempApp();

  // Verify buildAgyEnv strips GEMINI_API_KEY and ELECTRON_RUN_AS_NODE, and standalone server strips "acp"
  const sanitized = buildAgyEnv({
    PATH: "/usr/bin",
    GEMINI_API_KEY: "should-strip",
    ELECTRON_RUN_AS_NODE: "1"
  });
  assert.equal(sanitized.GEMINI_API_KEY, undefined);
  assert.equal(sanitized.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(sanitized.AGY_CLI_DISABLE_AUTO_UPDATE, "1");
  assert.deepEqual(normalizeAcpLaunchArgs("C:\\bin\\agy_acp_server.exe", ["acp"]), []);

  await saveAiCompletionConfig(
    configRoot,
    JSON.stringify({
      enabled: true,
      baseUrl: "acp://agy",
      model: "gemini-2.5-pro",
      provider: "antigravity-acp",
      acpCommand: "agy",
      acpArgs: ["acp"],
      completionThinkingLevel: "none",
      proofreadThinkingLevel: "xhigh"
    })
  );

  const agyChoices = [
    { value: "Low", name: "Low" },
    { value: "Medium", name: "Medium" },
    { value: "High", name: "High" },
    { value: "Extra", name: "Extra" },
    { value: "Max", name: "Max" }
  ];
  assert.equal(resolveAcpThoughtLevelValue("none", agyChoices), "Low");
  assert.equal(resolveAcpThoughtLevelValue("medium", agyChoices), "Medium");
  assert.equal(resolveAcpThoughtLevelValue("high", agyChoices), "High");
  assert.equal(resolveAcpThoughtLevelValue("xhigh", agyChoices), "Max");

  let isAuthenticated = false;
  let capturedSpawnEnv: NodeJS.ProcessEnv | undefined;
  const setConfigCalls: Array<{ configId: string; value: string }> = [];

  setAcpSpawnFactoryForTests((_cmd, _args, options) => {
    capturedSpawnEnv = options.env;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const emitter = new EventEmitter();
    let killed = false;
    let buf = "";

    stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx = buf.indexOf("\n");
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        idx = buf.indexOf("\n");
        if (!line) continue;
        const msg = JSON.parse(line) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
        };

        if (msg.method === "initialize" && msg.id !== undefined) {
          stdout.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: "agy", title: "Google Antigravity", version: "1.5.25" },
                authMethods: [
                  { id: "oauth-personal", name: "Log in with Google" },
                  { id: "oauth-business", name: "Log in with Gemini Enterprise" }
                ]
              }
            })}\n`
          );
        } else if (msg.method === "authenticate" && msg.id !== undefined) {
          assert.equal(msg.params?.methodId, "oauth-personal");
          isAuthenticated = true;
          stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`);
        } else if (msg.method === "session/new" && msg.id !== undefined) {
          if (!isAuthenticated) {
            stdout.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32000, message: "Authentication required" }
              })}\n`
            );
            continue;
          }
          stdout.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                sessionId: "sess_agy_1",
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    currentValue: "gemini-2.5-flash",
                    options: [
                      { value: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
                      { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }
                    ]
                  },
                  {
                    id: "thought_level",
                    name: "Thinking level",
                    category: "thought_level",
                    currentValue: "Medium",
                    options: agyChoices
                  }
                ]
              }
            })}\n`
          );
        } else if (msg.method === "session/set_config_option" && msg.id !== undefined) {
          setConfigCalls.push({
            configId: String(msg.params?.configId ?? ""),
            value: String(msg.params?.value ?? "")
          });
          stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`);
        } else if (msg.method === "session/prompt" && msg.id !== undefined) {
          const promptBlocks = (msg.params?.prompt ?? []) as Array<{ text?: string }>;
          const promptText = promptBlocks.map((b) => b.text ?? "").join("");
          const replyText = promptText.includes("<target_paragraph>")
            ? '{"issues":[{"original":"既使","replacement":"即使","reason":"错别字修正","severity":"error"}]}'
            : "\\int_0^1 x^2 \\, dx";
          stdout.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "sess_agy_1",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: replyText }
                }
              }
            })}\n`
          );
          stdout.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { stopReason: "end_turn" }
            })}\n`
          );
        }
      }
    });

    const proc: AcpProcessLike = {
      stdin,
      stdout,
      stderr,
      get killed() {
        return killed;
      },
      kill() {
        killed = true;
        emitter.emit("exit", 0, null);
        return true;
      },
      on(event, listener) {
        emitter.on(event, listener as (...args: unknown[]) => void);
        return proc;
      }
    };
    return proc;
  });

  try {
    const preStatus = await agent.post("/api/ai/acp/status").send({}).expect(200);
    assert.equal(preStatus.body.installed, true);
    assert.equal(preStatus.body.authenticated, false);
    assert.equal(preStatus.body.runtimeMode, "acp-stdio");
    assert.equal(preStatus.body.authMethods[0].id, "oauth-personal");
    assert.equal(capturedSpawnEnv?.GEMINI_API_KEY, undefined);

    const loginRes = await agent
      .post("/api/ai/acp/login")
      .send({ methodId: "oauth-personal" })
      .expect(200);
    assert.equal(loginRes.body.authenticated, true);
    assert.equal(loginRes.body.status.models.length, 2);
    assert.equal(loginRes.body.status.thoughtLevels.length, 5);

    setConfigCalls.length = 0;
    const completion = await completeAiInline(configRoot, {
      prefix: "Compute $",
      suffix: "$",
      language: "latex"
    });
    assert.equal(completion.completion, "\\int_0^1 x^2 \\, dx");
    assert.deepEqual(setConfigCalls, [
      { configId: "model", value: "gemini-2.5-pro" },
      { configId: "thought_level", value: "Low" }
    ]);

    setConfigCalls.length = 0;
    const proofread = await proofreadAiParagraph(configRoot, {
      paragraph: "既使在无穷维空间中，该收敛界依然成立。"
    });
    assert.equal(proofread.issues.length, 1);
    assert.equal(proofread.issues[0].replacement, "即使");
    assert.deepEqual(setConfigCalls, [
      { configId: "model", value: "gemini-2.5-pro" },
      { configId: "thought_level", value: "Max" }
    ]);
  } finally {
    resetManagedAcpConnection();
    setAcpSpawnFactoryForTests(null);
    restoreEnv();
  }
});

test("Antigravity CLI < 1.5 (code=2 unexpected argument \"acp\") seamlessly falls back to agy --print with model-effort variants and upgrades via agy update", async () => {
  const restoreEnv = clearAiCompletionEnv();
  const { agent, configRoot } = await setupTempApp();

  const exactUserError =
    'Antigravity ACP process exited (code=2, signal=null): Error: unexpected argument "acp". Prompts are read only from -p/--print, -i/--prompt-interactive, or stdin, so this argument would have been ignored.';
  assert.equal(isLegacyAgyNoAcpSubcommandError(exactUserError), true);

  const parsedCatalog = parseLegacyAgyModelsOutput(
    [
      "gemini-3.8-flash-low\tGemini 3.8 Flash (Low)",
      "gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)",
      "gemini-3.8-flash-high\tGemini 3.8 Flash (High)",
      "claude-sonnet-5-5-max\tClaude Sonnet 5.5 (Max)",
      "gpt-oss-120b-medium\tGPT-OSS 120B"
    ].join("\n")
  );
  assert.deepEqual(
    parsedCatalog.models.map((m) => m.value),
    ["gemini-3.8-flash", "claude-sonnet-5-5", "gpt-oss-120b-medium"]
  );

  await saveAiCompletionConfig(
    configRoot,
    JSON.stringify({
      enabled: true,
      baseUrl: "acp://agy",
      model: "gemini-3.8-flash",
      provider: "antigravity-acp",
      acpCommand: "agy",
      acpArgs: ["acp"],
      completionThinkingLevel: "none",
      proofreadThinkingLevel: "high"
    })
  );

  let upgradedTo15 = false;
  const printInvocations: string[][] = [];

  setAcpSpawnFactoryForTests((_cmd, args) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const emitter = new EventEmitter();
    let killed = false;

    const proc: AcpProcessLike = {
      stdin,
      stdout,
      stderr,
      get killed() {
        return killed;
      },
      kill() {
        killed = true;
        emitter.emit("close", 0, null);
        return true;
      },
      on(event, listener) {
        emitter.on(event, listener as (...args: unknown[]) => void);
        return proc;
      }
    };

    if (args[0] === "acp") {
      if (!upgradedTo15) {
        queueMicrotask(() => {
          stderr.write(
            'Error: unexpected argument "acp". Prompts are read only from -p/--print, -i/--prompt-interactive, or stdin, so this argument would have been ignored.\n'
          );
          emitter.emit("close", 2, null);
        });
        return proc;
      }

      // Upgraded to 1.5.25 -> speaks native ACP JSON-RPC!
      let buf = "";
      stdin.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        let idx = buf.indexOf("\n");
        while (idx >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          idx = buf.indexOf("\n");
          if (!line) continue;
          const msg = JSON.parse(line) as { id?: number; method?: string };
          if (msg.method === "initialize" && msg.id !== undefined) {
            stdout.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "agy", title: "Google Antigravity", version: "1.5.25" },
                  authMethods: [{ id: "oauth-personal", name: "Log in with Google" }]
                }
              })}\n`
            );
          } else if (msg.method === "session/new" && msg.id !== undefined) {
            stdout.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  sessionId: "sess_upgraded",
                  configOptions: [
                    {
                      id: "model",
                      name: "Model",
                      category: "model",
                      currentValue: "gemini-4-argon",
                      options: [{ value: "gemini-4-argon", name: "Gemini 4 Argon" }]
                    }
                  ]
                }
              })}\n`
            );
          }
        }
      });
      return proc;
    }

    if (args[0] === "--version") {
      queueMicrotask(() => {
        stdout.write("1.4.3\n");
        emitter.emit("close", 0, null);
      });
      return proc;
    }

    if (args[0] === "models") {
      queueMicrotask(() => {
        stdout.write(
          [
            "gemini-3.8-flash-low\tGemini 3.8 Flash (Low)",
            "gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)",
            "gemini-3.8-flash-high\tGemini 3.8 Flash (High)"
          ].join("\n") + "\n"
        );
        emitter.emit("close", 0, null);
      });
      return proc;
    }

    if (args[0] === "update") {
      upgradedTo15 = true;
      queueMicrotask(() => {
        stdout.write("Updated agy from 1.4.3 to 1.5.25\n");
        emitter.emit("close", 0, null);
      });
      return proc;
    }

    if (args.includes("--print")) {
      printInvocations.push([...args]);
      // Simulate agy 1.4.3 rejecting `--disable-slash-commands` on first try to prove auto-flag fallback!
      if (args.includes("--disable-slash-commands")) {
        queueMicrotask(() => {
          stderr.write("Error: unknown flag: --disable-slash-commands\n");
          emitter.emit("close", 2, null);
        });
        return proc;
      }
      const printIdx = args.indexOf("--print");
      const promptText = args[printIdx + 1] ?? "";
      queueMicrotask(() => {
        const reply = promptText.includes("<target_paragraph>")
          ? '{"issues":[{"original":"错字","replacement":"正字","reason":"修正笔误","severity":"error"}]}'
          : "\\sum_{n=1}^{\\infty} a_n";
        stdout.write(reply);
        emitter.emit("close", 0, null);
      });
      return proc;
    }

    queueMicrotask(() => emitter.emit("close", 0, null));
    return proc;
  });

  try {
    // 1. `/api/ai/acp/status` detects code=2 `unexpected argument "acp"` and seamlessly switches to `cli-print`!
    const statusRes = await agent.post("/api/ai/acp/status").send({}).expect(200);
    assert.equal(statusRes.body.installed, true);
    assert.equal(statusRes.body.authenticated, true);
    assert.equal(statusRes.body.runtimeMode, "cli-print");
    assert.equal(statusRes.body.supportsUpgrade, true);
    assert.equal(statusRes.body.agentVersion, "1.4.3");
    assert.equal(statusRes.body.models[0].value, "gemini-3.8-flash");

    // 2. Inline completion (`completionThinkingLevel: "none"`) maps to `gemini-3.8-flash-low`, strips unsupported `--disable-slash-commands`, and puts `--print` immediately before prompt!
    const inlineOut = await completeAiInline(configRoot, {
      prefix: "Series $",
      suffix: "$",
      language: "latex"
    });
    assert.equal(inlineOut.completion, "\\sum_{n=1}^{\\infty} a_n");
    const successfulInlineArgs = printInvocations.at(-1) ?? [];
    assert.equal(successfulInlineArgs[0], "--model");
    assert.equal(successfulInlineArgs[1], "gemini-3.8-flash-low");
    assert.equal(successfulInlineArgs[2], "--print");

    // 3. Paragraph proofread (`proofreadThinkingLevel: "high"`) maps to `gemini-3.8-flash-high` without retrying stripped flag!
    const beforeCount = printInvocations.length;
    const proofOut = await proofreadAiParagraph(configRoot, {
      paragraph: "这里有一个错字需要修正。"
    });
    assert.equal(proofOut.issues.length, 1);
    assert.equal(proofOut.issues[0].replacement, "正字");
    assert.equal(printInvocations.length, beforeCount + 1);
    assert.equal(printInvocations.at(-1)?.[1], "gemini-3.8-flash-high");

    // 4. One-click `/api/ai/acp/upgrade` runs `agy update` and upgrades runtime to native `acp-stdio`!
    const upgradeRes = await agent.post("/api/ai/acp/upgrade").send({}).expect(200);
    assert.equal(upgradeRes.body.ok, true);
    assert.equal(upgradeRes.body.status.runtimeMode, "acp-stdio");
    assert.equal(upgradeRes.body.status.agentVersion, "1.5.25");
  } finally {
    resetManagedAcpConnection();
    setAcpSpawnFactoryForTests(null);
    restoreEnv();
  }
});

test("parseProofreadIssuesFromModelOutput resolves exact offsets and filters hallucinations", () => {
  const paragraph = "这里有一个明显的错别字，而且公式 $\\alpa + 1$ 拼写有误。";
  const parsed = parseProofreadIssuesFromModelOutput(
    paragraph,
    `<think>checking...</think>\n\`\`\`json
{
  "issues": [
    { "original": "不存在的词", "replacement": "略", "reason": "幻觉词" },
    { "original": "\\\\alpa", "replacement": "\\\\alpha", "reason": "LaTeX 希腊字母命令拼写错误", "severity": "error" }
  ]
}
\`\`\``
  );
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].original, "\\alpa");
  assert.equal(parsed[0].replacement, "\\alpha");
  assert.equal(paragraph.slice(parsed[0].offsetFrom, parsed[0].offsetTo), "\\alpa");
  assert.equal(trimCompletionBoundaryOverlap("x + 1$", "$a = ", "$ text"), "x + 1");
});

test("SSE /api/ai/completion/stream streams progressive chunks, halts early on singleLine newline, persists all limit fields, and caches repeat proofreads", async () => {
  const restoreEnv = clearAiCompletionEnv();
  const { agent, configRoot } = await setupTempApp();

  const saved = await saveAiCompletionConfig(
    configRoot,
    JSON.stringify({
      enabled: true,
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-5-mini",
      apiKey: "sk-stream",
      provider: "openai",
      maxTokens: 128,
      proofreadMaxTokens: 384,
      inlinePrefixChars: 640,
      inlineSuffixChars: 160,
      inlineDebounceMs: 120,
      proofreadContextChars: 200,
      proofreadMaxParagraphChars: 2800,
      proofreadIdleDebounceMs: 1200,
      proofreadExitDebounceMs: 180,
      completionThinkingLevel: "none",
      proofreadThinkingLevel: "low"
    })
  );
  assert.equal(saved.value.inlineDebounceMs, 120);
  assert.equal(saved.value.proofreadMaxTokens, 384);
  assert.equal(saved.value.inlinePrefixChars, 640);

  let proofreadFetchCalls = 0;
  let streamBodyCaptured: Record<string, unknown> | null = null;

  const restoreFetch = stubFetch(async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const bodyStr = JSON.stringify(body);
    if (bodyStr.includes("<target_paragraph>")) {
      proofreadFetchCalls += 1;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '{"issues":[{"original":"既使","replacement":"即使","reason":"错别字","severity":"error"}]}'
              }
            }
          ]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    streamBodyCaptured = body;
    const encoder = new TextEncoder();
    const sseChunks = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: "二元" } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "正态分布" } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "\n多余的第二行不应继续输出" } }] })}\n\n`,
      "data: [DONE]\n\n"
    ];
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of sseChunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      }
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" }
    });
  });

  try {
    const deltas: string[] = [];
    const directStream = await streamAiInlineCompletion(
      configRoot,
      {
        prefix: "显然 $(X,Y)$ 服从",
        suffix: "，即证。",
        language: "markdown",
        singleLine: true
      },
      {
        onDelta: (t) => deltas.push(t)
      }
    );
    assert.equal(directStream.completion, "二元正态分布");
    assert.deepEqual(deltas, ["二元", "二元正态分布"]);
    assert.ok(streamBodyCaptured);
    assert.equal((streamBodyCaptured as Record<string, unknown>).stream, true);
    assert.deepEqual((streamBodyCaptured as Record<string, unknown>).stop, ["\n"]);
    assert.equal((streamBodyCaptured as Record<string, unknown>).max_completion_tokens, 64);

    // Verify KV-cache-friendly prompt ordering (<suffix> precedes <prefix>)
    const userMsg = ((streamBodyCaptured as { messages: Array<{ content: string }> }).messages[1]?.content) ?? "";
    assert.ok(userMsg.indexOf("<suffix>") < userMsg.indexOf("<prefix>"));

    // Verify HTTP SSE endpoint /api/ai/completion/stream
    const sseRes = await agent
      .post("/api/ai/completion/stream")
      .send({
        prefix: "显然 $(X,Y)$ 服从",
        suffix: "，即证。",
        language: "markdown",
        singleLine: true
      })
      .expect(200);
    assert.match(String(sseRes.headers["content-type"]), /text\/event-stream/);
    assert.match(sseRes.text, /"done":true,"completion":"二元正态分布"/);

    // Verify server-side proofread LRU cache serves repeat paragraph scan in 0 upstream calls
    const p1 = await proofreadAiParagraph(configRoot, {
      paragraph: "既使在有限样本下，该估计仍然无偏。"
    });
    const p2 = await proofreadAiParagraph(configRoot, {
      paragraph: "既使在有限样本下，该估计仍然无偏。"
    });
    assert.equal(p1.issues.length, 1);
    assert.equal(p2.issues.length, 1);
    assert.equal(proofreadFetchCalls, 1);
  } finally {
    restoreFetch();
    restoreEnv();
  }
});

test("proofreadRules persists custom rules, injects active rules into prompt, invalidates cache on rule edits, and skips LLM when 0 rules are active", async () => {
  const restoreEnv = clearAiCompletionEnv();
  const configRoot = await setupConfigRoot();

  await assert.rejects(
    () =>
      saveAiCompletionConfig(
        configRoot,
        JSON.stringify({
          enabled: true,
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-5-mini",
          proofreadRules: "not-an-array"
        })
      ),
    ConfigValidationError
  );

  const saved = await saveAiCompletionConfig(
    configRoot,
    JSON.stringify({
      enabled: true,
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-5-mini",
      apiKey: "sk-rules",
      provider: "openai",
      proofreadRules: [
        { id: "r-term", text: "统一将 RL 强化学习中的“回报函数”审校为“奖励函数”", enabled: true },
        { id: "r-off", text: "已禁用的规则不应出现在提示词中", enabled: false }
      ]
    })
  );
  assert.equal(saved.value.proofreadRules?.length, 2);
  assert.equal(saved.value.proofreadRules?.[0].id, "r-term");
  assert.equal(saved.value.proofreadRules?.[1].enabled, false);

  const systemPrompts: string[] = [];
  const restoreFetch = stubFetch(async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      messages?: Array<{ role: string; content: string }>;
    };
    const sys = body.messages?.find((m) => m.role === "system")?.content ?? "";
    systemPrompts.push(sys);
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content:
                '{"issues":[{"original":"回报函数","replacement":"奖励函数","reason":"统一术语","severity":"suggestion"}]}'
            }
          }
        ]
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  });

  try {
    const first = await proofreadAiParagraph(configRoot, {
      paragraph: "在马尔可夫决策过程中，回报函数决定了最优策略。"
    });
    assert.equal(first.issues.length, 1);
    assert.equal(first.issues[0].replacement, "奖励函数");
    assert.equal(systemPrompts.length, 1);
    assert.match(systemPrompts[0], /统一将 RL 强化学习中的“回报函数”审校为“奖励函数”/);
    assert.doesNotMatch(systemPrompts[0], /已禁用的规则不应出现在提示词中/);

    // Repeat scan with identical rules hits server cache (0 extra fetch calls)
    const cached = await proofreadAiParagraph(configRoot, {
      paragraph: "在马尔可夫决策过程中，回报函数决定了最优策略。"
    });
    assert.equal(cached.issues.length, 1);
    assert.equal(systemPrompts.length, 1);

    // Modifying rules invalidates cache and triggers a fresh scan with updated rules
    await saveAiCompletionConfig(
      configRoot,
      JSON.stringify({
        ...saved.value,
        proofreadRules: [
          { id: "r-latex", text: "仅检查 LaTeX 数学公式闭合与命令拼写错误", enabled: true }
        ]
      })
    );
    await proofreadAiParagraph(configRoot, {
      paragraph: "在马尔可夫决策过程中，回报函数决定了最优策略。"
    });
    assert.equal(systemPrompts.length, 2);
    assert.match(systemPrompts[1], /仅检查 LaTeX 数学公式闭合与命令拼写错误/);
    assert.doesNotMatch(systemPrompts[1], /回报函数/);

    // Disabling or deleting all rules skips upstream LLM requests completely
    await saveAiCompletionConfig(
      configRoot,
      JSON.stringify({
        ...saved.value,
        proofreadRules: []
      })
    );
    const skipped = await proofreadAiParagraph(configRoot, {
      paragraph: "在马尔可夫决策过程中，回报函数决定了最优策略。"
    });
    assert.deepEqual(skipped.issues, []);
    assert.equal(systemPrompts.length, 2);
  } finally {
    restoreFetch();
    restoreEnv();
  }
});
