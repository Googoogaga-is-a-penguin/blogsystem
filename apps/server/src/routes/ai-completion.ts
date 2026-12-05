import { Router } from "express";

import {
  completeAiInline,
  loadAiCompletionConfig,
  proofreadAiParagraph,
  resolveAiCompletionStatus,
  saveAiCompletionConfig,
  testAiConnection
} from "../ai-completion-service.js";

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
