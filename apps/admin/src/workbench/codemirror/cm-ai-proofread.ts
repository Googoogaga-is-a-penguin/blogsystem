import {
  StateEffect,
  StateField,
  type ChangeDesc,
  type Extension,
  type Range,
  type Text
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type Command,
  type DecorationSet,
  type ViewUpdate
} from "@codemirror/view";

import type { AiProofreadIssue } from "../../api";
import {
  getAiCompletionLimits,
  isAiAutoProofreadEnabled,
  requestAiParagraphProofread
} from "../../ai-inline-completion";
import { hashText } from "../../utils";
import {
  cmImeComposingField,
  cmImeCompositionSettled,
  isCmImeActive,
  onCmImeSettled
} from "./cm-ime-guard";

/**
 * Automatic paragraph-level AI proofreading (`自动纠错`) for CodeMirror 6.
 *
 * Workflow:
 * 1. Tracks the prose paragraph currently being edited.
 * 2. When the user finishes a paragraph (presses Enter into a blank line /
 *    next block, moves the cursor out of the edited paragraph, or pauses for
 *    1.8s after writing >= 8 characters), scans that paragraph's internal text
 *    via `/api/ai/proofread`.
 * 3. Maps returned issues to exact document offsets `[from, to]`, rendering a
 *    subtle underline in the text and a floating review prompt anchored on the
 *    far right edge of the editor plane (`Fix` / `Ignore`).
 * 4. Hovering over a floating card shows a diff popover AND previews the fix
 *    inline inside the editor (`[original]` struck through + `→ replacement`).
 * 5. Clicking `Fix` immediately applies the replacement in a single undoable
 *    transaction; clicking `Ignore` dismisses the issue and suppresses repeat
 *    reports for the same `(original => replacement)` pair.
 */

const MIN_PARAGRAPH_NON_WS_CHARS = 8;
const CARD_VERTICAL_GAP_PX = 8;

export interface MarkdownParagraphBlock {
  from: number;
  to: number;
  startLine: number;
  endLine: number;
  text: string;
}

export interface AiProofreadAnchorIssue {
  id: string;
  from: number;
  to: number;
  original: string;
  replacement: string;
  reason: string;
  severity: "error" | "warning" | "suggestion";
}

export interface AiProofreadFieldState {
  issues: AiProofreadAnchorIssue[];
  hoveredIssueId: string | null;
}

export interface ProofreadCardAnchor {
  id: string;
  idealTop: number;
  height: number;
}

export interface ProofreadCardPlacement {
  id: string;
  top: number;
}

export const upsertProofreadIssuesForRange = StateEffect.define<{
  rangeFrom: number;
  rangeTo: number;
  issues: AiProofreadAnchorIssue[];
}>();

export const dismissProofreadIssue = StateEffect.define<string>();
export const clearAllProofreadIssues = StateEffect.define<null>();
export const setHoveredProofreadIssue = StateEffect.define<string | null>();

function isFenceDelimiterLine(trimmed: string): { char: "`" | "~"; length: number } | null {
  const match = /^(`{3,}|~{3,})/.exec(trimmed);
  if (!match) {
    return null;
  }
  const run = match[1];
  return { char: run[0] as "`" | "~", length: run.length };
}

function isNonProseStandaloneLine(trimmed: string): boolean {
  if (trimmed.length === 0) {
    return true;
  }
  // ATX headings
  if (/^#{1,6}(\s|$)/.test(trimmed)) {
    return true;
  }
  // Horizontal rules / setext underlines
  if (/^(?:[-*_]\s*){3,}$/.test(trimmed) || /^={3,}$/.test(trimmed)) {
    return true;
  }
  // GFM table rows
  if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
    return true;
  }
  // Standalone markdown image line
  if (/^!\[[^\]]*\]\([^)]+\)$/.test(trimmed)) {
    return true;
  }
  // HTML block tags
  if (/^<\/?[a-zA-Z][^>]*>$/.test(trimmed)) {
    return true;
  }
  return false;
}

/**
 * Extracts prose/list Markdown paragraphs while skipping YAML frontmatter,
 * fenced code blocks, multi-line `$$` math blocks, headings, tables, and rules.
 * Pure & unit-tested.
 */
