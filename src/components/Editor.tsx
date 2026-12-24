import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { downloadBlob, formatBytes } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Toolbar } from '@/components/Toolbar';
import { Timeline } from '@/components/Timeline';
import { Preview } from '@/components/Preview';
import { EffectsPanel } from '@/components/EffectsPanel';
import { ShareDialog, type ShareSource } from '@/components/ShareDialog';
import { defaultEffectParams, type EffectInput } from '@/lib/effects';
import { Loader2, AlertCircle } from 'lucide-react';
import { LogViewer } from '@/components/LogViewer';
import type { VideoInfo, Effect, EffectType, LogEntry } from '@/types';
import { runAccelerationProbe } from '@/lib/pipeline';

let effectIdCounter = 0;
function genEffectId(): string {
  return `effect-${Date.now()}-${++effectIdCounter}`;
}

const EFFECT_TYPE_MAP: Record<string, string> = {
  'color-grade': 'colorGrade',
  'text-overlay': 'textOverlay',
  'chroma-key': 'chromaKey',
};

function toPipelineType(uiType: EffectType): string {
  return EFFECT_TYPE_MAP[uiType] ?? uiType;
}

export function Editor({ initialFile }: { initialFile: File | null }) {
  const [file, setFile] = useState<File | null>(null);
  const [videoInfo, setVideoInfo] = useState<VideoInfo | null>(null);
  const [effects, setEffects] = useState<Effect[]>([]);
  const [previewUrl, setPreviewUrl] = useState<string>('');
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [thumbnails, setThumbnails] = useState<string[]>([]);
  const [isProcessing, setIsProcessing] = useState(false);
  const [processingStatus, setProcessingStatus] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [shareDialogOpen, setShareDialogOpen] = useState(false);
  const [trimStart, setTrimStart] = useState(0);
  const [trimEnd, setTrimEnd] = useState(0);
  const [processingProgress, setProcessingProgress] = useState(0);
  const [logs, setLogs] = useState<LogEntry[]>([]);

  const addLog = useCallback((level: LogEntry['level'], message: string) => {
    setLogs((prev) => [...prev, { timestamp: Date.now(), level, message }]);
  }, []);

  const clearLogs = useCallback(() => setLogs([]), []);

  const exportAbortRef = useRef<AbortController | null>(null);
  const lastRenderRef = useRef<{ key: string; file: File } | null>(null);
  const probeStartedRef = useRef(false);
  const thumbnailsGeneratedRef = useRef(false);

  // Track thumbnails in a ref so the unmount cleanup always has the latest URLs,
  // without re-running the cleanup every time the thumbnails array changes.
  const thumbnailsRef = useRef<string[]>([]);
  useEffect(() => {
    thumbnailsRef.current = thumbnails;
  }, [thumbnails]);

  useEffect(() => () => thumbnailsRef.current.forEach((t) => URL.revokeObjectURL(t)), []);

  useEffect(() => {
    if (previewUrl) return () => URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  /** Log what this machine supports, for the debug panel. */
  useEffect(() => {
    if (!probeStartedRef.current) {
      probeStartedRef.current = true;

      const cores = navigator.hardwareConcurrency ?? 'unknown';
      addLog('debug', `🔧 System: ${cores} logical cores`);
      runAccelerationProbe(addLog).catch(() => {});
    }
  }, [addLog]);

  // Generate thumbnails when the Preview's video element is ready.
  // Uses the SAME video element (no separate blob URL) so Chrome's
  // FFmpegDemuxer isn't disrupted by a second data pipe.
  // Triggered from onVideoRef — refs don't fire React effects,
  // so we kick off thumbnails immediately when the element is handed to us.
  const kickOffThumbnails = useCallback(
    (video: HTMLVideoElement) => {
      if (thumbnailsGeneratedRef.current) return;
      if (video.videoWidth === 0 || !isFinite(video.duration) || video.duration <= 0) return;

      thumbnailsGeneratedRef.current = true;
      generateThumbnailsFromVideo(video, video.duration)
        .then((urls) => {
          setThumbnails(urls);
          addLog('debug', `🖼️ Generated ${urls.length} thumbnails`);
        })
        .catch((err) => {
          // Reset on failure so retry is possible on next src change
          thumbnailsGeneratedRef.current = false;
          addLog('warn', `🖼️ Thumbnail generation failed: ${err instanceof Error ? err.message : err}`);
        });
    },
    [addLog]
  );

  // Process file from the landing page automatically on mount
  useEffect(() => {
    if (initialFile && !file) {
      handleFileSelected(initialFile);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialFile]);

  // Handle file selection
  const handleFileSelected = useCallback(async (selectedFile: File) => {
    addLog('info', `📁 File picked: ${selectedFile.name} (${(selectedFile.size / 1024 / 1024).toFixed(1)} MB)`);

    setFile(selectedFile);
    setLoadError(null);
    thumbnailsGeneratedRef.current = false;
    setThumbnails([]);

    try {
      setIsProcessing(true);
      setProcessingStatus('Analyzing video...');

      const url = URL.createObjectURL(selectedFile);
      setPreviewUrl(url);

      const tempVideo = document.createElement('video');
      tempVideo.muted = true;
      tempVideo.playsInline = true;
      tempVideo.preload = 'auto';

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Video metadata load timed out')), 30000);
        tempVideo.onloadedmetadata = () => {
          clearTimeout(timeout);
          resolve();
        };
        tempVideo.onerror = () => {
          clearTimeout(timeout);
          const err = tempVideo.error;
          reject(new Error(`Video decode error: ${err?.message ?? 'unsupported format'}`));
        };
        tempVideo.src = url;
      });

      const probe = await import('@/lib/webcodecs-pipeline')
        .then(({ probeFile }) => probeFile(selectedFile))
        .catch((err) => {
          addLog('warn', `Could not read track details: ${err instanceof Error ? err.message : err}`);
          return { hasAudio: false, fps: 30, codec: 'unknown' };
        });

      const info: VideoInfo = {
        width: tempVideo.videoWidth,
        height: tempVideo.videoHeight,
        duration: tempVideo.duration,
        fps: probe.fps,
        fileSize: selectedFile.size,
        hasAudio: probe.hasAudio,
        codec: probe.codec,
        name: selectedFile.name,
      };

      setVideoInfo(info);
      setDuration(info.duration);
      setTrimEnd(info.duration);

      addLog('info', `  Resolution: ${info.width}x${info.height}, ${info.duration.toFixed(1)}s, ${info.codec}, ${info.fps.toFixed(2)} fps, ${info.hasAudio ? 'with' : 'no'} sound`);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      addLog('error', `Failed to load video: ${message}`);
      setLoadError(message);
    } finally {
      setIsProcessing(false);
      setProcessingStatus('');
    }
  }, [addLog]);

  const handleAddEffect = useCallback((type: EffectType) => {
    if (!videoInfo) return;
    const id = genEffectId();
    setEffects((prev) => [...prev, { id, type, params: defaultEffectParams(type, videoInfo), enabled: true }]);
    addLog('info', `✨ Added effect: ${type}`);
  }, [addLog, videoInfo]);

  const handleRemoveEffect = useCallback((id: string) => {
    setEffects((prev) => prev.filter((e) => e.id !== id));
  }, []);

  const handleUpdateEffect = useCallback(
    (id: string, params: Record<string, unknown>) => {
      setEffects((prev) =>
        prev.map((e) => (e.id === id ? { ...e, params: { ...e.params, ...params } } : e))
      );
    },
    []
  );

  const handleToggleEffect = useCallback((id: string) => {
    setEffects((prev) =>
      prev.map((e) => (e.id === id ? { ...e, enabled: !e.enabled } : e))
    );
  }, []);

  const clip = videoInfo ? { width: videoInfo.width, height: videoInfo.height } : null;

  const effectInputs = useMemo<EffectInput[]>(
    () =>
      effects
        .filter((e) => e.enabled)
        .map((e) => ({ type: toPipelineType(e.type) as EffectInput['type'], params: e.params })),
    [effects]
  );
  const hasEdits = effectInputs.length > 0 || trimStart > 0 || trimEnd < duration;

  /** Renders the current edits, reusing the last render when nothing changed. */
  const renderEdit = useCallback(
    async (onProgress: (percent: number) => void, signal: AbortSignal): Promise<File> => {
      if (!file) throw new Error('No video loaded.');
      const key = JSON.stringify([effectInputs, trimStart, trimEnd]);
      if (lastRenderRef.current?.key === key) return lastRenderRef.current.file;

      addLog('info', '🚀 Rendering edited video...');
      let shown = -1;
      const { exportVideo } = await import('@/lib/webcodecs-pipeline');
      const blob = await exportVideo({
        file,
        effects: effectInputs,
        trimStart,
        trimEnd,
        addLog,
        signal,
        onProgress: (percent) => {
          if (Math.floor(percent) === shown) return; // one update per percent is plenty
          shown = Math.floor(percent);
          onProgress(shown);
        },
      });
      const name = `${file.name.replace(/\.[^.]+$/, '')}-edited.mp4`;
      const rendered = new File([blob], name, { type: 'video/mp4' });
      lastRenderRef.current = { key, file: rendered };
      return rendered;
    },
    [file, effectInputs, trimStart, trimEnd, addLog]
  );

  const handleExport = useCallback(async () => {
    const controller = new AbortController();
    exportAbortRef.current = controller;
    setLoadError(null);
    setIsProcessing(true);
    setProcessingProgress(0);
    setProcessingStatus('Exporting as MP4...');
    try {
      const rendered = await renderEdit(setProcessingProgress, controller.signal);
      controller.signal.throwIfAborted();
      downloadBlob(rendered, rendered.name);
      addLog('info', `✅ Exported ${rendered.name}`);
    } catch (err) {
      if (controller.signal.aborted) {
        addLog('info', 'Export cancelled');
      } else {
        const message = err instanceof Error ? err.message : 'Export failed';
        addLog('error', `Export failed: ${message}`);
        setLoadError(message);
      }
    } finally {
      setIsProcessing(false);
      setProcessingStatus('');
    }
  }, [renderEdit, addLog]);

  // Leaving the editor stops a running export
  useEffect(() => () => exportAbortRef.current?.abort(), []);

  const shareSource = useMemo<ShareSource | null>(() => {
    if (!file || !videoInfo) return null;
    return hasEdits
      ? { label: `${file.name}, with your edits`, prepare: renderEdit }
      : { label: `${file.name} (${formatBytes(file.size)})`, prepare: async () => file };
  }, [file, videoInfo, hasEdits, renderEdit]);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
      {loadError && (
        <div role="alert" className="flex items-center gap-2 border-b px-4 py-2 text-sm text-destructive">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{loadError}</span>
        </div>
      )}

      {/* Toolbar */}
      <Toolbar
        videoInfo={videoInfo}
        onExport={handleExport}
        onShareClick={() => setShareDialogOpen(true)}
        isProcessing={isProcessing}
        className="mx-4 mt-2"
      />

      {/* Main content */}
      <div className="flex flex-1 flex-col md:flex-row gap-4 overflow-hidden p-4 min-h-0">
        {/* Left panel: Preview + Timeline */}
        <div className="flex flex-1 flex-col gap-4 overflow-hidden min-h-0 min-w-0">
          <Preview
            src={previewUrl}
            currentTime={currentTime}
            onTimeUpdate={setCurrentTime}
            onDurationChange={setDuration}
            onLog={addLog}
            recoveryFile={file ?? undefined}
            onVideoRef={kickOffThumbnails}
            liveEffects={effectInputs}
            hasAudio={videoInfo?.hasAudio}
            className="flex-1 min-h-[200px]"
          />

          {file && (
            <Timeline
              duration={duration}
              currentTime={currentTime}
              onSeek={setCurrentTime}
              onLog={addLog}
              trimStart={trimStart}
              trimEnd={trimEnd}
              onTrimChange={(start, end) => {
                setTrimStart(start);
                setTrimEnd(end);
              }}
              thumbnails={thumbnails}
            />
          )}
        </div>

        {/* Right panel */}
        <div className="w-full md:w-80 shrink-0 overflow-y-auto max-h-[50vh] md:max-h-none">
          {clip ? (
            <EffectsPanel
              effects={effects}
              clip={clip}
              onAddEffect={handleAddEffect}
              onRemoveEffect={handleRemoveEffect}
              onUpdateEffect={handleUpdateEffect}
              onToggleEffect={handleToggleEffect}
            />
          ) : (
            !loadError && (
              <div className="flex h-full items-center justify-center p-8">
                <div className="flex flex-col items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="h-6 w-6 animate-spin" />
                  <span>Preparing editor...</span>
                </div>
              </div>
            )
          )}
        </div>
      </div>

      {/* Processing status bar */}
      {isProcessing && processingStatus && (
        <div className="flex-shrink-0 border-t border-border bg-card/80 px-4 py-2 backdrop-blur-sm">
          <div className="flex items-center gap-3">
            <Loader2 className="h-4 w-4 animate-spin text-primary shrink-0" />
            <span className="text-xs font-medium text-foreground/80">{processingStatus}</span>
            {exportAbortRef.current && (
              <>
                <span className="text-xs tabular-nums text-muted-foreground shrink-0">{processingProgress}%</span>
                <div className="h-1.5 flex-1 min-w-[60px] max-w-[200px] rounded-full bg-muted overflow-hidden">
                  <div
                    className="h-full rounded-full bg-primary transition-all duration-300"
                    style={{ width: `${Math.max(3, processingProgress)}%` }}
                  />
                </div>
                <Button size="sm" variant="outline" onClick={() => exportAbortRef.current?.abort()}>
                  Cancel
                </Button>
              </>
            )}
          </div>
        </div>
      )}

      {/* Share dialog */}
      <ShareDialog open={shareDialogOpen} onOpenChange={setShareDialogOpen} source={shareSource} />

      {/* Debug log panel */}
      <LogViewer logs={logs} onClear={clearLogs} />
    </div>
  );
}

