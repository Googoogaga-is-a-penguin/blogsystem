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
  getAiCompletionStatusWithRetry,
  getAiProofreadRulesSignature,
  hasActiveAiProofreadRules,
  isAiAutoProofreadEnabled,
  isAiInlineForegroundBusy,
  requestAiParagraphProofread,
  subscribeAiCompletionStatus
} from "../../ai-inline-completion";
import { hashText } from "../../utils";
import {
  cmImeComposingField,
  cmImeCompositionSettled,
  isCmImeActive,
  onCmImeSettled
} from "./cm-ime-guard";

/**
 * Automatic & manual paragraph-level AI proofreading (`自动纠错`) for CodeMirror 6.
 *
 * Capabilities:
 * 1. Explicit per-paragraph review state tracking (`unscanned | dirty | scanning | reviewed`)
 *    keyed by `(rulesSignature, paragraphHash)` with bounded `localStorage` persistence
 *    for clean reviewed paragraphs across page reloads and automatic invalidation whenever
 *    a paragraph's text or active `proofreadRules` changes.
 * 2. Multi-paragraph dirty range tracking & FIFO exit queue (`ParagraphProofreadTracker`):
 *    multi-paragraph pastes or rapid edits across paragraphs A -> B -> C preserve and
 *    sequentially review every modified paragraph without dropping earlier ones, while
 *    yielding to foreground Tab completion typing/streaming.
 * 3. Top-right progress & batch-review status pill (`已审 X/Y 段 · 审阅未审`) plus
 *    `proofreadAllUnscannedParagraphsCommand` (`ai.proofreadDocument`).
 */

export const MIN_PARAGRAPH_NON_WS_CHARS = 8;
export const REVIEWED_PARAGRAPHS_STORAGE_KEY = "blog-system.ai-proofread-reviewed.v1";
const MAX_PERSISTED_REVIEWED_PARAGRAPHS = 500;
const CARD_VERTICAL_GAP_PX = 8;

export type ParagraphReviewStatus = "unscanned" | "dirty" | "scanning" | "reviewed";

export interface ParagraphReviewSummary {
  eligibleCount: number;
  reviewedCount: number;
  dirtyCount: number;
  unscannedCount: number;
  scanningCount: number;
}

export interface ProofreadStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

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

export function isParagraphEligibleForProofread(
  paragraphText: string,
  maxParagraphChars: number
): boolean {
  const nonWsLength = paragraphText.replace(/\s+/g, "").length;
  return nonWsLength >= MIN_PARAGRAPH_NON_WS_CHARS && paragraphText.length <= maxParagraphChars;
}

export function buildReviewedParagraphKey(paragraphText: string, rulesSignature: string): string {
  return `${rulesSignature}:${hashText(paragraphText)}`;
}

function resolveDefaultStorage(): ProofreadStorageLike | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Ignore storage security errors in sandboxed iframes / headless environments
  }
  return null;
}

/**
 * Tracks reviewed paragraphs across the current session and persists clean
 * reviewed paragraph keys `(rulesSignature:paragraphHash)` in bounded LRU storage.
 */
export class ReviewedParagraphStore {
  private readonly persistedKeys = new Set<string>();
  private readonly sessionKeys = new Set<string>();

  constructor(
    private readonly storage: ProofreadStorageLike | null = resolveDefaultStorage(),
    private readonly maxEntries = MAX_PERSISTED_REVIEWED_PARAGRAPHS
  ) {
    this.loadFromStorage();
  }

