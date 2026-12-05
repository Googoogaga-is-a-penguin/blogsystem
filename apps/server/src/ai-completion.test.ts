import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import request from "supertest";

import {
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
  trimCompletionBoundaryOverlap
} from "./ai-completion-service.js";
import { createApp } from "./app.js";
import { ApiError, ConfigValidationError } from "./errors.js";
import {
  resetOpenCodeGoPendingGrantsForTests,
  resolveConsoleVerificationUrl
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

    // 1. Inline completion uses completionThinkingLevel ("none") + max_completion_tokens, NO temperature!
    assert.equal("temperature" in capturedBodies[0], false);
    assert.equal(capturedBodies[0].reasoning_effort, "none");
    assert.equal(capturedBodies[0].max_completion_tokens, 128);
    assert.deepEqual(capturedBodies[0].stop, ["\n\n"]);

    // 2. Paragraph proofread uses proofreadThinkingLevel ("high") + extra reasoning token reserve, NO temperature!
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

test("OpenCode Go Browser OAuth 2.0 Device Flow, token refresh, org scoping, model catalog, and zero-API-key inference", async () => {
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

    const { agent, configRoot } = await setupTempApp();

    let pollCount = 0;
    let inferenceCalls = 0;
    const seenInferenceHeaders: Array<Record<string, string>> = [];
    const seenInferenceBodies: Array<Record<string, unknown>> = [];
    const seenInferenceUrls: string[] = [];

    const restoreFetch = stubFetch(async (url, init) => {
      if (url === "https://opencode.ai/console/auth/device/code") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        assert.equal(body.client_id, "opencode-cli");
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
        return new Response(
          JSON.stringify([
            { id: "org_alpha", name: "Alpha Lab" },
            { id: "org_beta", name: "Beta Studio" }
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url === "https://opencode.ai/inference/go/v1/models") {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "glm-5.3-flash",
                name: "GLM-5.3 Flash",
                reasoning: true,
                capabilities: { reasoning: { effort: ["low", "high", "max"] } }
              },
              {
                id: "kimi-k3",
                name: "Kimi K3",
                reasoning: true
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.startsWith("https://opencode.ai/inference/go/")) {
        inferenceCalls += 1;
        seenInferenceUrls.push(url);
        seenInferenceHeaders.push((init?.headers ?? {}) as Record<string, string>);
        seenInferenceBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);

        // Simulate token expiration 401 on the 2nd inference request to verify transparent OAuth refresh!
        if (inferenceCalls === 2 && seenInferenceHeaders.at(-1)?.Authorization === "Bearer oc_access_1") {
          return new Response("token expired", { status: 401 });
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
      // 1. Before linking in browser, OpenCode Go rejects with 401 instructing browser link.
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

      await assert.rejects(
        () => completeAiInline(configRoot, { prefix: "$a", suffix: "$", language: "latex" }),
        (err: unknown) => err instanceof ApiError && err.status === 401
      );

      // 2. Start browser device-code flow
      const startRes = await agent.post("/api/ai/opencode-go/auth/start").expect(200);
      assert.equal(startRes.body.connected, false);
      assert.equal(startRes.body.pending.userCode, "GOAI-8848");
      assert.equal(
        startRes.body.pending.verificationUrl,
        "https://opencode.ai/console/device?user_code=GOAI-8848"
      );

      // 3. First poll -> pending; second poll -> connected!
      const poll1 = await agent.post("/api/ai/opencode-go/auth/poll").expect(200);
      assert.equal(poll1.body.state, "pending");

      const poll2 = await agent.post("/api/ai/opencode-go/auth/poll").expect(200);
      assert.equal(poll2.body.state, "connected");
      assert.equal(poll2.body.auth.connected, true);
      assert.equal(poll2.body.auth.email, "researcher@example.edu");
      assert.equal(poll2.body.auth.orgId, "org_alpha");

      // 4. Switch organization
      const switched = await agent
        .post("/api/ai/opencode-go/auth/org")
        .send({ orgId: "org_beta" })
        .expect(200);
      assert.equal(switched.body.orgId, "org_beta");
      assert.equal(switched.body.orgName, "Beta Studio");

      // 5. Discover live Go subscription models
      const modelsRes = await agent.get("/api/ai/opencode-go/models").expect(200);
      assert.equal(modelsRes.body.source, "live");
      assert.equal(modelsRes.body.models[0].id, "glm-5.3-flash");

      // 6. Inline completion with `glm-5.3-flash`:
      //    `completionThinkingLevel: "none"` clamps to `"low"` (GLM-5.3 thinking-only),
      //    never sends `thinking` alongside `reasoning_effort`, and never sends `temperature`!
      const inlineRes = await completeAiInline(configRoot, {
        prefix: "$\\alpha",
        suffix: "$ text",
        language: "latex"
      });
      assert.equal(inlineRes.completion, " + \\beta");
      assert.equal(
        seenInferenceUrls[0],
        "https://opencode.ai/inference/go/openai/v1/chat/completions"
      );
      assert.equal(seenInferenceHeaders[0].Authorization, "Bearer oc_access_1");
      assert.equal(seenInferenceHeaders[0]["x-opencode-org-id"], "org_beta");
      assert.equal(seenInferenceHeaders[0]["x-org-id"], "org_beta");
      assert.match(seenInferenceHeaders[0]["x-opencode-session"], /^blog-system-/);
      assert.equal(seenInferenceBodies[0].reasoning_effort, "low");
      assert.equal("thinking" in seenInferenceBodies[0], false);
      assert.equal("temperature" in seenInferenceBodies[0], false);

      // 7. Paragraph proofread triggers 401 -> refreshes token to `oc_access_refreshed_2` -> succeeds with `reasoning_effort: "max"`!
      const proofRes = await agent
        .post("/api/ai/proofread")
        .send({ paragraph: "本段包含的地得误用现象。" })
        .expect(200);
      assert.equal(proofRes.body.issues.length, 1);
      assert.equal(seenInferenceHeaders.at(-1)?.Authorization, "Bearer oc_access_refreshed_2");
      assert.equal(seenInferenceBodies.at(-1)?.reasoning_effort, "max");
      assert.equal("temperature" in (seenInferenceBodies.at(-1) ?? {}), false);

      // 8. Logout clears session
      const logoutRes = await agent.post("/api/ai/opencode-go/auth/logout").expect(200);
      assert.equal(logoutRes.body.connected, false);
    } finally {
      restoreFetch();
    }
  } finally {
    restoreEnv();
  }
});

test("OpenCode Go automatically reuses local CLI auth.json OAuth session when present", async () => {
  const restoreEnv = clearAiCompletionEnv();
  try {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-cli-auth-"));
    const cliAuthFile = path.join(tempDir, "auth.json");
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
            OPENCODE_CONSOLE_ORG_NAME: "CLI Workspace"
          }
        }
      }),
      "utf8"
    );
    process.env.OPENCODE_AUTH_FILE = cliAuthFile;

    const { agent } = await setupTempApp();
    const status = await agent.get("/api/ai/opencode-go/auth/status").expect(200);
    assert.equal(status.body.connected, true);
    assert.equal(status.body.source, "local-cli");
    assert.equal(status.body.email, "cli-user@opencode.ai");
    assert.equal(status.body.orgId, "org_cli_1");
  } finally {
    restoreEnv();
  }
});

