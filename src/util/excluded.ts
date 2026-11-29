/**
 * Obsidian's "Excluded files" (Settings > Files and links): each entry is
 * either a path prefix ("Archive/") or a regular expression written between
 * slashes ("/\.draft\.md$/"). Returns a predicate over vault-relative paths.
 */
export function excludedMatcher(filters: unknown): (path: string) => boolean {
  const entries = Array.isArray(filters) ? filters.filter((f): f is string => typeof f === "string" && f.trim() !== "") : [];
  const tests = entries.map((entry) => {
    if (entry.length > 2 && entry.startsWith("/") && entry.endsWith("/")) {
      try {
        const re = new RegExp(entry.slice(1, -1));
        return (p: string) => re.test(p);
      } catch {
        return () => false;
      }
    }
    return (p: string) => p.startsWith(entry);
  });
  return (path) => tests.some((t) => t(path));
}

/** The filter entries themselves, for telling Claude about them. */
export function excludedEntries(filters: unknown): string[] {
  return Array.isArray(filters) ? filters.filter((f): f is string => typeof f === "string" && f.trim() !== "") : [];
}
