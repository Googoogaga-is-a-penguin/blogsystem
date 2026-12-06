import { StateEffect, StateField, type Extension, type Transaction } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  WidgetType,
  type Command,
  type DecorationSet
} from "@codemirror/view";

import {
  buildAiCompletionRequestInput,
  getAiCompletionLimits,
  isAiInlineCompletionEnabled,
  requestAiCompletionText
} from "../../ai-inline-completion";
import { positionAt } from "./cm-handle";
import { isCmImeActive, onCmImeSettled } from "./cm-ime-guard";

/**
 * VS Code-style AI inline completion ("ghost text") for CodeMirror 6.
 *
 * Capabilities:
 * - Debounced automatic trigger after typing/caret changes (320ms) plus an
 *   instant manual trigger command (`triggerAiGhostSuggestion`).
 * - Forward-typing prefix continuation: typing characters that match the start
 *   of the active ghost suggestion advances the ghost inline with zero network
 *   flicker; any non-matching edit or unrelated cursor move clears it.
 * - Multi-line preview indicator (`+N lines · Tab`) without altering CM6's
 *   vertical line height map.
 * - Per-view `AbortController` to cancel superseded upstream requests, and
 *   full IME composition guard so ghost dispatches never race Windows TSF.
 */


export interface AiGhostSuggestion {
  from: number;
  text: string;
}

export const setAiGhostSuggestion = StateEffect.define<AiGhostSuggestion | null>();

function advanceSuggestionThroughTyping(
  current: AiGhostSuggestion,
  tr: Transaction
): AiGhostSuggestion | null {
  if (!tr.docChanged) {
    return tr.selection ? null : current;
  }
  let changeCount = 0;
  let fromA = 0;
  let toA = 0;
  let insertedText = "";
  tr.changes.iterChanges((fA, tA, _fB, _tB, inserted) => {
    changeCount += 1;
    fromA = fA;
    toA = tA;
    insertedText = inserted.toString();
  });

  if (
    changeCount !== 1 ||
    fromA !== current.from ||
    toA !== current.from ||
    insertedText.length === 0 ||
    !current.text.startsWith(insertedText)
  ) {
    return null;
  }

  const nextFrom = current.from + insertedText.length;
  if (tr.selection && (!tr.selection.main.empty || tr.selection.main.head !== nextFrom)) {
    return null;
  }

  const remaining = current.text.slice(insertedText.length);
  return remaining.length > 0 ? { from: nextFrom, text: remaining } : null;
}

export const aiGhostSuggestionField = StateField.define<AiGhostSuggestion | null>({
  create: () => null,
  update(value, tr) {
    let explicitlySet = false;
    for (const effect of tr.effects) {
      if (effect.is(setAiGhostSuggestion)) {
        value = effect.value;
        explicitlySet = true;
      }
    }
    if (explicitlySet) {
      return value;
    }
    if (value && (tr.docChanged || tr.selection)) {
      return advanceSuggestionThroughTyping(value, tr);
    }
    return value;
  }
});

class AiGhostWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }

  override eq(other: AiGhostWidget): boolean {
    return other.text === this.text;
  }

  override toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-ai-ghost";

    const lines = this.text.split("\n");
    const firstLine = document.createElement("span");
    firstLine.className = "cm-ai-ghost-text";
    firstLine.textContent = lines[0] ?? "";
    span.appendChild(firstLine);

    const extraLineCount = lines.length - 1;
    if (extraLineCount > 0) {
      const badge = document.createElement("span");
      badge.className = "cm-ai-ghost-badge";
      badge.textContent = `↵ +${extraLineCount} line${extraLineCount > 1 ? "s" : ""} · Tab`;
      span.appendChild(badge);
    }

    return span;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

const aiGhostDecorationField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(_decorations, tr) {
    const suggestion = tr.state.field(aiGhostSuggestionField);
    if (!suggestion || suggestion.text.length === 0) {
      return Decoration.none;
    }
    const widget = Decoration.widget({
      side: 1,
      widget: new AiGhostWidget(suggestion.text)
    });
    return Decoration.set([widget.range(suggestion.from)]);
  },
  provide: (field) => EditorView.decorations.from(field)
});

const aiGhostTimers = new WeakMap<EditorView, ReturnType<typeof setTimeout>>();
const aiGhostAbortControllers = new WeakMap<EditorView, AbortController>();

export function cancelAiGhostRequest(view: EditorView): void {
  const pendingTimer = aiGhostTimers.get(view);
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    aiGhostTimers.delete(view);
  }
  const controller = aiGhostAbortControllers.get(view);
  if (controller) {
    controller.abort();
    aiGhostAbortControllers.delete(view);
  }
}