export function extractMarkdownParagraphs(docText: string): MarkdownParagraphBlock[] {
  const rawLines = docText.split("\n");
  const lineOffsets: number[] = [];
  let offset = 0;
  for (const line of rawLines) {
    lineOffsets.push(offset);
    offset += line.length + 1;
  }

  let index = 0;
  // Skip leading YAML frontmatter `--- ... ---`
  if (rawLines.length > 1 && rawLines[0].replace(/\r$/, "") === "---") {
    let endYaml = -1;
    for (let i = 1; i < rawLines.length; i += 1) {
      const candidate = rawLines[i].replace(/\r$/, "");
      if (candidate === "---" || candidate === "...") {
        endYaml = i;
        break;
      }
    }
    if (endYaml !== -1) {
      index = endYaml + 1;
    }
  }

  const blocks: MarkdownParagraphBlock[] = [];
  let activeFence: { char: "`" | "~"; length: number } | null = null;
  let inDisplayMath = false;
  let paraStartLine = -1;
  let paraEndLine = -1;

  const flushParagraph = () => {
    if (paraStartLine === -1 || paraEndLine === -1) {
      return;
    }
    const from = lineOffsets[paraStartLine];
    const lastLineText = rawLines[paraEndLine].replace(/\r$/, "");
    const to = lineOffsets[paraEndLine] + lastLineText.length;
    const text = docText.slice(from, to);
    if (text.trim().length > 0) {
      blocks.push({
        from,
        to,
        startLine: paraStartLine + 1,
        endLine: paraEndLine + 1,
        text
      });
    }
    paraStartLine = -1;
    paraEndLine = -1;
  };

  for (; index < rawLines.length; index += 1) {
    const cleanLine = rawLines[index].replace(/\r$/, "");
    const trimmed = cleanLine.trim();

    if (activeFence) {
      const closeFence = isFenceDelimiterLine(trimmed);
      if (
        closeFence &&
        closeFence.char === activeFence.char &&
        closeFence.length >= activeFence.length &&
        trimmed.slice(closeFence.length).trim().length === 0
      ) {
        activeFence = null;
      }
      continue;
    }

    if (inDisplayMath) {
      if (trimmed === "$$" || (trimmed.endsWith("$$") && trimmed.length > 2)) {
        inDisplayMath = false;
      }
      continue;
    }

    const fenceOpen = isFenceDelimiterLine(trimmed);
    if (fenceOpen) {
      flushParagraph();
      activeFence = fenceOpen;
      continue;
    }

    if (trimmed.startsWith("$$")) {
      flushParagraph();
      const singleLineClosed = trimmed.length >= 4 && trimmed.endsWith("$$");
      if (!singleLineClosed) {
        inDisplayMath = true;
      }
      continue;
    }

    if (isNonProseStandaloneLine(trimmed)) {
      flushParagraph();
      continue;
    }

    if (paraStartLine === -1) {
      paraStartLine = index;
    }
    paraEndLine = index;
  }

  flushParagraph();
  return blocks;
}

export function findParagraphAtOffset(
  paragraphs: ReadonlyArray<MarkdownParagraphBlock>,
  offset: number
): MarkdownParagraphBlock | null {
  for (const block of paragraphs) {
    if (offset >= block.from && offset <= block.to) {
      return block;
    }
  }
  return null;
}

/**
 * Maps active proofread issues through document edits and drops any issue
 * whose underlying text no longer matches `issue.original` verbatim.
 */
export function mapProofreadIssuesThroughChanges(
  issues: ReadonlyArray<AiProofreadAnchorIssue>,
  changes: ChangeDesc,
  newDoc: Text
): AiProofreadAnchorIssue[] {
  if (issues.length === 0) {
    return [];
  }
  const mapped: AiProofreadAnchorIssue[] = [];
  for (const issue of issues) {
    const from = changes.mapPos(issue.from, 1);
    const to = changes.mapPos(issue.to, -1);
    if (to <= from || to > newDoc.length) {
      continue;
    }
    if (newDoc.sliceString(from, to) !== issue.original) {
      continue;
    }
    mapped.push(from === issue.from && to === issue.to ? issue : { ...issue, from, to });
  }
  return mapped;
}

