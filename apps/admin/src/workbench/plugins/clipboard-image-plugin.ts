import type { ClipboardImageInput, PluginDefinition } from "../types";

const IMAGE_FILE_NAME_PATTERN = /\.(png|jpe?g|gif|webp|svg|bmp)$/i;
const SYNTHESIZED_IMAGE_NAME_PATTERN = /^(?:image|pasted[-_]?image|clipboard[-_]?image|blob)(?:\.[a-z0-9]+)?$/i;

export interface ClipboardDataLike {
  readonly files?: ArrayLike<File> | null;
  readonly items?: ArrayLike<{
    readonly kind: string;
    readonly type: string;
    getAsFile(): File | null;
  }> | null;
  getData?(format: string): string;
}

function isImageFile(file: File): boolean {
  return file.type.startsWith("image/") || IMAGE_FILE_NAME_PATTERN.test(file.name);
}

function isSynthesizedClipboardImage(file: File): boolean {
  const trimmed = file.name.trim();
  return trimmed.length === 0 || SYNTHESIZED_IMAGE_NAME_PATTERN.test(trimmed);
}

/**
 * Extracts image `File` objects from a paste `DataTransfer` without duplicating
 * the same clipboard image across `clipboardData.files` and `clipboardData.items`.
 *
 * Root causes of the "Ctrl+V creates 2 images" bug fixed here:
 * 1. Blink/Chromium exposes a single copied screenshot in BOTH `clipboardData.files`
 *    AND `clipboardData.items`. Calling `item.getAsFile()` synthesizes a fresh
 *    `File` whose `lastModified` is `Date.now()` at call time; whenever the
 *    millisecond clock ticks between reading `.files` and calling `.getAsFile()`,
 *    `lastModified` differs by 1ms and naive metadata deduplication fails.
 * 2. On Windows (Explorer / WeChat / Office), copying a single image file can
 *    populate `files` with BOTH the named disk file (`photo.png`) AND a
 *    synthesized bitmap preview (`image.png`). When real named image files are
 *    present alongside a synthesized `image.png` and non-file metadata items
 *    (`text/html` / `text/plain`), drop the redundant synthesized bitmap.
 */
export function extractClipboardImageFiles(clipboardData: ClipboardDataLike | null | undefined): File[] {
  if (!clipboardData) {
    return [];
  }

  const fromFiles = Array.from(clipboardData.files ?? []).filter(isImageFile);
  let candidates: File[];

  if (fromFiles.length > 0) {
    candidates = fromFiles;
  } else {
    candidates = Array.from(clipboardData.items ?? [])
      .filter((item) => item.kind === "file")
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null && isImageFile(file));
  }

  if (candidates.length <= 1) {
    return candidates;
  }

  const realNamedFiles = candidates.filter((file) => !isSynthesizedClipboardImage(file));
  const synthesizedFiles = candidates.filter((file) => isSynthesizedClipboardImage(file));
  if (realNamedFiles.length === 1 && synthesizedFiles.length === 1) {
    // One real copied image file + one OS-synthesized clipboard bitmap preview.
    return realNamedFiles;
  }

  // Deduplicate remaining entries without relying on `lastModified` (which can
  // drift by 1ms across synthesized File wrappers of the same clipboard object).
  return candidates.filter(
    (file, index, list) =>
      list.findIndex(
        (other) =>
          other.name === file.name &&
          other.size === file.size &&
          other.type === file.type &&
          (isSynthesizedClipboardImage(file) || other.lastModified === file.lastModified)
      ) === index
  );
}

/**
 * Deduplicates converted base64 image payloads so two clipboard representations
 * carrying identical binary image content never upload twice in one paste.
 */
export function dedupeClipboardImagePayloads(images: ClipboardImageInput[]): ClipboardImageInput[] {
  const seenBase64 = new Set<string>();
  const unique: ClipboardImageInput[] = [];
  for (const image of images) {
    if (!image.base64Data || seenBase64.has(image.base64Data)) {
      continue;
    }
    seenBase64.add(image.base64Data);
    unique.push(image);
  }
  return unique;
}

