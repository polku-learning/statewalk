import type { JsonValue, Model, ModelSpec } from './index.js';

const modelBrand = new WeakSet<object>();

export function brandModel<W>(value: { readonly spec: ModelSpec<W> }): Model<W> {
  modelBrand.add(value);
  return value as Model<W>;
}

export function isModel(value: unknown): value is Model<JsonValue> {
  return typeof value === 'object' && value !== null && modelBrand.has(value);
}
