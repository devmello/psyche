import type { MethodResult } from "@psyche/protocol";

export type ExportFile = MethodResult<"memory.export">;

/** Saves the export zip as a download, when the shell has no save of its own. */
export function downloadExport(file: ExportFile): void {
  if (typeof URL.createObjectURL !== "function" || typeof document === "undefined") return;
  const bytes = Uint8Array.from(atob(file.data), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: file.mime }));
  const link = document.createElement("a");
  link.href = url;
  link.download = file.filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
