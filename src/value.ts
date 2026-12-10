export type PathSegment = string | number;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function freezeJson<T>(value: T, path: string, seen = new Set<object>()): T {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Non-finite number at ${path}: ${String(value)}`);
    return value;
  }
  const isArr = Array.isArray(value);
  if (!isArr && !isPlainObject(value)) throw new Error(`Non-JSON value at ${path}: ${Object.prototype.toString.call(value)}`);
  if (seen.has(value as object)) throw new Error(`Circular reference at ${path}`);
  if (!isArr && Object.getOwnPropertySymbols(value).length > 0) throw new Error(`Symbol property not allowed at ${path}`);
  seen.add(value as object);
  let frozen: unknown;
  if (isArr) {
    const out: unknown[] = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      if (!(i in value)) throw new Error(`Sparse array hole at ${path}[${i}]`);
      out[i] = freezeJson(value[i], `${path}[${i}]`, seen);
    }
    frozen = Object.freeze(out);
  } else {
    const src = value as Record<string, unknown>;
    const dst: Record<string, unknown> = {};
    for (const key of Object.keys(src)) {
      Object.defineProperty(dst, key, { value: freezeJson(src[key], `${path}.${key}`, seen), enumerable: true, writable: false, configurable: false });
    }
    frozen = Object.freeze(dst);
  }
  seen.delete(value as object);
  return frozen as T;
}

export function canonicalKey(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Object.is(value, -0) ? '0' : JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalKey).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonicalKey(obj[k])}`).join(',')}}`;
}

export function collectLeafPaths(value: unknown, segments: readonly PathSegment[], out: Map<string, readonly PathSegment[]>): void {
  if (isPlainObject(value) && Object.keys(value).length > 0) {
    for (const key of Object.keys(value)) collectLeafPaths(value[key], [...segments, key], out);
    return;
  }
  if (Array.isArray(value) && value.some((item) => isPlainObject(item) || Array.isArray(item))) {
    for (let i = 0; i < value.length; i += 1) collectLeafPaths(value[i], [...segments, i], out);
    return;
  }
  if (segments.length > 0) out.set(JSON.stringify(segments), out.get(JSON.stringify(segments)) ?? segments);
}

export const formatPath = (segments: readonly PathSegment[]): string =>
  segments.map((seg, i) => (typeof seg === 'number' ? `[${seg}]` : i === 0 ? seg : `.${seg}`)).join('');

export function readPathKey(state: unknown, segments: readonly PathSegment[]): string {
  let cursor: unknown = state;
  for (const seg of segments) {
    if (typeof seg === 'number') {
      if (!Array.isArray(cursor) || seg < 0 || seg >= cursor.length) return '<absent>';
      cursor = cursor[seg];
    } else if (!isPlainObject(cursor) || !Object.prototype.hasOwnProperty.call(cursor, seg)) return '<absent>';
    else cursor = cursor[seg];
  }
  return canonicalKey(cursor);
}

export function deduplicateParams(params: readonly unknown[]): readonly unknown[] {
  const seen = new Set<string>();
  return params.filter((item) => {
    const key = canonicalKey(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