/**
 * Pure vertical anti-overlap solver for right-margin floating review cards.
 */
export function resolveProofreadCardPlacements(
  anchors: ReadonlyArray<ProofreadCardAnchor>,
  gap = CARD_VERTICAL_GAP_PX
): ProofreadCardPlacement[] {
  const sorted = [...anchors].sort((a, b) => a.idealTop - b.idealTop);
  const placements: ProofreadCardPlacement[] = [];
  let bottom = 8 - gap;
  for (const anchor of sorted) {
    const top = Math.max(8, anchor.idealTop, bottom + gap);
    placements.push({ id: anchor.id, top });
    bottom = top + anchor.height;
  }
  return placements;
}

export const aiProofreadStateField = StateField.define<AiProofreadFieldState>({
  create: () => ({ issues: [], hoveredIssueId: null }),
  update(value, tr) {
    let issues = tr.docChanged
      ? mapProofreadIssuesThroughChanges(value.issues, tr.changes, tr.state.doc)
      : value.issues;
    let hoveredIssueId = value.hoveredIssueId;

    for (const effect of tr.effects) {
      if (effect.is(clearAllProofreadIssues)) {
        issues = [];
        hoveredIssueId = null;
      } else if (effect.is(dismissProofreadIssue)) {
        issues = issues.filter((item) => item.id !== effect.value);
        if (hoveredIssueId === effect.value) {
          hoveredIssueId = null;
        }
      } else if (effect.is(setHoveredProofreadIssue)) {
        hoveredIssueId = effect.value;
      } else if (effect.is(upsertProofreadIssuesForRange)) {
        const { rangeFrom, rangeTo, issues: incoming } = effect.value;
        // Replace previous issues overlapping this scanned paragraph range, keep others.
        const outside = issues.filter((item) => item.to <= rangeFrom || item.from >= rangeTo);
        const validated = incoming.filter(
          (item) =>
            item.to > item.from &&
            item.to <= tr.state.doc.length &&
            item.original !== item.replacement &&
            tr.state.doc.sliceString(item.from, item.to) === item.original
        );
        issues = [...outside, ...validated].sort((a, b) => a.from - b.from);
      }
    }

    if (hoveredIssueId && !issues.some((item) => item.id === hoveredIssueId)) {
      hoveredIssueId = null;
    }

    if (issues === value.issues && hoveredIssueId === value.hoveredIssueId) {
      return value;
    }
    return { issues, hoveredIssueId };
  }
});

class AiProofreadInlinePreviewWidget extends WidgetType {
  constructor(readonly replacement: string) {
    super();
  }

  override eq(other: AiProofreadInlinePreviewWidget): boolean {
    return other.replacement === this.replacement;
  }