  private loadFromStorage(): void {
    if (!this.storage) {
      return;
    }
    try {
      const raw = this.storage.getItem(REVIEWED_PARAGRAPHS_STORAGE_KEY);
      if (!raw) {
        return;
      }
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) {
        return;
      }
      for (const item of parsed) {
        if (typeof item === "string" && item.length > 0) {
          this.persistedKeys.add(item);
        }
      }
      this.trimSet(this.persistedKeys);
    } catch {
      // Ignore malformed storage entries
    }
  }

  private persistToStorage(): void {
    if (!this.storage) {
      return;
    }
    try {
      this.storage.setItem(
        REVIEWED_PARAGRAPHS_STORAGE_KEY,
        JSON.stringify([...this.persistedKeys])
      );
    } catch {
      // Ignore quota errors
    }
  }

  private trimSet(target: Set<string>): void {
    while (target.size > this.maxEntries) {
      const oldest = target.values().next().value;
      if (oldest === undefined) {
        break;
      }
      target.delete(oldest);
    }
  }

  private promoteInSet(target: Set<string>, key: string): void {
    target.delete(key);
    target.add(key);
    this.trimSet(target);
  }

  has(paragraphText: string, rulesSignature: string): boolean {
    const key = buildReviewedParagraphKey(paragraphText, rulesSignature);
    return this.sessionKeys.has(key) || this.persistedKeys.has(key);
  }

  markReviewed(
    paragraphText: string,
    rulesSignature: string,
    options?: { persistClean?: boolean }
  ): void {
    const key = buildReviewedParagraphKey(paragraphText, rulesSignature);
    this.promoteInSet(this.sessionKeys, key);

    if (options?.persistClean !== false) {
      this.promoteInSet(this.persistedKeys, key);
      this.persistToStorage();
    } else if (this.persistedKeys.delete(key)) {
      this.persistToStorage();
    }
  }

  unmark(paragraphText: string, rulesSignature: string): void {
    const key = buildReviewedParagraphKey(paragraphText, rulesSignature);
    this.sessionKeys.delete(key);
    if (this.persistedKeys.delete(key)) {
      this.persistToStorage();
    }
  }

  clearSessionOnly(): void {
    this.sessionKeys.clear();
  }
}

interface DirtyDocRange {
  from: number;
  to: number;
}

/**
 * Pure multi-paragraph state & FIFO review queue coordinator.
 *
 * Ensures multi-paragraph pastes or rapid edits across paragraphs A -> B -> C
 * never overwrite earlier dirty paragraphs, while keeping the currently focused
 * paragraph on an idle debounce and exited paragraphs on an exit queue.
 */
export class ParagraphProofreadTracker {
  private dirtyRanges: DirtyDocRange[] = [];
  private readonly pendingQueue: Array<{ block: MarkdownParagraphBlock; rulesSignature: string }> =
    [];
  private readonly pendingKeys = new Set<string>();
  private scanningKey: string | null = null;

  constructor(readonly store: ReviewedParagraphStore = new ReviewedParagraphStore(null)) {}

  get pendingCount(): number {
    return this.pendingQueue.length;
  }

  get isScanning(): boolean {
    return this.scanningKey !== null;
  }

  get hasDirtyRanges(): boolean {
    return this.dirtyRanges.length > 0;
  }

  private normalizeDirtyRanges(ranges: DirtyDocRange[]): DirtyDocRange[] {
    if (ranges.length <= 1) {
      return ranges.map((r) => ({ from: Math.min(r.from, r.to), to: Math.max(r.from, r.to) }));
    }
    const sorted = ranges
      .map((r) => ({ from: Math.min(r.from, r.to), to: Math.max(r.from, r.to) }))
      .sort((a, b) => a.from - b.from || a.to - b.to);
    const merged: DirtyDocRange[] = [sorted[0]];
    for (let i = 1; i < sorted.length; i += 1) {
      const current = sorted[i];
      const prev = merged[merged.length - 1];
      if (current.from <= prev.to) {
        prev.to = Math.max(prev.to, current.to);
      } else {
        merged.push(current);
      }
    }
    return merged;
  }

  mapChanges(changes: ChangeDesc): void {
    if (this.dirtyRanges.length === 0) {
      return;
    }
    const mapped = this.dirtyRanges.map((range) => ({
      from: changes.mapPos(range.from, -1),
      to: changes.mapPos(range.to, 1)
    }));
    this.dirtyRanges = this.normalizeDirtyRanges(mapped);
  }

  recordUserEditChanges(changes: ChangeDesc): void {
    const added: DirtyDocRange[] = [...this.dirtyRanges];
    changes.iterChangedRanges((_fromA: number, _toA: number, fromB: number, toB: number) => {
      added.push({ from: fromB, to: toB });
    });
    this.dirtyRanges = this.normalizeDirtyRanges(added);
  }

