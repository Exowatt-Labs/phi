/** JSON.parse silently erases duplicate properties. Responses and its scalar output must reject them. */
export function parseStrictJson(text: string): unknown {
  let at = 0;
  const skip = () => { while (at < text.length && /[ \t\r\n]/.test(text[at]!)) at++; };
  const string = (): string => {
    const start = at++;
    while (at < text.length) {
      const c = text[at++]!;
      if (c === "\\") at++;
      else if (c === '"') {
        const value: unknown = JSON.parse(text.slice(start, at));
        if (typeof value !== "string") throw new TypeError("JSON string required");
        return value;
      }
    }
    throw new TypeError("unterminated JSON string");
  };
  const value = (depth: number): unknown => {
    if (depth > 64) throw new TypeError("JSON nesting exceeds bound");
    skip();
    const c = text[at];
    if (c === '"') return string();
    if (c === "{") {
      at++; skip();
      const out: Record<string, unknown> = {};
      if (text[at] === "}") { at++; return out; }
      for (;;) {
        skip(); if (text[at] !== '"') throw new TypeError("JSON key required");
        const key = string();
        if (Object.hasOwn(out, key)) throw new TypeError("duplicate JSON property");
        skip(); if (text[at++] !== ":") throw new TypeError("JSON colon required");
        Object.defineProperty(out, key, { value: value(depth + 1), enumerable: true });
        skip(); const next = text[at++];
        if (next === "}") return out;
        if (next !== ",") throw new TypeError("JSON comma required");
      }
    }
    if (c === "[") {
      at++; skip(); const out: unknown[] = [];
      if (text[at] === "]") { at++; return out; }
      for (;;) {
        out.push(value(depth + 1)); skip(); const next = text[at++];
        if (next === "]") return out;
        if (next !== ",") throw new TypeError("JSON comma required");
      }
    }
    const token = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(at))?.[0];
    if (token === undefined) throw new TypeError("JSON value required");
    at += token.length;
    const parsed: unknown = JSON.parse(token);
    if (typeof parsed === "number" && !Number.isFinite(parsed)) throw new TypeError("non-finite JSON number");
    return parsed;
  };
  const result = value(0); skip();
  if (at !== text.length) throw new TypeError("JSON trailing input");
  return result;
}
