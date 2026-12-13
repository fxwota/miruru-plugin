import type { AudioCategory, DiagnosticEvent, SkipMarker, StreamSource, SubtitleTrack, SubtitleType } from "../../sdk/v2";

export interface ExtractorInput {
  embedUrl: string;
  referer: string;
  provider: string;
  providerAlias?: string;
  server: string;
  category: AudioCategory;
  subType?: SubtitleType;
  serverRankBias?: number;
  timeoutMs?: number;
  cancelToken?: string;
}

export interface ExtractorOutput {
  sources: StreamSource[];
  subtitles: SubtitleTrack[];
  skipMarkers: SkipMarker[];
  diagnostics: DiagnosticEvent[];
}

export interface VideoExtractor {
  readonly id: string;
  readonly name: string;
  canHandle(embedUrl: string): boolean;
  extract(input: ExtractorInput): Promise<ExtractorOutput>;
}

export function emptyExtractorOutput(): ExtractorOutput {
  return {
    sources: [],
    subtitles: [],
    skipMarkers: [],
    diagnostics: [],
  };
}