  enqueueParagraph(
    paragraph: MarkdownParagraphBlock,
    rulesSignature: string,
    options?: { force?: boolean; front?: boolean }
  ): boolean {
    const force = options?.force === true;
    const key = buildReviewedParagraphKey(paragraph.text, rulesSignature);
    if (!force && this.store.has(paragraph.text, rulesSignature)) {
      return false;
    }
    if (this.pendingKeys.has(key)) {
      const idx = this.pendingQueue.findIndex(
        (entry) => buildReviewedParagraphKey(entry.block.text, entry.rulesSignature) === key
      );
      if (idx >= 0) {
        this.pendingQueue[idx] = { block: paragraph, rulesSignature };
      }
      return false;
    }
    if (!force && this.scanningKey === key) {
      return false;
    }
    this.pendingKeys.add(key);
    if (options?.front) {
      this.pendingQueue.unshift({ block: paragraph, rulesSignature });
    } else {
      this.pendingQueue.push({ block: paragraph, rulesSignature });
    }
    return true;
  }

  /**
   * Reconciles dirty ranges against extracted paragraphs:
   * - Paragraphs no longer containing `caret` (or all dirty paragraphs when
   *   `flushActiveAtCaret` is true) move into the FIFO `pendingQueue`.
   * - The paragraph currently containing `caret` stays in `dirtyRanges` so its
   *   idle timer resets while the author continues typing inside it.
   */
  reconcile(params: {
    docText: string;
    caret: number | null;
    flushActiveAtCaret?: boolean;
    rulesSignature: string;
    maxParagraphChars: number;
  }): {
    activeDirtyParagraph: MarkdownParagraphBlock | null;
    newlyQueuedCount: number;
    paragraphs: MarkdownParagraphBlock[];
  } {
    const { docText, caret, flushActiveAtCaret = false, rulesSignature, maxParagraphChars } = params;
    const paragraphs = extractMarkdownParagraphs(docText);
    if (this.dirtyRanges.length === 0) {
      return { activeDirtyParagraph: null, newlyQueuedCount: 0, paragraphs };
    }

    const nextDirtyRanges: DirtyDocRange[] = [];
    let activeDirtyParagraph: MarkdownParagraphBlock | null = null;
    let newlyQueuedCount = 0;

    for (const block of paragraphs) {
      const overlapsDirty = this.dirtyRanges.some(
        (range) => range.from <= block.to && range.to >= block.from
      );
      if (!overlapsDirty) {
        continue;
      }

      if (this.store.has(block.text, rulesSignature)) {
        continue;
      }

      const containsCaret = caret !== null && caret >= block.from && caret <= block.to;
      if (containsCaret && !flushActiveAtCaret) {
        // Keep tracking the caret's paragraph even before it reaches 8 non-ws chars
        nextDirtyRanges.push({ from: block.from, to: block.to });
        if (isParagraphEligibleForProofread(block.text, maxParagraphChars)) {
          activeDirtyParagraph = block;
        }
        continue;
      }

      if (isParagraphEligibleForProofread(block.text, maxParagraphChars)) {
        if (this.enqueueParagraph(block, rulesSignature)) {
          newlyQueuedCount += 1;
        }
      }
    }

    this.dirtyRanges = this.normalizeDirtyRanges(nextDirtyRanges);
    return { activeDirtyParagraph, newlyQueuedCount, paragraphs };
  }

  enqueueAllUnreviewed(
    docText: string,
    rulesSignature: string,
    maxParagraphChars: number
  ): number {
    const paragraphs = extractMarkdownParagraphs(docText);
    this.dirtyRanges = [];
    let added = 0;
    for (const block of paragraphs) {
      if (!isParagraphEligibleForProofread(block.text, maxParagraphChars)) {
        continue;
      }
      if (this.store.has(block.text, rulesSignature)) {
        continue;
      }
      if (this.enqueueParagraph(block, rulesSignature)) {
        added += 1;
      }
    }
    return added;
  }

  dequeueNext(
    docText: string,
    rulesSignature: string,
    maxParagraphChars: number
  ): MarkdownParagraphBlock | null {
    if (this.pendingQueue.length === 0) {
      return null;
    }
    const latestParagraphs = extractMarkdownParagraphs(docText);

    while (this.pendingQueue.length > 0) {
      const nextEntry = this.pendingQueue.shift()!;
      const entryKey = buildReviewedParagraphKey(nextEntry.block.text, nextEntry.rulesSignature);
      this.pendingKeys.delete(entryKey);

      if (nextEntry.rulesSignature !== rulesSignature) {
        continue;
      }

      const fresh =
        latestParagraphs.find(
          (item) => item.from === nextEntry.block.from && item.text === nextEntry.block.text
        ) ??
        latestParagraphs.find((item) => item.text === nextEntry.block.text) ??
        null;

      if (!fresh) {
        continue;
      }
      if (!isParagraphEligibleForProofread(fresh.text, maxParagraphChars)) {
        continue;
      }
      if (this.store.has(fresh.text, rulesSignature)) {
        continue;
      }
      return fresh;
    }

    return null;
  }

