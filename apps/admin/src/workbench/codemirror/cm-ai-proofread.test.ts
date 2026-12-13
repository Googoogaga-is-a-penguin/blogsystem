import assert from "node:assert/strict";
import test from "node:test";

import { EditorState } from "@codemirror/state";

import {
  aiProofreadStateField,
  applyProofreadIssueFix,
  createCmAiProofreadExtension,
  dismissProofreadIssue,
  extractMarkdownParagraphs,
  findParagraphAtOffset,
  ParagraphProofreadTracker,
  REVIEWED_PARAGRAPHS_STORAGE_KEY,
  ReviewedParagraphStore,
  resolveProofreadCardPlacements,
  setHoveredProofreadIssue,
  upsertProofreadIssuesForRange,
  type AiProofreadAnchorIssue,
  type ProofreadStorageLike
} from "./cm-ai-proofread";

function createMemoryStorage(): ProofreadStorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    }
  };
}

test("extractMarkdownParagraphs extracts prose blocks while skipping frontmatter, code, math, headings, and tables", () => {
  const doc = [
    "---",
    "title: Test Post",
    "tags: [rl, math]",
    "---",
    "",
    "# 第一章 引言",
    "",
    "在无限上下文空间中，策略梯度的方差估计需要满足一致有界条件。",
    "这也是保证收敛速度的核心前提。",
    "",
    "```python",
    "def fake_paragraph():",
    "    return 'should be ignored'",
    "```",
    "",
    "$$",
    "\\mathbb{E}[\\nabla J(\\theta)] = 0",
    "$$",
    "",
    "| 指标 | 数值 |",
    "|---|---|",
    "| loss | 0.1 |",
    "",
    "第二段正文包含行内公式 $x_t + 1$，应当作为完整段落被扫描。"
  ].join("\n");

  const blocks = extractMarkdownParagraphs(doc);
  assert.equal(blocks.length, 2);
  assert.equal(
    blocks[0].text,
    "在无限上下文空间中，策略梯度的方差估计需要满足一致有界条件。\n这也是保证收敛速度的核心前提。"
  );
  assert.equal(blocks[1].text, "第二段正文包含行内公式 $x_t + 1$，应当作为完整段落被扫描。");
  assert.equal(findParagraphAtOffset(blocks, blocks[0].from + 4)?.text, blocks[0].text);
  assert.equal(findParagraphAtOffset(blocks, 10), null);
});

test("aiProofreadStateField maps issue offsets through document edits and drops overwritten spans", () => {
  const initialDoc = "既使在无穷维空间中，该定理依然成立。但是证明过程仍需补全细节。";
  let state = EditorState.create({
    doc: initialDoc,
    extensions: [createCmAiProofreadExtension()]
  });

  const issues: AiProofreadAnchorIssue[] = [
    {
      id: "i1",
      from: 0,
      to: 2,
      original: "既使",
      replacement: "即使",
      reason: "常见错别字",
      severity: "error"
    },
    {
      id: "i2",
      from: initialDoc.indexOf("补全细节"),
      to: initialDoc.indexOf("补全细节") + 4,
      original: "补全细节",
      replacement: "补充细节",
      reason: "搭配更自然",
      severity: "suggestion"
    }
  ];

  state = state.update({
    effects: upsertProofreadIssuesForRange.of({
      rangeFrom: 0,
      rangeTo: initialDoc.length,
      issues
    })
  }).state;

  assert.equal(state.field(aiProofreadStateField).issues.length, 2);

  state = state.update({
    changes: { from: 0, insert: "注意：" }
  }).state;

  const shifted = state.field(aiProofreadStateField).issues;
  assert.equal(shifted.length, 2);
  assert.equal(shifted[0].from, 3);
  assert.equal(shifted[0].to, 5);
  assert.equal(state.doc.sliceString(shifted[0].from, shifted[0].to), "既使");
  assert.equal(shifted[1].from, initialDoc.indexOf("补全细节") + 3);
  assert.equal(shifted[1].to, initialDoc.indexOf("补全细节") + 7);

  // Manually edit inside i1 ("既使" -> "即便") -> i1 auto-drops while i2 remains intact
  state = state.update({
    changes: { from: 3, to: 5, insert: "即便" }
  }).state;
  const remaining = state.field(aiProofreadStateField).issues;
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].id, "i2");
});

test("hover preview state and applyProofreadIssueFix apply replacement immediately and clear issue", () => {
  const doc = "这里有一个明显的错别字：既使如此，结论依旧成立。";
  let state = EditorState.create({
    doc,
    extensions: [createCmAiProofreadExtension()]
  });

  const targetIndex = doc.indexOf("既使");
  state = state.update({
    effects: upsertProofreadIssuesForRange.of({
      rangeFrom: 0,
      rangeTo: doc.length,
      issues: [
        {
          id: "fix-1",
          from: targetIndex,
          to: targetIndex + 2,
          original: "既使",
          replacement: "即使",
          reason: "应为“即使”",
          severity: "error"
        }
      ]
    })
  }).state;

  state = state.update({
    effects: setHoveredProofreadIssue.of("fix-1")
  }).state;
  assert.equal(state.field(aiProofreadStateField).hoveredIssueId, "fix-1");

  const fakeView = {
    get state() {
      return state;
    },
    dispatch(spec: Parameters<EditorState["update"]>[0]) {
      state = state.update(spec).state;
    }
  };

  const applied = applyProofreadIssueFix(fakeView, "fix-1");
  assert.equal(applied, true);
  assert.equal(state.doc.toString(), "这里有一个明显的错别字：即使如此，结论依旧成立。");
  assert.equal(state.field(aiProofreadStateField).issues.length, 0);
  assert.equal(state.field(aiProofreadStateField).hoveredIssueId, null);

  state = state.update({
    effects: dismissProofreadIssue.of("nonexistent")
  }).state;
  assert.equal(state.field(aiProofreadStateField).issues.length, 0);
});

