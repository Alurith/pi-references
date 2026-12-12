import { type Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import type { AutocompleteItem, AutocompleteProvider, AutocompleteSuggestions } from "@earendil-works/pi-tui";
import { resolveInsideRoot } from "./resolve.ts";
import { formatReferencePath, parseReferenceQueryAtCursor } from "./tokenize.ts";
import type { ResolvedReference } from "./types.ts";

const MAX_SUGGESTIONS = 50;
const DIRECTORY_CACHE_TTL_MS = 500;
const MAX_DIRECTORY_CACHE_ENTRIES = 128;
const directoryCache = new Map<string, { expiresAt: number; entries: Dirent<string>[] }>();

type EnsureReferenceAvailable = (reference: ResolvedReference, signal?: AbortSignal) => Promise<void>;

function createAliasItem(reference: ResolvedReference): AutocompleteItem {
  const item: AutocompleteItem = {
    value: `@${reference.alias}`,
    label: `@${reference.alias}`,
  };
  const description = reference.description ?? reference.resolvedPath ?? reference.repository;
  if (description) {
    item.description = description;
  }
  return item;
}

async function listReferenceItems(
  reference: ResolvedReference,
  pathQuery: string,
  quoted: boolean,
  signal?: AbortSignal,
): Promise<AutocompleteItem[]> {
  const root = reference.resolvedPath;
  if (!root || signal?.aborted) {
    return [];
  }

  if (pathQuery.startsWith("/")) {
    return [];
  }

  const normalized = pathQuery;
  const segments = normalized.split("/");
  const partial = segments.pop() ?? "";
  const baseRelative = segments.filter(Boolean).join("/");
  const baseDir = resolveInsideRoot(root, baseRelative);

  if (!baseDir) {
    return [];
  }

  const cached = directoryCache.get(baseDir);
  let entries: Dirent<string>[];
  if (cached && cached.expiresAt > Date.now()) {
    entries = cached.entries;
  } else {
    try {
      entries = await readdir(baseDir, { withFileTypes: true, encoding: "utf8" });
    } catch {
      return [];
    }
    if (signal?.aborted) {
      return [];
    }
    directoryCache.set(baseDir, { expiresAt: Date.now() + DIRECTORY_CACHE_TTL_MS, entries });
    if (directoryCache.size > MAX_DIRECTORY_CACHE_ENTRIES) {
      const oldest = directoryCache.keys().next().value;
      if (oldest) directoryCache.delete(oldest);
    }
  }

  const prefix = partial.toLowerCase();
  const matches: { name: string; relative: string; directory: boolean }[] = [];
  const symlinks: Promise<void>[] = [];
  for (const entry of entries) {
    if (!entry.name.toLowerCase().startsWith(prefix)) continue;
    const relative = baseRelative ? `${baseRelative}/${entry.name}` : entry.name;
    if (!entry.isSymbolicLink()) {
      matches.push({ name: entry.name, relative, directory: entry.isDirectory() });
      continue;
    }
    const target = resolveInsideRoot(root, relative);
    if (!target || signal?.aborted) continue;
    symlinks.push(stat(target).then(
      (metadata) => { matches.push({ name: entry.name, relative, directory: metadata.isDirectory() }); },
      () => {},
    ));
  }
  if (symlinks.length > 0) await Promise.all(symlinks);
  if (signal?.aborted) return [];

  return matches
    .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name))
    .slice(0, MAX_SUGGESTIONS)
    .map(({ relative, directory }) => {
      const path = `${reference.alias}/${relative}${directory ? "/" : ""}`;
      return {
        value: formatReferencePath(path, quoted),
        label: `@${path}`,
        description: directory ? "directory" : "file",
      } satisfies AutocompleteItem;
    });
}

export function createReferencesAutocompleteProvider(
  references: ReadonlyMap<string, ResolvedReference>,
  ensureReferenceAvailable: EnsureReferenceAvailable,
): (current: AutocompleteProvider) => AutocompleteProvider {
  return (current) => ({
    triggerCharacters: ["@"],
    async getSuggestions(lines, cursorLine, cursorCol, options): Promise<AutocompleteSuggestions | null> {
      const currentLine = lines[cursorLine] ?? "";
      const textBeforeCursor = currentLine.slice(0, cursorCol);
      const token = parseReferenceQueryAtCursor(textBeforeCursor);
      if (!token) {
        return current.getSuggestions(lines, cursorLine, cursorCol, options);
      }

      if (token.pathQuery === undefined) {
        const baseSuggestions = await current.getSuggestions(lines, cursorLine, cursorCol, options);

        // Keep bare `@` native: Pi's built-in file autocomplete remains the default.
        if (token.aliasQuery.length === 0) {
          return baseSuggestions;
        }

        if (options.signal.aborted) return null;
        const query = token.aliasQuery.toLowerCase();
        const referenceItems = Array.from(references.values())
          .filter((reference) => !reference.hidden && reference.alias.toLowerCase().includes(query))
          .slice(0, MAX_SUGGESTIONS)
          .map(createAliasItem);

        if (referenceItems.length === 0) {
          return baseSuggestions;
        }

        const baseItems = baseSuggestions?.items ?? [];
        const seen = new Set<string>();
        const items = [...referenceItems, ...baseItems]
          .filter((item) => {
            const key = item.value;
            if (seen.has(key)) {
              return false;
            }
            seen.add(key);
            return true;
          })
          .slice(0, MAX_SUGGESTIONS);

        return {
          prefix: baseSuggestions?.prefix ?? token.prefix,
          items,
        };
      }

      const reference = references.get(token.aliasQuery);
      if (!reference || reference.hidden) {
        return current.getSuggestions(lines, cursorLine, cursorCol, options);
      }

      await ensureReferenceAvailable(reference, options.signal);
      if (options.signal.aborted || reference.hidden || references.get(reference.alias) !== reference) {
        return null;
      }

      const items = await listReferenceItems(reference, token.pathQuery, token.prefix.startsWith('@"'), options.signal);
      if (options.signal.aborted || reference.hidden || references.get(reference.alias) !== reference) {
        return null;
      }
      if (items.length === 0) {
        return current.getSuggestions(lines, cursorLine, cursorCol, options);
      }

      return { prefix: token.prefix, items };
    },

    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
    },

    shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
      return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
    },
  });
}