  setScanning(paragraphText: string | null, rulesSignature: string): void {
    this.scanningKey =
      paragraphText !== null ? buildReviewedParagraphKey(paragraphText, rulesSignature) : null;
  }

  clearPending(): void {
    this.dirtyRanges = [];
    this.pendingQueue.length = 0;
    this.pendingKeys.clear();
  }

  getParagraphStatus(
    paragraph: MarkdownParagraphBlock,
    rulesSignature: string,
    maxParagraphChars: number
  ): ParagraphReviewStatus | "ineligible" {
    if (!isParagraphEligibleForProofread(paragraph.text, maxParagraphChars)) {
      return "ineligible";
    }
    const key = buildReviewedParagraphKey(paragraph.text, rulesSignature);
    if (this.scanningKey === key) {
      return "scanning";
    }
    if (this.store.has(paragraph.text, rulesSignature)) {
      return "reviewed";
    }
    if (
      this.pendingKeys.has(key) ||
      this.dirtyRanges.some((range) => range.from <= paragraph.to && range.to >= paragraph.from)
    ) {
      return "dirty";
    }
    return "unscanned";
  }

  summarizeDocument(
    docText: string,
    rulesSignature: string,
    maxParagraphChars: number
  ): ParagraphReviewSummary {
    const paragraphs = extractMarkdownParagraphs(docText);
    let eligibleCount = 0;
    let reviewedCount = 0;
    let dirtyCount = 0;
    let unscannedCount = 0;
    let scanningCount = 0;

    for (const block of paragraphs) {
      const status = this.getParagraphStatus(block, rulesSignature, maxParagraphChars);
      if (status === "ineligible") {
        continue;
      }
      eligibleCount += 1;
      switch (status) {
        case "reviewed":
          reviewedCount += 1;
          break;
        case "scanning":
          scanningCount += 1;
          break;
        case "dirty":
          dirtyCount += 1;
          break;
        case "unscanned":
          unscannedCount += 1;
          break;
      }
    }

    return {
      eligibleCount,
      reviewedCount,
      dirtyCount,
      unscannedCount,
      scanningCount
    };
  }
}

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
  let bottom = 36 - gap;
  for (const anchor of sorted) {
    const top = Math.max(36, anchor.idealTop, bottom + gap);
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
  proofreadAllUnscannedParagraphs: () => void;
  getReviewSummary: () => ParagraphReviewSummary;
}

const sharedReviewedParagraphStore = new ReviewedParagraphStore();
const controllers = new WeakMap<EditorView, ViewProofreadController>();

