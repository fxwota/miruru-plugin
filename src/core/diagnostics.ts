import type {
  DiagnosticCode,
  DiagnosticEvent,
  DiagnosticSeverity,
  SkipMarker,
  StreamResolutionResult,
  StreamSink,
  StreamSource,
  SubtitleTrack,
} from "../../sdk/v2";
import { dedupeAndRankStreams, dedupeSkipMarkers } from "./streams";
import { dedupeAndSortSubtitles } from "./subtitles";

export interface StreamCollector {
  emitSource(source: StreamSource): void;
  emitSubtitle(subtitle: SubtitleTrack): void;
  emitSkip(marker: SkipMarker): void;
  emitDiagnostic(event: DiagnosticEvent): void;
  diag(
    code: DiagnosticCode,
    stage: DiagnosticEvent["stage"],
    message: string,
    extra?: Partial<Omit<DiagnosticEvent, "code" | "stage" | "message">>
  ): void;
  sourceCount(): number;
  finalize(): StreamResolutionResult;
}

export function createStreamCollector(sink?: StreamSink): StreamCollector {
  const startedAt = Date.now();
  const sources: StreamSource[] = [];
  const subtitles: SubtitleTrack[] = [];
  const skipMarkers: SkipMarker[] = [];
  const diagnostics: DiagnosticEvent[] = [];
  const emittedSourceUrls = new Set<string>();
  const emittedSubUrls = new Set<string>();
  const emittedSkips = new Set<string>();

  const safeEmit = (fn: () => void): void => {
    if (!sink) return;
    try {
      fn();
    } catch {
      // Never allow a faulty host sink listener to crash stream resolution.
    }
  };

  return {
    emitSource(source: StreamSource): void {
      if (!source.url) return;
      const key = `${source.url}|${source.category}|${source.quality}`;
      sources.push(source);
      if (!emittedSourceUrls.has(key)) {
        emittedSourceUrls.add(key);
        safeEmit(() => sink?.emit({ type: "source", source }));
      }
    },

    emitSubtitle(subtitle: SubtitleTrack): void {
      if (!subtitle.url) return;
      subtitles.push(subtitle);
      if (!emittedSubUrls.has(subtitle.url)) {
        emittedSubUrls.add(subtitle.url);
        safeEmit(() => sink?.emit({ type: "subtitle", subtitle }));
      }
    },

    emitSkip(marker: SkipMarker): void {
      const key = `${marker.kind}:${Math.round(marker.startSeconds)}:${Math.round(marker.endSeconds)}`;
      skipMarkers.push(marker);
      if (!emittedSkips.has(key)) {
        emittedSkips.add(key);
        safeEmit(() => sink?.emit({ type: "skip", marker }));
      }
    },

    emitDiagnostic(event: DiagnosticEvent): void {
      diagnostics.push(event);
      safeEmit(() => sink?.emit({ type: "diagnostic", diagnostic: event }));
    },

    diag(code, stage, message, extra = {}): void {
      const severity: DiagnosticSeverity =
        extra.severity ?? (code === "OK" ? "info" : code === "NO_SERVERS" ? "warn" : "error");
      const event: DiagnosticEvent = {
        code,
        severity,
        stage,
        message,
        retryable: extra.retryable ?? false,
        server: extra.server,
        extractor: extra.extractor,
        url: extra.url,
        httpStatus: extra.httpStatus,
        elapsedMs: extra.elapsedMs,
        hint: extra.hint,
      };
      this.emitDiagnostic(event);
    },

    sourceCount(): number {
      return sources.length;
    },

    finalize(): StreamResolutionResult {
      const rankedSources = dedupeAndRankStreams(sources);
      const cleanSubs = dedupeAndSortSubtitles(subtitles);
      const cleanSkips = dedupeSkipMarkers(skipMarkers);
      const hasErrors = diagnostics.some((d) => d.severity === "error");
      return {
        sources: rankedSources,
        subtitles: cleanSubs,
        skipMarkers: cleanSkips,
        diagnostics,
        partial: rankedSources.length > 0 && hasErrors,
        elapsedMs: Math.max(0, Date.now() - startedAt),
      };
    },
  };
}
