import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import * as yaml from "js-yaml";

export function splitFrontmatter(text: string): {
  frontmatterText: string | undefined;
  body: string;
} {
  // Accept CRLF and a leading BOM: block files are edited by hand and by
  // other tools on Windows, and a frontmatter that fails to parse silently
  // turns into body text with default metadata.
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source);
  if (!match) {
    return { frontmatterText: undefined, body: source };
  }

  return {
    frontmatterText: match[1],
    body: source.slice(match[0].length),
  };
}

export function buildFrontmatterDocument(
  frontmatter: Record<string, unknown>,
  body: string,
): string {
  const frontmatterYaml = yaml.dump(frontmatter, {
    lineWidth: 120,
    noRefs: true,
    sortKeys: true,
  });

  return `---\n${frontmatterYaml}---\n${body.trim()}\n`;
}

// Per-key promise chain: tasks for the same key run one at a time, in call
// order; different keys stay parallel. Used to serialize writes to one path
// within this process — on Windows, concurrent renames onto the same
// destination fail with EPERM even with unique temp names.
export function createKeyedLock() {
  const queues = new Map<string, Promise<unknown>>();
  return async function withKeyedLock<T>(key: string, task: () => Promise<T>): Promise<T> {
    // Windows paths are case-insensitive: "Persona.md" and "persona.md" are
    // the same file, so they must share one queue or the lock is bypassed.
    const lockKey = process.platform === "win32" ? key.toLowerCase() : key;
    const previous = queues.get(lockKey) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    queues.set(lockKey, run);
    const cleanup = () => {
      if (queues.get(lockKey) === run) queues.delete(lockKey);
    };
    run.then(cleanup, cleanup);
    return run;
  };
}

const atomicWriteLock = createKeyedLock();

const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

async function renameWithRetry(tempPath: string, filePath: string): Promise<void> {
  // Cross-process writers (another opencode instance, AV scan) can hold the
  // destination briefly; on Windows that surfaces as EPERM/EACCES/EBUSY on
  // rename. Back off briefly instead of failing the write.
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(tempPath, filePath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt >= 7) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}

export async function atomicWriteFile(
  filePath: string,
  content: string,
): Promise<void> {
  return atomicWriteLock(path.resolve(filePath), async () => {
    // A per-write temp name: two concurrent writers to the same block must not
    // share one temp path. With a fixed name the first `rename` consumes the temp
    // file and every other writer fails with ENOENT, so a concurrent
    // `memory_set`/`memory_replace` silently loses its update.
    const tempPath = path.join(
      path.dirname(filePath),
      `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
    );

    try {
      await fs.writeFile(tempPath, content, "utf-8");
      await renameWithRetry(tempPath, filePath);
    } catch (error) {
      await fs.rm(tempPath, { force: true }).catch(() => {});
      throw error;
    }
  });
}
