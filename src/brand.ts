import type { JsonValue, Model } from './index.js';

const modelBrand = new WeakSet<object>();

export function brandModel(value: object): void {
  modelBrand.add(value);
}

export function isModel(value: unknown): value is Model<JsonValue> {
  return typeof value === 'object' && value !== null && modelBrand.has(value);
}