test("Antigravity ACP supports zero-API-key Google OAuth browser login, configOptions discovery, and separate thought_level per task", async () => {
  const restoreEnv = clearAiCompletionEnv();
  const { agent, configRoot } = await setupTempApp();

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

  // Unit check on thought_level option value mapping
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
                agentInfo: { name: "agy", title: "Google Antigravity", version: "1.4.0" },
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
    // 1. Before browser login, status reports installed=true, authenticated=false, with Google OAuth methods!
    const preStatus = await agent.post("/api/ai/acp/status").send({}).expect(200);
    assert.equal(preStatus.body.installed, true);
    assert.equal(preStatus.body.authenticated, false);
    assert.equal(preStatus.body.authMethods[0].id, "oauth-personal");
    assert.equal(capturedSpawnEnv?.GEMINI_API_KEY, undefined);

    // 2. Trigger browser Google OAuth via /api/ai/acp/login (`authenticate` -> `oauth-personal`)
    const loginRes = await agent
      .post("/api/ai/acp/login")
      .send({ methodId: "oauth-personal" })
      .expect(200);
    assert.equal(loginRes.body.authenticated, true);
    assert.equal(loginRes.body.status.models.length, 2);
    assert.equal(loginRes.body.status.thoughtLevels.length, 5);

    // 3. Inline completion sets `model: gemini-2.5-pro` and `thought_level: Low`!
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

    // 4. Paragraph proofreading sets `model: gemini-2.5-pro` and `thought_level: Max`!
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
