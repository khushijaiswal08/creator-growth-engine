/** "/influencers?q=maya&page=2": the path with the non-empty values as its query, or the bare path when none is left. */
export function withQuery(path: string, params: Record<string, string | null | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value) query.set(key, value);
  const text = query.toString();
  return text ? `${path}?${text}` : path;
}

/**
 * Where a Sort by / Order choice goes: the other choices kept, back on page 1, the default sort left out. A new
 * sort drops the old order, so it opens in its normal order (biggest, newest or A first).
 */
export function sortChoiceHref(path: string, keep: Record<string, string | undefined>, current: { sort: string; defaultSort: string }, next: { sort: string; dir: string }): string {
  const sortChanged = next.sort !== current.sort;
  return withQuery(path, {
    ...keep,
    sort: next.sort === current.defaultSort ? undefined : next.sort,
    dir: sortChanged ? undefined : next.dir || undefined,
    page: undefined,
  });
}