  override toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-ai-proofread-inline-replacement";
    span.textContent = this.replacement.length > 0 ? ` → ${this.replacement}` : " → ⌫";
    return span;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

function buildProofreadDecorations(fieldState: AiProofreadFieldState): DecorationSet {
  if (fieldState.issues.length === 0) {
    return Decoration.none;
  }
  const ranges: Range<Decoration>[] = [];
  for (const issue of fieldState.issues) {
    const isHovered = fieldState.hoveredIssueId === issue.id;
    const markClass = isHovered
      ? `cm-ai-proofread-mark cm-ai-proofread-mark-${issue.severity} cm-ai-proofread-target-preview`
      : `cm-ai-proofread-mark cm-ai-proofread-mark-${issue.severity}`;
    ranges.push(Decoration.mark({ class: markClass }).range(issue.from, issue.to));

    if (isHovered) {
      ranges.push(
        Decoration.widget({
          side: 1,
          widget: new AiProofreadInlinePreviewWidget(issue.replacement)
        }).range(issue.to)
      );
    }
  }
  return Decoration.set(ranges, true);
}

const aiProofreadDecorationsField = StateField.define<DecorationSet>({
  create(state) {
    return buildProofreadDecorations(state.field(aiProofreadStateField));
  },
  update(decorations, tr) {
    const settledIme = tr.effects.some((effect) => effect.is(cmImeCompositionSettled));
    const isComposing =
      !settledIme &&
      (tr.isUserEvent("input.type.compose") || Boolean(tr.state.field(cmImeComposingField, false)));
    if (isComposing) {
      return tr.docChanged ? decorations.map(tr.changes) : decorations;
    }
    const prev = tr.startState.field(aiProofreadStateField);
    const next = tr.state.field(aiProofreadStateField);
    if (prev === next && !settledIme) {
      return decorations;
    }
    return buildProofreadDecorations(next);
  },
  provide: (field) => EditorView.decorations.from(field)
});

/**
 * Applies a proofread fix in a single undoable transaction if the target range
 * still matches `issue.original`. Exported for unit tests and UI actions.
 */
export function applyProofreadIssueFix(
  view: Pick<EditorView, "state" | "dispatch">,
  issueId: string
): boolean {
  const fieldState = view.state.field(aiProofreadStateField, false);
  const issue = fieldState?.issues.find((item) => item.id === issueId);
  if (!issue) {
    return false;
  }
  if (view.state.doc.sliceString(issue.from, issue.to) !== issue.original) {
    view.dispatch({ effects: dismissProofreadIssue.of(issueId) });
    return false;
  }
  view.dispatch({
    changes: { from: issue.from, to: issue.to, insert: issue.replacement },
    effects: [dismissProofreadIssue.of(issueId), setHoveredProofreadIssue.of(null)],
    userEvent: "input.complete"
  });
  return true;
}

function signatureForIssue(issue: Pick<AiProofreadIssue, "original" | "replacement">): string {
  return `${issue.original}=>${issue.replacement}`;
}

interface ViewProofreadController {
  proofreadParagraphAtCaret: (force: boolean) => void;
}

const controllers = new WeakMap<EditorView, ViewProofreadController>();

const aiProofreadOverlayPlugin = ViewPlugin.fromClass(
  class {
    private readonly layer: HTMLDivElement;
    private readonly scanningBadge: HTMLDivElement;
    private readonly cards = new Map<string, HTMLDivElement>();
    private readonly scannedParagraphHashes = new Set<string>();
    private readonly ignoredSignatures = new Set<string>();
    private dirtyParagraph: { from: number; to: number } | null = null;
    private idleTimer: ReturnType<typeof setTimeout> | null = null;
    private exitTimer: ReturnType<typeof setTimeout> | null = null;
    private activeAbort: AbortController | null = null;
    private layoutRaf = 0;
    private resizeObserver: ResizeObserver | null = null;
    private readonly onScroll: () => void;

    constructor(private readonly view: EditorView) {
      this.layer = document.createElement("div");
      this.layer.className = "cm-ai-proofread-layer";
      this.layer.setAttribute("aria-label", "AI 自动纠错建议");

      this.scanningBadge = document.createElement("div");
      this.scanningBadge.className = "cm-ai-proofread-scanning";
      this.scanningBadge.textContent = "AI 审查段落中…";
      this.scanningBadge.hidden = true;
      this.layer.appendChild(this.scanningBadge);

      view.dom.appendChild(this.layer);

      this.onScroll = () => this.scheduleLayout();
      view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });

      if (typeof ResizeObserver !== "undefined") {
        this.resizeObserver = new ResizeObserver(() => this.scheduleLayout());
        this.resizeObserver.observe(view.dom);
      }

      controllers.set(view, {
        proofreadParagraphAtCaret: (force) => {
          const caret = view.state.selection.main.head;
          const paragraphs = extractMarkdownParagraphs(view.state.doc.toString());
          const target =
            findParagraphAtOffset(paragraphs, caret) ??
            // If cursor is on a blank line right after pressing Enter, scan the paragraph right above!
            paragraphs.filter((p) => p.to <= caret).at(-1) ??
            null;
          if (target) {
            void this.scanParagraph(target, force);
          }
        }
      });

      this.syncCards();
    }

