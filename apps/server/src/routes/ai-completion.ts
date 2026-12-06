import { Router } from "express";

import {
  completeAiInline,
  inspectAntigravityAcp,
  loadAiCompletionConfig,
  proofreadAiParagraph,
  resolveAiCompletionStatus,
  saveAiCompletionConfig,
  testAiConnection,
  triggerAntigravityAcpLogin,
  triggerAntigravityAcpUpgrade
} from "../ai-completion-service.js";
import {
  getOpenCodeGoAuthStatus,
  listOpenCodeGoModels,
  logoutOpenCodeGo,
  pollOpenCodeGoDeviceAuth,
  selectOpenCodeGoOrg,
  startOpenCodeGoDeviceAuth
} from "../opencode-go-auth.js";

export interface AiCompletionRouterDeps {
  configRoot: string;
  workspaceRoot?: string;
}

export function createAiCompletionRouter(deps: AiCompletionRouterDeps) {
  const router = Router();

  router.post("/api/ai/completion", async (req, res, next) => {
    try {
      const { prefix, suffix, language } = req.body as {
        prefix?: unknown;
        suffix?: unknown;
        language?: unknown;
      };

      if (typeof prefix !== "string" || typeof suffix !== "string") {
        res.status(400).json({ error: "prefix and suffix are required." });
        return;
      }

      if (language !== "markdown" && language !== "latex") {
        res.status(400).json({ error: 'language must be "markdown" or "latex".' });
        return;
      }

      res.json(
        await completeAiInline(
          deps.configRoot,
          { prefix, suffix, language },
          { workspaceRoot: deps.workspaceRoot }
        )
      );
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/ai/proofread", async (req, res, next) => {
    try {
      const { paragraph, contextBefore, contextAfter } = req.body as {
        paragraph?: unknown;
        contextBefore?: unknown;
        contextAfter?: unknown;
      };

      if (typeof paragraph !== "string") {
        res.status(400).json({ error: "paragraph is required." });
        return;
      }

      if (contextBefore !== undefined && typeof contextBefore !== "string") {
        res.status(400).json({ error: "contextBefore must be a string when provided." });
        return;
      }

      if (contextAfter !== undefined && typeof contextAfter !== "string") {
        res.status(400).json({ error: "contextAfter must be a string when provided." });
        return;
      }

      res.json(
        await proofreadAiParagraph(
          deps.configRoot,
          { paragraph, contextBefore, contextAfter },
          { workspaceRoot: deps.workspaceRoot }
        )
      );
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/ai/test", async (req, res, next) => {
    try {
      const { raw } = (req.body ?? {}) as { raw?: unknown };
      if (raw !== undefined && typeof raw !== "string") {
        res.status(400).json({ error: "raw must be a string when provided." });
        return;
      }

      res.json(
        await testAiConnection(deps.configRoot, raw, {
          workspaceRoot: deps.workspaceRoot
        })
      );
    } catch (error) {
      next(error);
    }
  });

  // --- OpenCode Go Browser OAuth Device Authorization & Live Catalog ---

  router.get("/api/ai/opencode-go/auth/status", async (_req, res, next) => {
    try {
      res.json(await getOpenCodeGoAuthStatus(deps.configRoot));
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/ai/opencode-go/auth/start", async (_req, res, next) => {
    try {
      res.json(await startOpenCodeGoDeviceAuth(deps.configRoot));
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/ai/opencode-go/auth/poll", async (_req, res, next) => {
    try {
      res.json(await pollOpenCodeGoDeviceAuth(deps.configRoot));
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/ai/opencode-go/auth/org", async (req, res, next) => {
    try {
      const { orgId } = (req.body ?? {}) as { orgId?: unknown };
      if (typeof orgId !== "string" || !orgId.trim()) {
        res.status(400).json({ error: "orgId is required." });
        return;
      }
      res.json(await selectOpenCodeGoOrg(deps.configRoot, orgId.trim()));
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/ai/opencode-go/auth/logout", async (_req, res, next) => {
    try {
      res.json(await logoutOpenCodeGo(deps.configRoot));
    } catch (error) {
      next(error);
    }
  });

  router.get("/api/ai/opencode-go/models", async (_req, res, next) => {
    try {
      res.json(await listOpenCodeGoModels(deps.configRoot));
    } catch (error) {
      next(error);
    }
  });

  // --- Antigravity ACP / CLI Headless Print Compatibility & Upgrade ---

  router.post("/api/ai/acp/status", async (req, res, next) => {
    try {
      const { acpCommand, acpArgs } = (req.body ?? {}) as {
        acpCommand?: unknown;
        acpArgs?: unknown;
      };
      if (acpCommand !== undefined && typeof acpCommand !== "string") {
        res.status(400).json({ error: "acpCommand must be a string when provided." });
        return;
      }
      if (
        acpArgs !== undefined &&
        (!Array.isArray(acpArgs) || !acpArgs.every((item) => typeof item === "string"))
      ) {
        res.status(400).json({ error: "acpArgs must be an array of strings when provided." });
        return;
      }
      res.json(
        await inspectAntigravityAcp(
          deps.configRoot,
          { acpCommand, acpArgs },
          { workspaceRoot: deps.workspaceRoot }
        )
      );
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/ai/acp/login", async (req, res, next) => {
    try {
      const { methodId, acpCommand, acpArgs } = (req.body ?? {}) as {
        methodId?: unknown;
        acpCommand?: unknown;
        acpArgs?: unknown;
      };
      if (methodId !== undefined && typeof methodId !== "string") {
        res.status(400).json({ error: "methodId must be a string when provided." });
        return;
      }
      if (acpCommand !== undefined && typeof acpCommand !== "string") {
        res.status(400).json({ error: "acpCommand must be a string when provided." });
        return;
      }
      if (
        acpArgs !== undefined &&
        (!Array.isArray(acpArgs) || !acpArgs.every((item) => typeof item === "string"))
      ) {
        res.status(400).json({ error: "acpArgs must be an array of strings when provided." });
        return;
      }
      res.json(
        await triggerAntigravityAcpLogin(
          deps.configRoot,
          { methodId, acpCommand, acpArgs },
          { workspaceRoot: deps.workspaceRoot }
        )
      );
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/ai/acp/upgrade", async (req, res, next) => {
    try {
      const { acpCommand, acpArgs } = (req.body ?? {}) as {
        acpCommand?: unknown;
        acpArgs?: unknown;
      };
      if (acpCommand !== undefined && typeof acpCommand !== "string") {
        res.status(400).json({ error: "acpCommand must be a string when provided." });
        return;
      }
      if (
        acpArgs !== undefined &&
        (!Array.isArray(acpArgs) || !acpArgs.every((item) => typeof item === "string"))
      ) {
        res.status(400).json({ error: "acpArgs must be an array of strings when provided." });
        return;
      }
      res.json(
        await triggerAntigravityAcpUpgrade(
          deps.configRoot,
          { acpCommand, acpArgs },
          { workspaceRoot: deps.workspaceRoot }
        )
      );
    } catch (error) {
      next(error);
    }
  });

  router.get("/api/ai/completion-config", async (_req, res, next) => {
    try {
      const { raw, value } = await loadAiCompletionConfig(deps.configRoot);
      const status = await resolveAiCompletionStatus(deps.configRoot);
      res.json({ raw, value, status });
    } catch (error) {
      next(error);
    }
  });

  router.put("/api/ai/completion-config", async (req, res, next) => {
    try {
      const { raw } = req.body as { raw?: unknown };

      if (typeof raw !== "string") {
        res.status(400).json({ error: "raw is required." });
        return;
      }

      const { raw: savedRaw, value } = await saveAiCompletionConfig(deps.configRoot, raw);
      const status = await resolveAiCompletionStatus(deps.configRoot);
      res.json({ raw: savedRaw, value, status });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
