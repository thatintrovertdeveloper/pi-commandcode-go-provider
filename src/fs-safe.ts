import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";

/** True when `path` exists and is a symlink (lstat, never follows). */
export function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Atomically replaces `target` with `content` (mode 0600 by default):
 * writes a unique temp file in the same directory, fsyncs, then renames.
 * Refuses to follow a symlinked target, so a planted symlink can never
 * redirect the write into an unrelated file.
 */
export function writeFileAtomicNoFollow(target: string, content: string, mode = 0o600): void {
  if (isSymlink(target)) {
    throw new Error(`Refusing to write through symlink: ${target}`);
  }
  const tmp = `${target}.tmp-${process.pid}-${Math.floor(Math.random() * 1e9).toString(36)}`;
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "wx", mode);
    writeFileSync(fd, content, "utf-8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, target);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Reads a UTF-8 file only when it is a regular file within `maxBytes`.
 * Returns undefined for missing/oversized/non-regular files.
 */
export function readTextCapped(path: string, maxBytes: number): string | undefined {
  try {
    if (!existsSync(path)) return undefined;
    const stats = statSync(path);
    if (!stats.isFile() || stats.size > maxBytes) return undefined;
    return readFileSync(path, "utf-8");
  } catch {
    return undefined;
  }
}

