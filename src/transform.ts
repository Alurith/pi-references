import type { ResolvedReference } from "./types.ts";
import { resolveInsideRoot } from "./resolve.ts";
import { findReferenceTokens, type ReferenceToken } from "./tokenize.ts";

function resolveTokenPath(reference: ResolvedReference, rawPath: string | undefined): string | undefined {
  if (!reference.resolvedPath) {
    return undefined;
  }

  if (!rawPath || rawPath === "/") {
    return reference.resolvedPath;
  }

  return resolveInsideRoot(reference.resolvedPath, rawPath.replace(/^\//, ""));
}

export function expandReferencesInText(
  text: string,
  references: ReadonlyMap<string, ResolvedReference>,
  tokens: readonly ReferenceToken[] = findReferenceTokens(text),
): string {
  let result = text;
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i];
    const reference = references.get(token.alias);
    if (!reference) {
      continue;
    }

    const resolved = resolveTokenPath(reference, token.rawPath);
    if (!resolved) {
      continue;
    }

    const replacement = `${token.token} [resolved: ${resolved}]${token.trailing}`;
    result = `${result.slice(0, token.start)}${replacement}${result.slice(token.end)}`;
  }

  return result;
}
