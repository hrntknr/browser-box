import { createInlineStore } from "./inline.mjs";
import { createSsmStore } from "./ssm.mjs";

const factories = {
  inline: createInlineStore,
  ssm: createSsmStore,
};

export function createStore(descriptor) {
  if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor))
    throw new Error("store descriptor required");
  const factory = factories[descriptor.type];
  if (!factory) throw new Error(`unknown store type: ${descriptor.type}`);
  return factory(descriptor);
}
