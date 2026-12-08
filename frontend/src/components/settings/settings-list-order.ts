const byName = new Intl.Collator("zh-CN-u-co-pinyin", { numeric: true, sensitivity: "base" });

function nameCategory(name: string): number {
  if (/^\p{Nd}/u.test(name)) return 0;
  if (/^(?=\p{Script=Latin})\p{Letter}/u.test(name)) return 1;
  if (/^(?=\p{Script=Han})\p{Letter}/u.test(name)) return 2;
  return 3;
}

export function orderSettingsItems<T>(
  items: readonly T[],
  key: (item: T) => { name: string; id: string; enabled: boolean },
): T[] {
  return items.map((item) => {
    const { name, id, enabled } = key(item);
    const trimmed = name.trim();
    return { item, id, enabled, name: trimmed, category: nameCategory(trimmed) };
  }).sort((a, b) =>
    Number(b.enabled) - Number(a.enabled)
    || a.category - b.category
    || byName.compare(a.name, b.name)
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  ).map(({ item }) => item);
}
