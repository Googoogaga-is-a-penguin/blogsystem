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
  resolveProofreadCardPlacements,
  setHoveredProofreadIssue,
  upsertProofreadIssuesForRange,
  type AiProofreadAnchorIssue
} from "./cm-ai-proofread";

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

  // Insert 3 characters at the start -> both issues shift right by +3 if untouched
  // Wait: inserting at 0 with mapPos(0, 1) shifts i1.from from 0 to 3!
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

  // Hover activates hoveredIssueId
  state = state.update({
    effects: setHoveredProofreadIssue.of("fix-1")
  }).state;
  assert.equal(state.field(aiProofreadStateField).hoveredIssueId, "fix-1");

  // Fake EditorView interface backed by `state`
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

  // Dismissing an issue also clears it cleanly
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
