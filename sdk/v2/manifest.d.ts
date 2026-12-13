import type { AudioCategory, PluginCapabilitiesV2 } from "./plugin-api";

export type HealthTier = "verified" | "degraded" | "residential_only";

export interface PluginMetaV2 {
  id: string;
  name: string;
  description: string;
  version: string;
  author: string;
  homepage?: string;
  transport: "http2" | "https";
  priority: number;
  enabled: boolean;
  hasSettings: boolean;
  /** Honest operational status in cloud/headless CI vs residential devices. */
  healthTier: HealthTier;
  supportedCategories: AudioCategory[];
  contentLanguage: string[];
  extractors: string[];
  capabilities: PluginCapabilitiesV2;
}

export interface ManifestPluginEntryV2 extends PluginMetaV2 {
  apiVersion: 2;
  sha256: string;
  sizeBytes: number;
  bundlePath: string;
  url: string;
  mirrors: string[];
  changelogUrl: string;
}

export interface RootManifestV2 {
  schemaVersion: 2;
  minHostApi: 2;
  generatedBy: string;
  repository: {
    slug: string;
    branch: string;
  };
  metadataConfig: {
    primaryMetadataSource: "anilist";
    anilistGraphqlUrl: string;
    anizipBaseUrl: string;
    aniskipBaseUrl: string;
  };
  plugins: ManifestPluginEntryV2[];
}