    update(update: ViewUpdate) {
      const prevField = update.startState.field(aiProofreadStateField);
      const nextField = update.state.field(aiProofreadStateField);
      if (prevField !== nextField || update.viewportChanged || update.geometryChanged) {
        this.syncCards();
      }

      if (
        isCmImeActive(update.view) ||
        update.transactions.some((tr) => tr.isUserEvent("input.type.compose"))
      ) {
        return;
      }

      const settledIme = update.transactions.some((tr) =>
        tr.effects.some((effect) => effect.is(cmImeCompositionSettled))
      );

      // Map dirtyParagraph bounds if document changed
      if (update.docChanged && this.dirtyParagraph) {
        this.dirtyParagraph = {
          from: update.changes.mapPos(this.dirtyParagraph.from, -1),
          to: update.changes.mapPos(this.dirtyParagraph.to, 1)
        };
      }

      const isUserEdit =
        settledIme ||
        update.transactions.some(
          (tr) =>
            tr.docChanged &&
            (tr.isUserEvent("input") || tr.isUserEvent("delete") || tr.isUserEvent("input.complete"))
        );

      const docText = update.state.doc.toString();
      const paragraphs = isUserEdit || this.dirtyParagraph ? extractMarkdownParagraphs(docText) : [];
      const caret = update.state.selection.main.head;

      if (isUserEdit) {
        const currentPara = findParagraphAtOffset(paragraphs, caret);
        if (currentPara) {
          // If there was a DIFFERENT dirty paragraph before this edit (e.g. user pressed Enter
          // and started typing on a new paragraph), scan the previous finished paragraph first!
          if (
            this.dirtyParagraph &&
            (currentPara.from > this.dirtyParagraph.to || currentPara.to < this.dirtyParagraph.from)
          ) {
            const finishedPara = findParagraphAtOffset(
              paragraphs,
              Math.max(0, Math.min(this.dirtyParagraph.from, update.state.doc.length))
            );
            if (finishedPara) {
              this.scheduleExitScan(finishedPara);
            }
          }
          this.dirtyParagraph = { from: currentPara.from, to: currentPara.to };
          this.scheduleIdleScan();
        } else if (this.dirtyParagraph) {
          // User just pressed Enter onto a blank line after finishing a paragraph!
          const probe = Math.max(0, Math.min(this.dirtyParagraph.from, update.state.doc.length));
          const finishedPara =
            findParagraphAtOffset(paragraphs, probe) ??
            paragraphs.filter((p) => p.to <= caret).at(-1) ??
            null;
          this.dirtyParagraph = null;
          this.clearIdleTimer();
          if (finishedPara) {
            this.scheduleExitScan(finishedPara);
          }
        }
        return;
      }

      // Selection moved outside the dirty paragraph without editing
      if (update.selectionSet && this.dirtyParagraph) {
        if (caret < this.dirtyParagraph.from || caret > this.dirtyParagraph.to) {
          const probe = Math.max(0, Math.min(this.dirtyParagraph.from, update.state.doc.length));
          const finishedPara = findParagraphAtOffset(paragraphs, probe);
          this.dirtyParagraph = null;
          this.clearIdleTimer();
          if (finishedPara) {
            this.scheduleExitScan(finishedPara);
          }
        }
      }
    }

    destroy() {
      this.clearIdleTimer();
      if (this.exitTimer) {
        clearTimeout(this.exitTimer);
        this.exitTimer = null;
      }
      if (this.activeAbort) {
        this.activeAbort.abort();
        this.activeAbort = null;
      }
      if (this.layoutRaf) {
        cancelAnimationFrame(this.layoutRaf);
        this.layoutRaf = 0;
      }
      this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
      this.resizeObserver?.disconnect();
      controllers.delete(this.view);
      this.layer.remove();
    }