async function requestAiGhost(view: EditorView, force = false): Promise<void> {
  if (!force && !isAiInlineCompletionEnabled()) {
    return;
  }
  if (isCmImeActive(view)) {
    onCmImeSettled(view, () => {
      void requestAiGhost(view, force);
    });
    return;
  }

  const state = view.state;
  const { main } = state.selection;
  if (!main.empty) {
    return;
  }

  // If a forward-continued ghost suggestion is already displayed at the caret,
  // avoid redundant network chatter unless manually forced.
  const existing = state.field(aiGhostSuggestionField, false);
  if (!force && existing && existing.from === main.head && existing.text.length > 0) {
    return;
  }

  const doc = state.doc;
  const head = main.head;
  const position = positionAt(doc, head);
  const input = buildAiCompletionRequestInput(
    doc.toString(),
    head,
    position.lineNumber,
    position.column
  );
  if (input.prefix.trim().length === 0) {
    return;
  }

  const controller = new AbortController();
  aiGhostAbortControllers.set(view, controller);

  const completion = await requestAiCompletionText(input, controller.signal);
  if (aiGhostAbortControllers.get(view) === controller) {
    aiGhostAbortControllers.delete(view);
  }
  if (!completion || controller.signal.aborted || !view.dom.isConnected) {
    return;
  }
  if (isCmImeActive(view)) {
    return;
  }
  if (view.state.doc !== doc || view.state.selection.main.head !== head) {
    return;
  }
  view.dispatch({ effects: setAiGhostSuggestion.of({ from: head, text: completion }) });
}

const aiGhostRequestListener = EditorView.updateListener.of((update) => {
  if (!update.docChanged && !update.selectionSet) {
    return;
  }
  cancelAiGhostRequest(update.view);

  if (
    isCmImeActive(update.view) ||
    update.transactions.some((tr) => tr.isUserEvent("input.type.compose"))
  ) {
    return;
  }

  // Only auto-trigger after actual document edits (like VS Code inlineSuggest),
  // not when merely clicking around to read paragraphs.
  if (!update.docChanged) {
    return;
  }

  const state = update.state;
  aiGhostTimers.set(
    update.view,
    setTimeout(() => {
      aiGhostTimers.delete(update.view);
      if (!update.view.dom.isConnected || isCmImeActive(update.view)) {
        return;
      }
      const current = update.view.state;
      if (current.doc !== state.doc || !current.selection.main.eq(state.selection.main)) {
        return;
      }
      void requestAiGhost(update.view);
    }, getAiCompletionLimits().inlineDebounceMs)
  );
});

/**
 * Accepts the active ghost suggestion, inserting the full suggestion text
 * (including multi-line continuations). Returns false when no ghost is active
 * so the Tab chain can fall through to snippets / list indent.
 */
export const acceptAiGhostSuggestion: Command = (view) => {
  const suggestion = view.state.field(aiGhostSuggestionField, false);
  if (!suggestion || suggestion.text.length === 0) {
    return false;
  }
  view.dispatch({
    changes: { from: suggestion.from, insert: suggestion.text },
    effects: setAiGhostSuggestion.of(null),
    selection: { anchor: suggestion.from + suggestion.text.length },
    userEvent: "input.complete"
  });
  return true;
};

/** Accepts only the next word/token of the active ghost suggestion (`Ctrl+Right` / partial accept). */
export const acceptAiGhostNextWord: Command = (view) => {
  const suggestion = view.state.field(aiGhostSuggestionField, false);
  if (!suggestion || suggestion.text.length === 0) {
    return false;
  }
  const match = /^(\s*\S+|\s+)/.exec(suggestion.text);
  const chunk = match ? match[0] : suggestion.text;
  const remaining = suggestion.text.slice(chunk.length);
  view.dispatch({
    changes: { from: suggestion.from, insert: chunk },
    effects: setAiGhostSuggestion.of(
      remaining.length > 0 ? { from: suggestion.from + chunk.length, text: remaining } : null
    ),
    selection: { anchor: suggestion.from + chunk.length },
    userEvent: "input.complete"
  });
  return true;
};

/** Clears the active ghost suggestion; false when none is active. */
export const clearAiGhostSuggestion: Command = (view) => {
  if (!view.state.field(aiGhostSuggestionField, false)) {
    return false;
  }
  view.dispatch({ effects: setAiGhostSuggestion.of(null) });
  return true;
};

/** Manually requests an inline AI ghost suggestion at the current caret (`Alt+\`). */
export const triggerAiGhostSuggestion: Command = (view) => {
  cancelAiGhostRequest(view);
  void requestAiGhost(view, true);
  return true;
};

export function createCmAiInlineCompletionExtension(): Extension {
  return [aiGhostSuggestionField, aiGhostDecorationField, aiGhostRequestListener];
}