/**
 * Guards against duplicate `ClipboardEvent` dispatches (e.g. Electron accelerator
 * + native paste or rapid key-bounce arriving while the first upload is still
 * awaiting network I/O) for the exact same image signature.
 */
export function createClipboardPasteDeduplicator(cooldownMs = 180) {
  let inFlightSignature: string | null = null;
  let lastCompletedSignature: string | null = null;
  let lastCompletedAt = 0;

  return {
    tryAcquire(signature: string, now = Date.now()): boolean {
      if (!signature) {
        return false;
      }
      if (inFlightSignature === signature) {
        return false;
      }
      if (lastCompletedSignature === signature && now - lastCompletedAt < cooldownMs) {
        return false;
      }
      inFlightSignature = signature;
      return true;
    },
    release(signature: string, now = Date.now()): void {
      if (inFlightSignature === signature) {
        inFlightSignature = null;
      }
      lastCompletedSignature = signature;
      lastCompletedAt = now;
    }
  };
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      resolve(result.split(",")[1] ?? "");
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read clipboard image."));
    reader.readAsDataURL(blob);
  });
}

const pasteDeduplicator = createClipboardPasteDeduplicator(180);

export const clipboardImagePlugin: PluginDefinition = {
  id: "clipboard-image",
  label: "Clipboard Images",
  description: "Uploads pasted image content or copied image files and inserts Markdown references.",
  activate(context) {
    context.registerPasteHandler({
      id: "clipboard-image",
      async handle({ event, editor, activeDocument, uploadClipboardImages }) {
        if (
          !activeDocument ||
          (activeDocument.kind !== "article" &&
            activeDocument.kind !== "projectTask" &&
            activeDocument.kind !== "projectLog")
        ) {
          return false;
        }

        const imageFiles = extractClipboardImageFiles(event.clipboardData);
        if (imageFiles.length === 0) {
          return false;
        }

        event.preventDefault();
        event.stopPropagation();

        const signature = imageFiles
          .map((file) => `${file.type}:${file.size}:${file.name}`)
          .join("|");

        if (!pasteDeduplicator.tryAcquire(signature)) {
          return true;
        }

        try {
          const textPayload = event.clipboardData?.getData("text/plain") ?? "";
          const converted = await Promise.all(
            imageFiles.map(async (file, index) => ({
              mimeType: file.type || "image/png",
              base64Data: await blobToBase64(file),
              fileName: file.name || `pasted-image-${index + 1}`
            }))
          );
          const images = dedupeClipboardImagePayloads(converted);
          if (images.length === 0) {
            return true;
          }

          const uploadTarget =
            activeDocument.kind === "article"
              ? { kind: "article" as const, articlePath: activeDocument.articlePath }
              : { kind: "media" as const };
          const uploadedAssets = await uploadClipboardImages(uploadTarget, images);
          const imageMarkdown = uploadedAssets
            .map((asset, index) => `![pasted-image-${index + 1}](${asset.markdownPath})`)
            .join("\n");
          const trimmedText = textPayload.trim();
          // Ignore plain-text payload if it is merely the file name of the copied image.
          const shouldKeepText =
            trimmedText.length > 0 &&
            !imageFiles.some((file) => file.name && trimmedText === file.name);
          const combinedText = [shouldKeepText ? trimmedText : "", imageMarkdown]
            .filter(Boolean)
            .join("\n\n");
          const selection = editor.getSelection();
          const position = editor.getPosition();
          const insertionRange =
            selection ??
            (position
              ? {
                  startLineNumber: position.lineNumber,
                  startColumn: position.column,
                  endLineNumber: position.lineNumber,
                  endColumn: position.column
                }
              : {
                  startLineNumber: 1,
                  startColumn: 1,
                  endLineNumber: 1,
                  endColumn: 1
                });

          editor.pushUndoStop();
          editor.executeEdits("clipboard-image", [
            {
              range: insertionRange,
              text: combinedText
            }
          ]);
          editor.pushUndoStop();
          editor.focus();
          return true;
        } finally {
          pasteDeduplicator.release(signature);
        }
      }
    });
  }
};
