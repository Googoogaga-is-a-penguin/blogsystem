import assert from "node:assert/strict";
import test from "node:test";

import {
  createClipboardPasteDeduplicator,
  dedupeClipboardImagePayloads,
  extractClipboardImageFiles
} from "./clipboard-image-plugin";

function makeFakeFile(name: string, type: string, size: number, lastModified: number): File {
  return {
    name,
    type,
    size,
    lastModified
  } as unknown as File;
}

test("extractClipboardImageFiles avoids duplicating one screenshot across files and items when lastModified ticks", () => {
  const fromFiles = makeFakeFile("image.png", "image/png", 20480, 1700000000100);
  const fromItems = makeFakeFile("image.png", "image/png", 20480, 1700000000101);

  const result = extractClipboardImageFiles({
    files: [fromFiles],
    items: [
      {
        kind: "file",
        type: "image/png",
        getAsFile: () => fromItems
      }
    ]
  });

  assert.equal(result.length, 1);
  assert.equal(result[0], fromFiles);
});

test("extractClipboardImageFiles falls back to items when clipboardData.files is empty", () => {
  const fromItems = makeFakeFile("image.png", "image/png", 4096, 1700000000200);
  const result = extractClipboardImageFiles({
    files: [],
    items: [
      {
        kind: "file",
        type: "image/png",
        getAsFile: () => fromItems
      }
    ]
  });

  assert.equal(result.length, 1);
  assert.equal(result[0], fromItems);
});

test("extractClipboardImageFiles drops synthesized bitmap preview when one named image file is copied", () => {
  const named = makeFakeFile("diagram-export.png", "image/png", 18200, 1699990000000);
  const synthesized = makeFakeFile("image.png", "image/png", 24100, 1700000000300);

  const result = extractClipboardImageFiles({
    files: [named, synthesized],
    items: []
  });

  assert.equal(result.length, 1);
  assert.equal(result[0].name, "diagram-export.png");
});

test("extractClipboardImageFiles preserves intentional multi-file image pastes", () => {
  const first = makeFakeFile("fig-1.png", "image/png", 12000, 1700000000001);
  const second = makeFakeFile("fig-2.png", "image/png", 15000, 1700000000002);

  const result = extractClipboardImageFiles({
    files: [first, second],
    items: []
  });

  assert.equal(result.length, 2);
});

test("dedupeClipboardImagePayloads removes identical base64 representations", () => {
  const deduped = dedupeClipboardImagePayloads([
    { mimeType: "image/png", base64Data: "AAAA", fileName: "image.png" },
    { mimeType: "image/png", base64Data: "AAAA", fileName: "pasted-image-2.png" },
    { mimeType: "image/png", base64Data: "BBBB", fileName: "second.png" }
  ]);

  assert.equal(deduped.length, 2);
  assert.equal(deduped[0].base64Data, "AAAA");
  assert.equal(deduped[1].base64Data, "BBBB");
});

test("createClipboardPasteDeduplicator blocks concurrent and bounce duplicates but allows later pastes", () => {
  const guard = createClipboardPasteDeduplicator(180);
  assert.equal(guard.tryAcquire("image/png:1024:image.png", 1000), true);
  // Concurrent duplicate while in-flight -> blocked
  assert.equal(guard.tryAcquire("image/png:1024:image.png", 1020), false);
  guard.release("image/png:1024:image.png", 1050);
  // Key-bounce duplicate 50ms after completion -> blocked
  assert.equal(guard.tryAcquire("image/png:1024:image.png", 1100), false);
  // Intentional paste 250ms later -> allowed
  assert.equal(guard.tryAcquire("image/png:1024:image.png", 1300), true);
  guard.release("image/png:1024:image.png", 1320);
});