export default Editor;

/**
 * Generate thumbnail strip by seeking the Preview's own video element.
 * Uses the SAME element (no separate blob URL) — avoids Chrome's
 * FFmpegDemuxer conflict. Restores original position after.
 */
async function generateThumbnailsFromVideo(
  video: HTMLVideoElement,
  duration: number
): Promise<string[]> {
  const THUMB_COUNT = 10;
  const urls: string[] = [];

  if (duration <= 0 || video.videoWidth === 0) return urls;

  const originalTime = video.currentTime;
  const wasPlaying = !video.paused;
  if (wasPlaying) video.pause();

  const canvas = document.createElement('canvas');
  const thumbWidth = 160;
  const thumbHeight = Math.round((thumbWidth / video.videoWidth) * video.videoHeight);
  canvas.width = thumbWidth;
  canvas.height = thumbHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return urls;

  for (let i = 0; i < THUMB_COUNT; i++) {
    const seekTime = (i / (THUMB_COUNT - 1)) * (duration - 0.1);

    try {
      if (i === 0) {
        // Frame 0: video is already at position 0, just wait for a decoded frame
        await new Promise<void>((resolve) => {
          const check = () => {
            if (video.readyState >= 2) requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
            else requestAnimationFrame(check);
          };
          check();
        });
      } else {
        // Seek and wait for seeked event — NEVER short-circuit on Math.abs(),
        // that skips frame decoding and leaves readyState at 1.
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('seek timeout')), 5000);
          const onSeeked = () => {
            clearTimeout(timeout);
            video.removeEventListener('seeked', onSeeked);
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          };
          video.addEventListener('seeked', onSeeked, { once: true });
          video.currentTime = seekTime;
        });
      }
    } catch {
      continue;
    }

    if (video.readyState < 2) continue;

    ctx.drawImage(video, 0, 0, thumbWidth, thumbHeight);
    const jpegBlob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', 0.7)
    );
    if (jpegBlob) {
      urls.push(URL.createObjectURL(jpegBlob));
    }
  }

  // Restore original position and play state
  if (wasPlaying) {
    video.currentTime = originalTime;
    video.play().catch(() => {});
  } else {
    video.currentTime = originalTime;
  }

  return urls;
}
