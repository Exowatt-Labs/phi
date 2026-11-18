import { EFFORT_LEVELS, type ExactAction } from "./core.ts";

/** Parse a closed JSON action without resolving aliases or checking live registry legality. */
export function parseExactAction(value: unknown): ExactAction | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  if (!Reflect.ownKeys(value).every((key) => {
    if (typeof key !== "string" || !["providerId", "modelId", "effort"].includes(key)) return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    return descriptor.enumerable && Object.hasOwn(descriptor, "value");
  })) return null;
  if (!("providerId" in value) || typeof value.providerId !== "string" || value.providerId.length > 512 || value.providerId.trim().length === 0
    || !("modelId" in value) || typeof value.modelId !== "string" || value.modelId.length > 512 || value.modelId.trim().length === 0
    || !("effort" in value)) return null;
  const effort = EFFORT_LEVELS.find((effort) => effort === value.effort);
  if (effort === undefined) return null;
  return Object.freeze({ providerId: value.providerId, modelId: value.modelId, effort });
}
