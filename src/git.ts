import { existsSync, lstatSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { resolveReferencePath } from "./resolve.ts";
import { withFileLock } from "./file-lock.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ResolvedReference } from "./types.ts";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_GIT_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_CONCURRENT_SYNCS = 4;

type GitState = { kind: "available" } | { kind: "synchronized" } | { kind: "failed"; warning: string };
const gitStates = new WeakMap<ResolvedReference, GitState>();
const activeOperations = new WeakMap<ResolvedReference, number>();
const verifiedConfigs = new WeakMap<ResolvedReference, string>();

export async function getReferenceStatus(pi: ExtensionAPI, reference: ResolvedReference, options: GitSyncOptions = {}): Promise<string> {
  if (reference.kind === "local") return `${reference.alias} | local | path ${reference.resolvedPath ?? "unavailable"}`;
  const state = gitStates.get(reference);
  const sync = (activeOperations.get(reference) ?? 0) > 0 ? "syncing" : state?.kind ?? "pending";
  const target = getTargetDir(reference);
  const fields = [reference.alias, "git", `path ${target ?? "unavailable"}`, `branch ${reference.branch ?? "default (remote HEAD)"}`, `sync ${sync}${sync === "failed" && state?.kind === "failed" ? ` (${state.warning})` : ""}`];
  try {
    if (target && await hasMatchingCheckout(pi, reference, target, options)) {
      fields.push(`commit ${(await execGit(pi, ["-C", target, "rev-parse", "--verify", "HEAD^{commit}"], options)).trim()}`);
    } else fields.push("checkout unavailable");
  } catch (error) {
    fields.push(`checkout unavailable (${errorMessage(error)})`);
  }
  return fields.join(" | ");
}

type GitOperationResult = {
  action: GitSyncAction | "cancelled";
  warning?: string;
};

export type GitSyncOptions = {
  signal?: AbortSignal;
};

export type GitSyncAction = "cloned" | "refreshed" | "unchanged" | "failed";

export type GitSyncResult = {
  alias: string;
  action: GitSyncAction;
  warning?: string;
};

function cacheKey(reference: ResolvedReference): string {
  const input = `${reference.repository ?? ""}\n${reference.branch ?? ""}\n${reference.referenceBaseDir ?? ""}`;
  return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

function normalizeGitUrl(repository: string, baseDir = process.cwd()): string {
  if (/^(https?:\/\/|ssh:\/\/|git:\/\/|git@)/i.test(repository)) {
    return repository;
  }

  if (repository.startsWith("github.com/")) {
    return `https://${repository}${repository.endsWith(".git") ? "" : ".git"}`;
  }

  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/.test(repository)) {
    return `https://github.com/${repository}${repository.endsWith(".git") ? "" : ".git"}`;
  }

  if (isAbsolute(repository) || repository.startsWith("./") || repository.startsWith("../") || repository.startsWith("~/") || repository === "." || repository === "..") {
    return resolveReferencePath(baseDir, repository);
  }

  return repository;
}

function getCacheRoot(): string {
  return join(getAgentDir(), "cache", "references");
}

function getTargetDir(reference: ResolvedReference): string | undefined {
  if (reference.kind !== "git" || !reference.repository) {
    return undefined;
  }
  return join(getCacheRoot(), `${reference.alias}-${cacheKey(reference)}`);
}

function isGitCheckout(path: string): boolean {
  return existsSync(join(path, ".git"));
}

function gitConfigStamp(checkout: string): string | undefined {
  const gitDir = join(checkout, ".git");
  try {
    if (!lstatSync(gitDir).isDirectory()) return undefined;
    const config = lstatSync(join(gitDir, "config"), { bigint: true });
    if (config.isFile()) return `${config.dev}:${config.ino}:${config.mtimeNs}:${config.ctimeNs}:${config.size}`;
  } catch {
    return undefined;
  }
}

export function hasVerifiedGitCheckout(reference: ResolvedReference): boolean {
  const stamp = verifiedConfigs.get(reference);
  return stamp !== undefined && reference.resolvedPath !== undefined && stamp === gitConfigStamp(reference.resolvedPath);
}

function comparableRepository(repository: string, baseDir?: string): string {
  let normalized = normalizeGitUrl(repository, baseDir);
  if (!/^(https?:\/\/|ssh:\/\/|git:\/\/|git@)/i.test(normalized)) {
    try {
      normalized = realpathSync.native(normalized);
    } catch {
      // Keep the resolved lexical path when the local repository disappeared.
    }
  }
  normalized = normalized.replace(/\/+$/, "").replace(/\.git$/i, "");
  return normalized.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, (scheme) => scheme.toLowerCase());
}