const aiProofreadOverlayPlugin = ViewPlugin.fromClass(
  class {
    private readonly layer: HTMLDivElement;
    private readonly statusBadge: HTMLButtonElement;
    private readonly cards = new Map<string, HTMLDivElement>();
    private readonly tracker = new ParagraphProofreadTracker(sharedReviewedParagraphStore);
    private readonly ignoredSignatures = new Set<string>();
    private idleTimer: ReturnType<typeof setTimeout> | null = null;
    private queueTimer: ReturnType<typeof setTimeout> | null = null;
    private activeAbort: AbortController | null = null;
    private activeScanBlock: { block: MarkdownParagraphBlock; rulesSignature: string } | null =
      null;
    private manualBatchActive = false;
    private lastObservedRulesSignature = getAiProofreadRulesSignature();
    private layoutRaf = 0;
    private resizeObserver: ResizeObserver | null = null;
    private readonly onScroll: () => void;
    private readonly unsubscribeStatus: () => void;

    constructor(private readonly view: EditorView) {
      this.layer = document.createElement("div");
      this.layer.className = "cm-ai-proofread-layer";
      this.layer.setAttribute("aria-label", "AI 自动纠错建议");

      this.statusBadge = document.createElement("button");
      this.statusBadge.type = "button";
      this.statusBadge.className = "cm-ai-proofread-scanning";
      this.statusBadge.hidden = true;
      this.statusBadge.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      this.statusBadge.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (this.statusBadge.classList.contains("is-actionable")) {
          this.triggerBatchProofread();
          this.view.focus();
        }
      });
      this.layer.appendChild(this.statusBadge);

      view.dom.appendChild(this.layer);

      this.onScroll = () => this.scheduleLayout();
      view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });

      if (typeof ResizeObserver !== "undefined") {
        this.resizeObserver = new ResizeObserver(() => this.scheduleLayout());
        this.resizeObserver.observe(view.dom);
      }

      this.unsubscribeStatus = subscribeAiCompletionStatus(() => {
        if (!this.view.dom.isConnected) {
          return;
        }
        const nextRulesSig = getAiProofreadRulesSignature();
        if (nextRulesSig !== this.lastObservedRulesSignature) {
          this.lastObservedRulesSignature = nextRulesSig;
          this.tracker.clearPending();
          if (this.activeAbort) {
            this.activeAbort.abort();
          }
          if (!isCmImeActive(this.view)) {
            this.view.dispatch({ effects: clearAllProofreadIssues.of(null) });
          }
        }
        if (!isAiAutoProofreadEnabled() && !this.manualBatchActive) {
          this.tracker.clearPending();
        }
        this.refreshStatusBadge();
      });

      controllers.set(view, {
        proofreadParagraphAtCaret: (force) => {
          const caret = view.state.selection.main.head;
          const paragraphs = extractMarkdownParagraphs(view.state.doc.toString());
          const target =
            findParagraphAtOffset(paragraphs, caret) ??
            paragraphs.filter((p) => p.to <= caret).at(-1) ??
            null;
          if (target) {
            void this.scanParagraph(target, force);
          }
        },
        proofreadAllUnscannedParagraphs: () => {
          this.triggerBatchProofread();
        },
        getReviewSummary: () =>
          this.tracker.summarizeDocument(
            view.state.doc.toString(),
            getAiProofreadRulesSignature(),
            getAiCompletionLimits().proofreadMaxParagraphChars
          )
      });

      this.syncCards();
      this.refreshStatusBadge();
    }

    update(update: ViewUpdate) {
      const prevField = update.startState.field(aiProofreadStateField);
      const nextField = update.state.field(aiProofreadStateField);
      if (prevField !== nextField || update.viewportChanged || update.geometryChanged) {
        this.syncCards();
      }

      if (update.docChanged) {
        this.tracker.mapChanges(update.changes);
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

      const isUserEdit =
        settledIme ||
        update.transactions.some(
          (tr) =>
            tr.docChanged &&
            (tr.isUserEvent("input") ||
              tr.isUserEvent("delete") ||
              tr.isUserEvent("input.complete"))
        );

      if (isUserEdit && update.docChanged) {
        this.tracker.recordUserEditChanges(update.changes);
      }

      if (isUserEdit || (update.selectionSet && this.tracker.hasDirtyRanges)) {
        const docText = update.state.doc.toString();
        const caret = update.state.selection.main.head;
        const limits = getAiCompletionLimits();
        const rulesSignature = getAiProofreadRulesSignature();

        const { activeDirtyParagraph } = this.tracker.reconcile({
          docText,
          caret,
          flushActiveAtCaret: false,
          rulesSignature,
          maxParagraphChars: limits.proofreadMaxParagraphChars
        });

        if (activeDirtyParagraph) {
          this.scheduleIdleScan();
        } else {
          this.clearIdleTimer();
        }

        if (this.tracker.pendingCount > 0) {
          this.scheduleQueueDrain(limits.proofreadExitDebounceMs);
        }

        this.refreshStatusBadge(docText);
      } else if (update.docChanged) {
        this.refreshStatusBadge();
      }
    }

    destroy() {
      this.clearIdleTimer();
      this.clearQueueTimer();
      if (this.activeAbort) {
        this.activeAbort.abort();
        this.activeAbort = null;
      }
      if (this.layoutRaf) {
        cancelAnimationFrame(this.layoutRaf);
        this.layoutRaf = 0;
      }
      this.unsubscribeStatus();
      this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
      this.resizeObserver?.disconnect();
      controllers.delete(this.view);
      this.layer.remove();
    }

    private triggerBatchProofread(): void {
      const status = getAiCompletionStatusWithRetry();
      if (!status?.enabled || !hasActiveAiProofreadRules()) {
        return;
      }
      this.clearIdleTimer();
      const docText = this.view.state.doc.toString();
      const queued = this.tracker.enqueueAllUnreviewed(
        docText,
        getAiProofreadRulesSignature(),
        getAiCompletionLimits().proofreadMaxParagraphChars
      );
      if (queued > 0 || this.tracker.pendingCount > 0) {
        this.manualBatchActive = true;
        this.scheduleQueueDrain(40);
      }
      this.refreshStatusBadge(docText);
    }

    private clearIdleTimer(): void {
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = null;
      }
    }

    private clearQueueTimer(): void {
      if (this.queueTimer) {
        clearTimeout(this.queueTimer);
        this.queueTimer = null;
      }
    }

    private scheduleIdleScan(): void {
      this.clearIdleTimer();
      this.idleTimer = setTimeout(() => {
        this.idleTimer = null;
        if (!this.view.dom.isConnected || !this.tracker.hasDirtyRanges) {
          return;
        }
        if (isCmImeActive(this.view)) {
          onCmImeSettled(this.view, () => this.scheduleIdleScan());
          return;
        }
        if (isAiInlineForegroundBusy()) {
          this.idleTimer = setTimeout(() => {
            this.idleTimer = null;
            this.scheduleIdleScan();
          }, 450);
          return;
        }
        const docText = this.view.state.doc.toString();
        this.tracker.reconcile({
          docText,
          caret: this.view.state.selection.main.head,
          flushActiveAtCaret: true,
          rulesSignature: getAiProofreadRulesSignature(),
          maxParagraphChars: getAiCompletionLimits().proofreadMaxParagraphChars
        });
        if (this.tracker.pendingCount > 0) {
          this.scheduleQueueDrain(20);
        }
        this.refreshStatusBadge(docText);
      }, getAiCompletionLimits().proofreadIdleDebounceMs);
    }

    private scheduleQueueDrain(delayMs: number): void {
      this.clearQueueTimer();
      this.queueTimer = setTimeout(() => {
        this.queueTimer = null;
        this.drainNextQueuedParagraph();
      }, Math.max(10, delayMs));
    }

    private drainNextQueuedParagraph(): void {
      if (!this.view.dom.isConnected || this.activeAbort) {
        return;
      }
      if (!this.manualBatchActive && !isAiAutoProofreadEnabled()) {
        this.tracker.clearPending();
        this.refreshStatusBadge();
        return;
      }
      if (!hasActiveAiProofreadRules()) {
        this.tracker.clearPending();
        this.manualBatchActive = false;
        this.refreshStatusBadge();
        return;
      }
      if (isCmImeActive(this.view)) {
        onCmImeSettled(this.view, () => this.scheduleQueueDrain(80));
        return;
      }
      if (isAiInlineForegroundBusy()) {
        this.scheduleQueueDrain(450);
        return;
      }

      const nextBlock = this.tracker.dequeueNext(
        this.view.state.doc.toString(),
        getAiProofreadRulesSignature(),
        getAiCompletionLimits().proofreadMaxParagraphChars
      );
      if (!nextBlock) {
        this.manualBatchActive = false;
        this.refreshStatusBadge();
        return;
      }
      void this.scanParagraph(nextBlock, false);
    }

    private async scanParagraph(paragraph: MarkdownParagraphBlock, force: boolean): Promise<void> {
      if (!force && !this.manualBatchActive && !isAiAutoProofreadEnabled()) {
        return;
      }
      if (!hasActiveAiProofreadRules()) {
        return;
      }
      const limits = getAiCompletionLimits();
      if (!isParagraphEligibleForProofread(paragraph.text, limits.proofreadMaxParagraphChars)) {
        return;
      }

      const rulesSignature = getAiProofreadRulesSignature();
      if (!force && sharedReviewedParagraphStore.has(paragraph.text, rulesSignature)) {
        this.refreshStatusBadge();
        return;
      }

      // If an automatic background scan is currently running and a manual scan
      // preempts it, push the interrupted paragraph back to the front of the queue!
      if (this.activeAbort) {
        const interrupted = this.activeScanBlock;
        this.activeAbort.abort();
        if (interrupted && interrupted.block.text !== paragraph.text) {
          this.tracker.enqueueParagraph(interrupted.block, interrupted.rulesSignature, {
            front: true
          });
        }
      }

      const controller = new AbortController();
      this.activeAbort = controller;
      this.activeScanBlock = { block: paragraph, rulesSignature };
      this.tracker.setScanning(paragraph.text, rulesSignature);
      this.refreshStatusBadge();

      const fullText = this.view.state.doc.toString();
      const contextBefore =
        limits.proofreadContextChars > 0
          ? fullText.slice(Math.max(0, paragraph.from - limits.proofreadContextChars), paragraph.from)
          : "";
      const contextAfter =
        limits.proofreadContextChars > 0
          ? fullText.slice(
              paragraph.to,
              Math.min(fullText.length, paragraph.to + limits.proofreadContextChars)
            )
          : "";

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
          const currentText = this.view.state.doc.toString();
          let baseOffset = -1;
          if (
            this.view.state.doc.sliceString(
              paragraph.from,
              Math.min(paragraph.to, this.view.state.doc.length)
            ) === paragraph.text
          ) {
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

          // Mark reviewed in session, and persist to localStorage only when clean (0 unfixed issues)
          sharedReviewedParagraphStore.markReviewed(paragraph.text, rulesSignature, {
            persistClean: anchored.length === 0
          });

          this.view.dispatch({
            effects: upsertProofreadIssuesForRange.of({
              rangeFrom: baseOffset,
              rangeTo: baseOffset + paragraph.text.length,
              issues: anchored
            })
          });
          this.refreshStatusBadge();
        };

        if (isCmImeActive(this.view)) {
          onCmImeSettled(this.view, applyResult);
        } else {
          applyResult();
        }
      } finally {
        if (this.activeAbort === controller) {
          this.activeAbort = null;
          this.activeScanBlock = null;
          this.tracker.setScanning(null, rulesSignature);
          if (this.tracker.pendingCount > 0) {
            this.scheduleQueueDrain(80);
          } else {
            this.manualBatchActive = false;
          }
          this.refreshStatusBadge();
        }
      }
    }

    private refreshStatusBadge(precomputedDocText?: string): void {
      if (!this.view.dom.isConnected) {
        return;
      }
      const autoEnabled = isAiAutoProofreadEnabled();
      const scanning = this.tracker.isScanning;
      if (!autoEnabled && !scanning && !this.manualBatchActive) {
        this.statusBadge.hidden = true;
        return;
      }
      if (!hasActiveAiProofreadRules() && !scanning) {
        this.statusBadge.hidden = true;
        return;
      }

      const docText = precomputedDocText ?? this.view.state.doc.toString();
      const summary = this.tracker.summarizeDocument(
        docText,
        getAiProofreadRulesSignature(),
        getAiCompletionLimits().proofreadMaxParagraphChars
      );

      if (summary.eligibleCount === 0 && !scanning) {
        this.statusBadge.hidden = true;
        return;
      }

      const unreviewed = Math.max(0, summary.eligibleCount - summary.reviewedCount);
      this.statusBadge.hidden = false;
      this.statusBadge.classList.toggle("is-scanning", scanning);
      this.statusBadge.classList.toggle("is-actionable", !scanning && unreviewed > 0);
      this.statusBadge.classList.toggle("is-complete", !scanning && unreviewed === 0);

      if (scanning) {
        this.statusBadge.textContent = `AI 审查中 (${summary.reviewedCount}/${summary.eligibleCount} 段)…`;
        this.statusBadge.title = "正在按启用规则审查段落";
      } else if (unreviewed > 0) {
        this.statusBadge.textContent = `已审 ${summary.reviewedCount}/${summary.eligibleCount} 段 · 审阅未审`;
        this.statusBadge.title = `还有 ${unreviewed} 个段落未审，点击按序审查全部未审段落`;
      } else {
        this.statusBadge.textContent = `已审 ${summary.reviewedCount}/${summary.eligibleCount} 段 ✓`;
        this.statusBadge.title = "当前文档所有正文段落均已按当前规则审阅";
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
      origSpan.textContent =
        issue.original.length > 18 ? `${issue.original.slice(0, 18)}…` : issue.original;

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

/** Queues and sequentially scans all unreviewed/dirty eligible paragraphs in the active document. */
export const proofreadAllUnscannedParagraphsCommand: Command = (view) => {
  const controller = controllers.get(view);
  if (!controller) {
    return false;
  }
  controller.proofreadAllUnscannedParagraphs();
  return true;
};

export function triggerProofreadOnEditorView(view: EditorView): boolean {
  return proofreadActiveParagraphCommand(view);
}

export function createCmAiProofreadExtension(): Extension {
  return [aiProofreadStateField, aiProofreadDecorationsField, aiProofreadOverlayPlugin];
}