test("resolveProofreadCardPlacements stacks nearby right-edge cards without vertical overlap", () => {
  const placements = resolveProofreadCardPlacements([
    { id: "c1", idealTop: 40, height: 48 },
    { id: "c2", idealTop: 52, height: 48 },
    { id: "c3", idealTop: 180, height: 44 }
  ]);
  assert.deepEqual(placements, [
    { id: "c1", top: 40 },
    { id: "c2", top: 96 },
    { id: "c3", top: 180 }
  ]);
});

test("ParagraphProofreadTracker queues multi-paragraph pastes and rapid A -> B -> C edits without dropping earlier paragraphs", () => {
  const storage = createMemoryStorage();
  const store = new ReviewedParagraphStore(storage, 100);
  const tracker = new ParagraphProofreadTracker(store);
  const rulesSig = "r5-default";
  const maxChars = 4000;

  // Simulate pasting 3 paragraphs at once where cursor ends at the end of paragraph 3
  const pasted = [
    "第一段粘贴的正文包含足够长度的学术推导说明文字。",
    "",
    "第二段粘贴的正文同样包含完整的收敛速率与方差边界分析。",
    "",
    "第三段粘贴的正文目前光标仍然停留在末尾等待继续输入。"
  ].join("\n");

  let state = EditorState.create({ doc: "" });
  const trPaste = state.update({
    changes: { from: 0, insert: pasted },
    selection: { anchor: pasted.length }
  });
  state = trPaste.state;

  tracker.recordUserEditChanges(trPaste.changes);
  const rec1 = tracker.reconcile({
    docText: state.doc.toString(),
    caret: state.selection.main.head,
    rulesSignature: rulesSig,
    maxParagraphChars: maxChars
  });

  // Paragraphs 1 & 2 already exited -> queued immediately; Paragraph 3 has caret -> active dirty
  assert.equal(rec1.newlyQueuedCount, 2);
  assert.equal(tracker.pendingCount, 2);
  assert.ok(rec1.activeDirtyParagraph?.text.startsWith("第三段"));

  // Idle timer fires while caret rests in paragraph 3 -> paragraph 3 flushes into queue too
  const recIdle = tracker.reconcile({
    docText: state.doc.toString(),
    caret: state.selection.main.head,
    flushActiveAtCaret: true,
    rulesSignature: rulesSig,
    maxParagraphChars: maxChars
  });
  assert.equal(recIdle.newlyQueuedCount, 1);
  assert.equal(tracker.pendingCount, 3);

  // Drain all 3 paragraphs in FIFO order and mark reviewed
  const first = tracker.dequeueNext(state.doc.toString(), rulesSig, maxChars);
  assert.ok(first?.text.startsWith("第一段"));
  tracker.setScanning(first!.text, rulesSig);
  assert.equal(
    tracker.summarizeDocument(state.doc.toString(), rulesSig, maxChars).scanningCount,
    1
  );
  store.markReviewed(first!.text, rulesSig, { persistClean: true });
  tracker.setScanning(null, rulesSig);

  const second = tracker.dequeueNext(state.doc.toString(), rulesSig, maxChars);
  assert.ok(second?.text.startsWith("第二段"));
  store.markReviewed(second!.text, rulesSig, { persistClean: false }); // e.g. had unfixed typo

  const third = tracker.dequeueNext(state.doc.toString(), rulesSig, maxChars);
  assert.ok(third?.text.startsWith("第三段"));
  store.markReviewed(third!.text, rulesSig, { persistClean: true });

  assert.equal(tracker.dequeueNext(state.doc.toString(), rulesSig, maxChars), null);
  assert.deepEqual(tracker.summarizeDocument(state.doc.toString(), rulesSig, maxChars), {
    eligibleCount: 3,
    reviewedCount: 3,
    dirtyCount: 0,
    unscannedCount: 0,
    scanningCount: 0
  });

  // Reloading from localStorage remembers clean paragraphs (1 & 3), while unfixed paragraph 2 becomes unscanned again!
  assert.ok(storage.map.get(REVIEWED_PARAGRAPHS_STORAGE_KEY));
  const reloadedStore = new ReviewedParagraphStore(storage, 100);
  const reloadedTracker = new ParagraphProofreadTracker(reloadedStore);
  assert.deepEqual(reloadedTracker.summarizeDocument(state.doc.toString(), rulesSig, maxChars), {
    eligibleCount: 3,
    reviewedCount: 2,
    dirtyCount: 0,
    unscannedCount: 1,
    scanningCount: 0
  });

  // Batch review queues only the 1 unreviewed paragraph
  const batchAdded = reloadedTracker.enqueueAllUnreviewed(state.doc.toString(), rulesSig, maxChars);
  assert.equal(batchAdded, 1);
  const onlyUnreviewed = reloadedTracker.dequeueNext(state.doc.toString(), rulesSig, maxChars);
  assert.ok(onlyUnreviewed?.text.startsWith("第二段"));

  // Changing proofreadRules signature immediately invalidates reviewed status for all paragraphs
  const updatedRulesSig = "r4-custom-rules";
  assert.deepEqual(
    reloadedTracker.summarizeDocument(state.doc.toString(), updatedRulesSig, maxChars),
    {
      eligibleCount: 3,
      reviewedCount: 0,
      dirtyCount: 0,
      unscannedCount: 3,
      scanningCount: 0
    }
  );
});