    private clearIdleTimer(): void {
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = null;
      }
    }

    private scheduleIdleScan(): void {
      this.clearIdleTimer();
      this.idleTimer = setTimeout(() => {
        this.idleTimer = null;
        if (!this.view.dom.isConnected || !this.dirtyParagraph) {
          return;
        }
        if (isCmImeActive(this.view)) {
          onCmImeSettled(this.view, () => this.scheduleIdleScan());
          return;
        }
        const paragraphs = extractMarkdownParagraphs(this.view.state.doc.toString());
        const caret = this.view.state.selection.main.head;
        const target =
          findParagraphAtOffset(paragraphs, caret) ??
          findParagraphAtOffset(paragraphs, this.dirtyParagraph.from);
        this.dirtyParagraph = null;
        if (target) {
          void this.scanParagraph(target, false);
        }
      }, getAiCompletionLimits().proofreadIdleDebounceMs);
    }

    private scheduleExitScan(paragraph: MarkdownParagraphBlock): void {
      if (this.exitTimer) {
        clearTimeout(this.exitTimer);
      }
      this.exitTimer = setTimeout(() => {
        this.exitTimer = null;
        if (!this.view.dom.isConnected) {
          return;
        }
        if (isCmImeActive(this.view)) {
          onCmImeSettled(this.view, () => this.scheduleExitScan(paragraph));
          return;
        }
        // Re-extract against latest doc so offsets are completely fresh
        const latestParagraphs = extractMarkdownParagraphs(this.view.state.doc.toString());
        const fresh =
          findParagraphAtOffset(latestParagraphs, paragraph.from) ??
          latestParagraphs.find((item) => item.text === paragraph.text) ??
          null;
        if (fresh) {
          void this.scanParagraph(fresh, false);
        }
      }, getAiCompletionLimits().proofreadExitDebounceMs);
    }

    private async scanParagraph(paragraph: MarkdownParagraphBlock, force: boolean): Promise<void> {
      if (!force && !isAiAutoProofreadEnabled()) {
        return;
      }
      const nonWsLength = paragraph.text.replace(/\s+/g, "").length;
      const limits = getAiCompletionLimits();
      if (nonWsLength < MIN_PARAGRAPH_NON_WS_CHARS || paragraph.text.length > limits.proofreadMaxParagraphChars) {
        return;
      }

      const paraHash = hashText(paragraph.text);
      if (!force && this.scannedParagraphHashes.has(paraHash)) {
        return;
      }
      this.scannedParagraphHashes.add(paraHash);
      if (this.scannedParagraphHashes.size > 200) {
        const oldest = this.scannedParagraphHashes.values().next().value;
        if (oldest !== undefined) {
          this.scannedParagraphHashes.delete(oldest);
        }
      }

      if (this.activeAbort) {
        this.activeAbort.abort();
      }
      const controller = new AbortController();
      this.activeAbort = controller;
      this.scanningBadge.hidden = false;

      const docSnapshot = this.view.state.doc;
      const fullText = docSnapshot.toString();
      const contextBefore = limits.proofreadContextChars > 0 ? fullText.slice(Math.max(0, paragraph.from - limits.proofreadContextChars), paragraph.from) : "";
      const contextAfter = limits.proofreadContextChars > 0 ? fullText.slice(
        paragraph.to,
        Math.min(fullText.length, paragraph.to + limits.proofreadContextChars)
      ) : "";

      try {
        const rawIssues = await requestAiParagraphProofread(
          {
            paragraph: paragraph.text,
            contextBefore,
            contextAfter
          },
          controller.signal
        );

        if (controller.signal.aborted || !this.view.dom.isConnected || rawIssues === null) {
          return;
        }

        const applyResult = () => {
          if (!this.view.dom.isConnected) {
            return;
          }
          // Locate current paragraph bounds in case minor edits happened elsewhere in the doc
          const currentText = this.view.state.doc.toString();
          let baseOffset = -1;
          if (this.view.state.doc.sliceString(paragraph.from, Math.min(paragraph.to, this.view.state.doc.length)) === paragraph.text) {
            baseOffset = paragraph.from;
          } else {
            const idx = currentText.indexOf(paragraph.text);
            if (idx !== -1) {
              baseOffset = idx;
            }
          }
          if (baseOffset === -1) {
            return;
          }

          const anchored: AiProofreadAnchorIssue[] = [];
          for (const issue of rawIssues) {
            if (!force && this.ignoredSignatures.has(signatureForIssue(issue))) {
              continue;
            }
            const from = baseOffset + issue.offsetFrom;
            const to = baseOffset + issue.offsetTo;
            if (
              from < baseOffset ||
              to > baseOffset + paragraph.text.length ||
              this.view.state.doc.sliceString(from, to) !== issue.original
            ) {
              continue;
            }
            anchored.push({
              id: `pr-${baseOffset}-${issue.offsetFrom}-${hashText(`${issue.original}:${issue.replacement}`)}`,
              from,
              to,
              original: issue.original,
              replacement: issue.replacement,
              reason: issue.reason,
              severity: issue.severity
            });
          }

          this.view.dispatch({
            effects: upsertProofreadIssuesForRange.of({
              rangeFrom: baseOffset,
              rangeTo: baseOffset + paragraph.text.length,
              issues: anchored
            })
          });
        };

        if (isCmImeActive(this.view)) {
          onCmImeSettled(this.view, applyResult);
        } else {
          applyResult();
        }
      } finally {
        if (this.activeAbort === controller) {
          this.activeAbort = null;
          this.scanningBadge.hidden = true;
        }
      }
    }

    private setHover(issueId: string | null): void {
      if (!this.view.dom.isConnected || isCmImeActive(this.view)) {
        return;
      }
      const current = this.view.state.field(aiProofreadStateField, false);
      if (!current || current.hoveredIssueId === issueId) {
        return;
      }
      this.view.dispatch({ effects: setHoveredProofreadIssue.of(issueId) });
    }

    private syncCards(): void {
      const state = this.view.state.field(aiProofreadStateField);
      const wantedIds = new Set(state.issues.map((item) => item.id));

      for (const [id, card] of this.cards) {
        if (!wantedIds.has(id)) {
          card.remove();
          this.cards.delete(id);
        }
      }

      for (const issue of state.issues) {
        let card = this.cards.get(issue.id);
        if (!card) {
          card = this.createCardElement(issue);
          this.cards.set(issue.id, card);
          this.layer.appendChild(card);
        }
        card.classList.toggle("is-hovered", state.hoveredIssueId === issue.id);
      }

      this.scheduleLayout();
    }

    private createCardElement(issue: AiProofreadAnchorIssue): HTMLDivElement {
      const card = document.createElement("div");
      card.className = `cm-ai-proofread-card is-${issue.severity}`;
      card.dataset.issueId = issue.id;

      const badge = document.createElement("span");
      badge.className = "cm-ai-proofread-dot";
      card.appendChild(badge);

      const summary = document.createElement("div");
      summary.className = "cm-ai-proofread-summary";

      const diffInline = document.createElement("div");
      diffInline.className = "cm-ai-proofread-diff-inline";

      const origSpan = document.createElement("span");
      origSpan.className = "cm-ai-proofread-orig";
      origSpan.textContent = issue.original.length > 18 ? `${issue.original.slice(0, 18)}…` : issue.original;

      const arrowSpan = document.createElement("span");
      arrowSpan.className = "cm-ai-proofread-arrow";
      arrowSpan.textContent = "→";

      const replSpan = document.createElement("span");
      replSpan.className = "cm-ai-proofread-repl";
      const replLabel = issue.replacement.length > 0 ? issue.replacement : "删除";
      replSpan.textContent = replLabel.length > 20 ? `${replLabel.slice(0, 20)}…` : replLabel;

      diffInline.append(origSpan, arrowSpan, replSpan);

      const reason = document.createElement("div");
      reason.className = "cm-ai-proofread-reason";
      reason.textContent = issue.reason;

      summary.append(diffInline, reason);
      card.appendChild(summary);

      const actions = document.createElement("div");
      actions.className = "cm-ai-proofread-actions";

      const fixBtn = document.createElement("button");
      fixBtn.type = "button";
      fixBtn.className = "cm-ai-proofread-btn is-fix";
      fixBtn.textContent = "Fix";
      fixBtn.title = "立即应用此修改建议";
      fixBtn.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      fixBtn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        applyProofreadIssueFix(this.view, issue.id);
        this.view.focus();
      });

      const ignoreBtn = document.createElement("button");
      ignoreBtn.type = "button";
      ignoreBtn.className = "cm-ai-proofread-btn is-ignore";
      ignoreBtn.textContent = "Ignore";
      ignoreBtn.title = "忽略此条建议";
      ignoreBtn.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      ignoreBtn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.ignoredSignatures.add(signatureForIssue(issue));
        this.view.dispatch({
          effects: [dismissProofreadIssue.of(issue.id), setHoveredProofreadIssue.of(null)]
        });
      });

      actions.append(fixBtn, ignoreBtn);
      card.appendChild(actions);

      // Hover diff preview popover
      const popover = document.createElement("div");
      popover.className = "cm-ai-proofread-popover";

      const popTitle = document.createElement("div");
      popTitle.className = "cm-ai-proofread-popover-title";
      popTitle.textContent = `AI 审查建议 · ${issue.reason}`;

      const popBefore = document.createElement("div");
      popBefore.className = "cm-ai-proofread-popover-line is-del";
      popBefore.textContent = `- ${issue.original}`;

      const popAfter = document.createElement("div");
      popAfter.className = "cm-ai-proofread-popover-line is-add";
      popAfter.textContent = `+ ${issue.replacement.length > 0 ? issue.replacement : "(删除冗余内容)"}`;

      popover.append(popTitle, popBefore, popAfter);
      card.appendChild(popover);

      card.addEventListener("mouseenter", () => {
        this.setHover(issue.id);
      });
      card.addEventListener("mouseleave", () => {
        this.setHover(null);
      });

      // Clicking the card body reveals and focuses the target span in the editor
      summary.addEventListener("click", (event) => {
        event.preventDefault();
        const current = this.view.state.field(aiProofreadStateField, false);
        const live = current?.issues.find((item) => item.id === issue.id);
        if (!live) {
          return;
        }
        this.view.dispatch({
          selection: { anchor: live.from },
          effects: EditorView.scrollIntoView(live.from, { y: "center" })
        });
        this.view.focus();
      });

      return card;
    }

    private scheduleLayout(): void {
      if (this.layoutRaf) {
        return;
      }
      this.layoutRaf = requestAnimationFrame(() => {
        this.layoutRaf = 0;
        this.relayoutCards();
      });
    }

    private relayoutCards(): void {
      if (!this.view.dom.isConnected) {
        return;
      }
      const state = this.view.state.field(aiProofreadStateField);
      if (state.issues.length === 0) {
        return;
      }

      const editorRect = this.view.dom.getBoundingClientRect();
      const scrollerRect = this.view.scrollDOM.getBoundingClientRect();
      const documentTopInEditor = this.view.documentTop - editorRect.top;
      const anchors: ProofreadCardAnchor[] = [];

      for (const issue of state.issues) {
        const card = this.cards.get(issue.id);
        if (!card) {
          continue;
        }
        const coords = this.view.coordsAtPos(issue.from);
        const idealTop = coords
          ? coords.top - editorRect.top - 2
          : documentTopInEditor + this.view.lineBlockAt(issue.from).top - this.view.scrollDOM.scrollTop;

        const visibleTop = scrollerRect.top - editorRect.top - 36;
        const visibleBottom = scrollerRect.bottom - editorRect.top + 24;
        if (idealTop < visibleTop || idealTop > visibleBottom) {
          card.style.display = "none";
          continue;
        }
        card.style.display = "flex";
        anchors.push({
          id: issue.id,
          idealTop,
          height: card.offsetHeight || 44
        });
      }

      for (const placement of resolveProofreadCardPlacements(anchors)) {
        const card = this.cards.get(placement.id);
        if (card) {
          card.style.top = `${Math.round(placement.top)}px`;
        }
      }
    }
  }
);

/** Manually scans the active paragraph (or the paragraph just above the caret). */
export const proofreadActiveParagraphCommand: Command = (view) => {
  const controller = controllers.get(view);
  if (!controller) {
    return false;
  }
  controller.proofreadParagraphAtCaret(true);
  return true;
};

export function triggerProofreadOnEditorView(view: EditorView): boolean {
  return proofreadActiveParagraphCommand(view);
}

export function createCmAiProofreadExtension(): Extension {
  return [aiProofreadStateField, aiProofreadDecorationsField, aiProofreadOverlayPlugin];
}