async function hasMatchingCheckout(
  pi: ExtensionAPI,
  reference: ResolvedReference,
  targetDir: string,
  options: GitSyncOptions,
): Promise<boolean> {
  if (!isGitCheckout(targetDir)) {
    return false;
  }

  const stamp = gitConfigStamp(targetDir);
  const origin = (await execGit(pi, ["-C", targetDir, "config", "--local", "--no-includes", "--get", "remote.origin.url"], options)).trim();
  const matches = Boolean(origin && reference.repository &&
    comparableRepository(origin) === comparableRepository(reference.repository, reference.referenceBaseDir));
  if (matches && stamp !== undefined && stamp === gitConfigStamp(targetDir)) {
    verifiedConfigs.set(reference, stamp);
  } else {
    verifiedConfigs.delete(reference);
  }
  return matches;
}

async function execGit(pi: ExtensionAPI, args: string[], options: GitSyncOptions): Promise<string> {
  options.signal?.throwIfAborted();
  const result = await pi.exec("git", args, { timeout: DEFAULT_TIMEOUT_MS, signal: options.signal, maxBuffer: MAX_GIT_OUTPUT_BYTES });
  options.signal?.throwIfAborted();
  if (result.truncated) throw new Error("Git output exceeded the 4 MiB limit; operation stopped");
  if (result.killed) throw new Error("Git command cancelled or timed out");
  if (result.code !== 0) throw new Error(result.stderr.trim() || `git exited with ${result.code}`);
  return result.stdout;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function failedResult(message: string): GitOperationResult {
  return {
    action: "failed",
    warning: message,
  };
}

function applyOperationResult(
  reference: ResolvedReference,
  targetDir: string,
  result: GitOperationResult,
  refresh = false,
): void {
  activeOperations.set(reference, (activeOperations.get(reference) ?? 1) - 1);
  if (result.action === "cancelled") return;
  if (result.action === "failed") {
    gitStates.set(reference, { kind: "failed", warning: result.warning ?? "Git operation failed" });
  } else if (refresh || !gitStates.has(reference)) {
    gitStates.set(reference, { kind: refresh ? "synchronized" : "available" });
  }
  // A failed clone must not be exposed as a usable filesystem path. An
  // existing checkout remains usable when only its refresh failed.
  if (result.action === "failed") {
    if (!refresh || !hasVerifiedGitCheckout(reference)) {
      verifiedConfigs.delete(reference);
      reference.resolvedPath = undefined;
    }
    return;
  }

  reference.resolvedPath = targetDir;
}

async function runLockedGitOperation(
  targetDir: string,
  operation: (signal: AbortSignal) => Promise<GitOperationResult>,
  signal?: AbortSignal,
): Promise<GitOperationResult> {
  try {
    signal?.throwIfAborted();
    await mkdir(dirname(targetDir), { recursive: true });
    const resource = join(await realpath(dirname(targetDir)), basename(targetDir));
    return await withFileLock(resource, operation, signal);
  } catch (error) {
    return signal?.aborted
      ? { action: "cancelled", warning: errorMessage(error) }
      : failedResult(errorMessage(error));
  }
}

async function cloneReference(
  pi: ExtensionAPI,
  reference: ResolvedReference,
  targetDir: string,
  options: GitSyncOptions,
): Promise<GitOperationResult> {
  if (!reference.repository) {
    return failedResult(`Reference "${reference.alias}" is missing repository`);
  }

  options.signal?.throwIfAborted();
  if (existsSync(targetDir)) {
    return failedResult(`Checkout "${reference.alias}" cannot be reused; existing files preserved. Check its origin and save local work before repairing it.`);
  }

  const tempDir = await mkdtemp(`${targetDir}.tmp-`);

  const cloneUrl = normalizeGitUrl(reference.repository, reference.referenceBaseDir);
  const args = ["clone", "--depth", "1", "--single-branch", "--no-tags"];
  if (isAbsolute(cloneUrl)) args.push("--no-local");
  if (reference.branch) {
    args.push("--branch", reference.branch);
  }
  args.push("--", cloneUrl, tempDir);

  try {
    await execGit(pi, args, options);
    options.signal?.throwIfAborted();
    const stamp = gitConfigStamp(tempDir);
    await rename(tempDir, targetDir);
    if (stamp !== undefined) verifiedConfigs.set(reference, stamp);
    return { action: "cloned" };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function refreshReference(
  pi: ExtensionAPI,
  reference: ResolvedReference,
  targetDir: string,
  options: GitSyncOptions,
): Promise<GitOperationResult> {
  if (!reference.repository) {
    return failedResult(`Reference "${reference.alias}" is missing repository`);
  }

  const status = await execGit(pi, ["-C", targetDir, "status", "--porcelain", "--untracked-files=all"], options);
  if (status.trim()) {
    return failedResult(`checkout "${reference.alias}" has local changes; refresh skipped`);
  }

  const fetchArgs = [
    "-C",
    targetDir,
    "fetch",
    "--depth",
    "1",
    "--no-tags",
    "origin",
  ];
  if (reference.branch) {
    fetchArgs.push(reference.branch);
  }

  await execGit(pi, fetchArgs, options);
  await execGit(pi, ["-C", targetDir, "checkout", "--detach", "--no-overwrite-ignore", "FETCH_HEAD"], options);

  return { action: "refreshed" };
}

export async function materializeGitReference(
  pi: ExtensionAPI,
  reference: ResolvedReference,
  options: GitSyncOptions = {},
): Promise<string | undefined> {
  const targetDir = getTargetDir(reference);
  if (!targetDir) {
    return undefined;
  }

  activeOperations.set(reference, (activeOperations.get(reference) ?? 0) + 1);
  const result = await runLockedGitOperation(targetDir, async (signal) => {
    const lockedOptions = { signal };
    if (await hasMatchingCheckout(pi, reference, targetDir, lockedOptions)) {
      return { action: "unchanged" };
    }

    return cloneReference(pi, reference, targetDir, lockedOptions);
  }, options.signal);

  applyOperationResult(reference, targetDir, result);
  return result.warning;
}

export async function synchronizeGitReference(
  pi: ExtensionAPI,
  reference: ResolvedReference,
  options: GitSyncOptions = {},
): Promise<GitSyncResult> {
  const targetDir = getTargetDir(reference);
  if (!targetDir) {
    const warning = `Reference "${reference.alias}" is missing repository`;
    return { alias: reference.alias, action: "failed", warning };
  }

  activeOperations.set(reference, (activeOperations.get(reference) ?? 0) + 1);
  const result = await runLockedGitOperation(targetDir, async (signal) => {
    const lockedOptions = { signal };
    if (await hasMatchingCheckout(pi, reference, targetDir, lockedOptions)) {
      return refreshReference(pi, reference, targetDir, lockedOptions);
    }

    return cloneReference(pi, reference, targetDir, lockedOptions);
  }, options.signal);

  applyOperationResult(reference, targetDir, result, true);
  return {
    alias: reference.alias,
    action: result.action === "cancelled" ? "failed" : result.action,
    warning: result.warning,
  };
}

export async function synchronizeAllGitReferences(
  pi: ExtensionAPI,
  references: ResolvedReference[],
  options: GitSyncOptions = {},
): Promise<GitSyncResult[]> {
  const gitReferences = references.filter((reference) => reference.kind === "git");
  const results: GitSyncResult[] = [];
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < gitReferences.length) {
      const index = nextIndex++;
      const reference = gitReferences[index];
      if (options.signal?.aborted) {
        results[index] = { alias: reference.alias, action: "failed", warning: "Git synchronization cancelled" };
        continue;
      }
      try {
        results[index] = await synchronizeGitReference(pi, reference, options);
      } catch (error: unknown) {
        results[index] = { alias: reference.alias, action: "failed", warning: errorMessage(error) };
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_SYNCS, gitReferences.length) }, () => worker()));
  return results;
}
