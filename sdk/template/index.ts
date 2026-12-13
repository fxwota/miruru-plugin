import type {
  AnimeSummary,
  EpisodeItem,
  PlayCategory,
  PluginApiV1,
  PluginSettingField,
  SearchContext,
  StreamResult,
} from "../plugin-api";
import { getHost, readSettings } from "../../src/shared/host";

const DEFAULT_SETTINGS = {
  baseUrl: "https://example.invalid",
  preferHighQuality: true,
};

export const id = "template";
export const version = "1.0.0";

export async function search(ctx: SearchContext): Promise<AnimeSummary[]> {
  const host = getHost();
  const settings = readSettings(DEFAULT_SETTINGS, ctx.settings);
  const query = String(ctx.query || "").trim();
  if (!query) return [];

  host.log("debug", `[${id}] search`, { query, baseUrl: settings.baseUrl });
  // Replace with host.fetchText / host.fetchBytesBase64 + HTML or JSON parsing:
  return [];
}

export async function getEpisodes(
  animeId: string,
  rawSettings?: Record<string, unknown>
): Promise<EpisodeItem[]> {
  const host = getHost();
  const settings = readSettings(DEFAULT_SETTINGS, rawSettings);
  if (!animeId) return [];

  host.log("debug", `[${id}] getEpisodes`, { animeId, baseUrl: settings.baseUrl });
  return [];
}

export async function getStreams(
  episodeId: string,
  category: PlayCategory = "sub",
  rawSettings?: Record<string, unknown>
): Promise<StreamResult> {
  const host = getHost();
  const settings = readSettings(DEFAULT_SETTINGS, rawSettings);
  if (!episodeId) {
    return { sources: [], subtitles: [], skipTimes: [] };
  }

  host.log("debug", `[${id}] getStreams`, { episodeId, category, settings });
  return {
    sources: [],
    subtitles: [],
    skipTimes: [],
  };
}

export function onSettings(): PluginSettingField[] {
  return [
    {
      key: "baseUrl",
      label: "Base Origin URL",
      type: "text",
      default: DEFAULT_SETTINGS.baseUrl,
    },
    {
      key: "preferHighQuality",
      label: "Prefer Highest Quality",
      type: "toggle",
      default: DEFAULT_SETTINGS.preferHighQuality,
    },
  ];
}

const plugin: PluginApiV1 = {
  id,
  version,
  search,
  getEpisodes,
  getStreams,
  onSettings,
};

export default plugin;
