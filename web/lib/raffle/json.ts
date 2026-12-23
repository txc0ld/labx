/** JSON for the site's own API: big numbers travel as {"$n": "123"}, so types survive the trip without a schema per route. */
export function stringify(value: unknown): string {
  return JSON.stringify(value, (_, item) => (typeof item === "bigint" ? { $n: item.toString() } : item));
}

export function parse<T>(text: string): T {
  return JSON.parse(text, (_, item) => {
    if (item && typeof item === "object" && Object.keys(item).length === 1 && typeof item.$n === "string" && /^-?\d+$/.test(item.$n))
      return BigInt(item.$n);
    return item;
  }) as T;
}
