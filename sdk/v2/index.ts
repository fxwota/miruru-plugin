export type * from "./host-bridge";
export type * from "./plugin-api";
export type * from "./manifest";

import type { PluginV2 } from "./plugin-api";

/**
 * Type-safe ergonomic helper for declaring a Miruru PluginV2 implementation.
 */
export function definePlugin(plugin: Omit<PluginV2, "apiVersion"> & { apiVersion?: 2 }): PluginV2 {
  return {
    ...plugin,
    apiVersion: 2,
  };
}
