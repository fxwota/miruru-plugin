import { flixCloudExtractor } from "./flixcloud";
import { krussdomiExtractor } from "./krussdomi";
import { megaPlayExtractor } from "./megaplay";
import { emptyExtractorOutput, type ExtractorInput, type ExtractorOutput, type VideoExtractor } from "./types";
import { vidCacheExtractor } from "./vidcache";

export { flixCloudExtractor, executeFlixCloudWasm } from "./flixcloud";
export { krussdomiExtractor, unwrapAstroValue } from "./krussdomi";
export { megaPlayExtractor } from "./megaplay";
export { vidCacheExtractor, parseVidCacheSources } from "./vidcache";
export type { ExtractorInput, ExtractorOutput, VideoExtractor } from "./types";

export const EXTRACTOR_REGISTRY: readonly VideoExtractor[] = [
  megaPlayExtractor,
  krussdomiExtractor,
  flixCloudExtractor,
  vidCacheExtractor,
];

export function findExtractor(embedUrl: string): VideoExtractor | null {
  for (const extractor of EXTRACTOR_REGISTRY) {
    if (extractor.canHandle(embedUrl)) return extractor;
  }
  return null;
}

export async function extractByUrl(input: ExtractorInput): Promise<ExtractorOutput> {
  const extractor = findExtractor(input.embedUrl);
  if (!extractor) {
    const out = emptyExtractorOutput();
    out.diagnostics.push({
      code: "EXTRACTOR_UNSUPPORTED",
      severity: "warn",
      stage: "extract",
      server: input.server,
      url: input.embedUrl,
      message: `No registered extractor supports embed host: ${input.embedUrl}`,
      retryable: false,
    });
    return out;
  }
  return extractor.extract(input);
}
