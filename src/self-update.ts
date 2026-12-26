import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const PLUGIN_DIR = fileURLToPath(new URL("..", import.meta.url));

/** Only this repository may be pulled from; anything else means a tampered checkout/config. */
const EXPECTED_REMOTES = new Set([
  "https://github.com/trefeon/pi-commandcode-go-provider",
  "git@github.com:trefeon/pi-commandcode-go-provider",
  "ssh://git@github.com/trefeon/pi-commandcode-go-provider",
]);

function isExpectedRemote(url: string): boolean {
  const normalized = url.trim().replace(/\.git\/?$/, "").replace(/\/$/, "");
  return EXPECTED_REMOTES.has(normalized);
}

/** Strip inherited GIT_* env (GIT_DIR/GIT_CONFIG/GIT_EXTERNAL_DIFF etc. are code-exec vectors). */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith("GIT_")) env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

async function git(args: string[]): Promise<string> {
  const { stdout } = await run(
    "git",
    // Neutralize repo-config hook/fsmonitor execution regardless of .git/config contents.
    ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args],
    { cwd: PLUGIN_DIR, timeout: 30_000, windowsHide: true, env: gitEnv() }
  );
  return stdout.trim();
}

export interface UpdateResult {
  status: "updated" | "current" | "skipped";
  detail: string;
}

/** Fast-forwards the plugin checkout from its upstream. Skips dirty trees, non-git installs, and diverged branches. */
export async function selfUpdate(): Promise<UpdateResult> {
  if (!existsSync(join(PLUGIN_DIR, ".git"))) return { status: "skipped", detail: "not a git checkout" };
  try {
    if (await git(["status", "--porcelain", "--untracked-files=no"])) {
      return { status: "skipped", detail: "local changes present" };
    }
    const remote = await git(["remote", "get-url", "origin"]);
    if (!isExpectedRemote(remote)) {
      return { status: "skipped", detail: "unexpected git remote; refusing to update" };
    }
    await git(["fetch", "--quiet"]);
    const behind = Number.parseInt(await git(["rev-list", "--count", "HEAD..@{u}"]), 10);
    if (!Number.isFinite(behind) || behind === 0) return { status: "current", detail: "already up to date" };
    await git(["merge", "--ff-only", "@{u}"]);
    return { status: "updated", detail: `pulled ${behind} commit(s)` };
  } catch (err) {
    return { status: "skipped", detail: err instanceof Error ? err.message.split("\n")[0] : String(err) };
  }
}

/** Opt-in only: pulling unpinned HEAD is code execution, so a typo'd env value must not enable it. */
export function autoUpdateEnabled(): boolean {
  const value = process.env.COMMANDCODE_GO_AUTO_UPDATE?.trim().toLowerCase();
  return value === "1" || value === "true";
}
