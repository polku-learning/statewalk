import type { Model } from './types.js';

const modelBrand = new WeakSet<object>();
export const markModel = (value: object): void => { modelBrand.add(value); };
export const isModel = (value: unknown): value is Model<unknown> => typeof value === 'object' && value !== null && modelBrand.has(value);
