/**
 * Picks one sh:message / sh:resultMessage out of several language-tagged
 * variants. Shapes often carry the same message in several languages
 * ("…"@en, "…"@de); showing all of them run together is unreadable.
 *
 * Order: the first preferred language that has a message (exact tag or
 * primary subtag, so "de-CH" matches "de" and vice versa), then English,
 * then an untagged message, then whatever comes first. With no messages
 * at all, returns undefined.
 */
export function pickMessage(
  messages: ReadonlyArray<{ value: string; language?: string }>,
  languages: readonly string[] = [],
): string | undefined {
  if (messages.length === 0) return undefined;
  const primary = (tag: string) => tag.toLowerCase().split("-")[0];
  const lang = (m: { language?: string }) => (m.language ?? "").toLowerCase();
  for (const wanted of [...languages, "en"]) {
    const w = wanted.toLowerCase();
    const exact = messages.find((m) => lang(m) === w);
    if (exact) return exact.value;
    const loose = messages.find(
      (m) => lang(m) && primary(lang(m)) === primary(w),
    );
    if (loose) return loose.value;
  }
  return (messages.find((m) => !m.language) ?? messages[0]).value;
}
