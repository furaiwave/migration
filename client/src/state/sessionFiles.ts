import type { SessionFile } from "./workspaceStore";
let serial = 0;
export function sessionId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    Date.now().toString(36) +
      "-" +
      (++serial).toString(36) +
      "-" +
      Math.random().toString(36).slice(2)
  );
}
/** File bytes stay outside Redux; only serializable references enter actions and state. */
export class SessionFiles {
  private readonly values = new Map<string, File>();
  private readonly identifiers = new WeakMap<File, string>();
  register(file: File): SessionFile {
    const id = this.identifiers.get(file) ?? sessionId();
    this.identifiers.set(file, id);
    this.values.set(id, file);
    return {
      id,
      name: file.name,
      size: file.size,
      type: file.type,
      lastModified: file.lastModified,
      relativePath: file.webkitRelativePath ?? "",
    };
  }
  restore(reference: SessionFile, file: File): void {
    this.values.set(reference.id, file);
    this.identifiers.set(file, reference.id);
    if (reference.relativePath && !file.webkitRelativePath) {
      try {
        Object.defineProperty(file, "webkitRelativePath", {
          value: reference.relativePath,
        });
      } catch {
        /* The reference still retains the relative path. */
      }
    }
  }
  get(id: string): File | undefined {
    return this.values.get(id);
  }
  retain(ids: ReadonlySet<string>): void {
    for (const id of this.values.keys())
      if (!ids.has(id)) this.values.delete(id);
  }
}
export const sessionFiles = new SessionFiles();
