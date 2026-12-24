/**
 * Export pipeline: decode with WebCodecs, draw effects on a canvas, encode to
 * an MP4 file. Mediabunny handles the container formats and codec plumbing.
 *
 * Every output frame gets an explicit timestamp, so the result has the right
 * length and frame rate however fast or slow the machine renders it.
 */
import {
  ALL_FORMATS,
  AudioBufferSink,
  AudioBufferSource,
  BlobSource,
  BufferTarget,
  CanvasSource,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
  VideoSampleSink,
  canEncodeAudio,
  getFirstEncodableAudioCodec,
  getFirstEncodableVideoCodec,
  type InputAudioTrack,
  type InputVideoTrack,
} from 'mediabunny';
import { getOutputSize, getSpeed, type EffectInput } from '@/lib/effects';
import { applyEffectsToFrame } from '@/lib/effect-renderer';
import type { LogEntry } from '@/types';

type AddLog = (level: LogEntry['level'], message: string) => void;

const MAX_FPS = 60;
/** Decode this much extra around the audio, so codecs warm up unheard. */
const AUDIO_PREROLL = 0.1;
const AUDIO_CHUNK_SECONDS = 1;
/** Upper bound on decoded frames held in memory while reversing. */
const REVERSE_BUFFER_BYTES = 200_000_000;

export interface ExportOptions {
  file: Blob;
  effects: EffectInput[];
  trimStart: number;
  trimEnd: number;
  addLog: AddLog;
  onProgress?: (percent: number) => void;
  signal?: AbortSignal;
}

/** Reads what the <video> element cannot tell us about a file. */
export async function probeFile(file: Blob): Promise<{ hasAudio: boolean; fps: number; codec: string; duration: number }> {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const video = await input.getPrimaryVideoTrack();
    const audio = await input.getPrimaryAudioTrack();
    return {
      hasAudio: audio !== null,
      fps: video ? await getFrameRate(video) : 0,
      codec: (await video?.getCodec()) ?? 'unknown',
      duration: await input.computeDuration(),
    };
  } finally {
    input.dispose();
  }
}

async function getFrameRate(track: InputVideoTrack): Promise<number> {
  const { averagePacketRate } = await track.computePacketStats(120);
  if (!Number.isFinite(averagePacketRate) || averagePacketRate <= 0) return 30;
  return Math.min(MAX_FPS, Math.max(1, averagePacketRate));
}

/** Renders the trimmed, edited clip to an MP4 blob. */
export async function exportVideo(options: ExportOptions): Promise<Blob> {
  const { file, effects, trimStart, trimEnd, addLog, onProgress, signal } = options;
  if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined') {
    throw new Error('This browser cannot export video. Try a current version of Chrome, Edge, Safari or Firefox.');
  }

  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  let output: Output<Mp4OutputFormat, BufferTarget> | null = null;
  try {
    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) throw new Error('No video track found in this file.');
    if (!(await videoTrack.canDecode())) {
      throw new Error(`This browser cannot decode ${(await videoTrack.getCodec()) ?? 'this'} video for export.`);
    }

    const sourceSize = {
      width: await videoTrack.getDisplayWidth(),
      height: await videoTrack.getDisplayHeight(),
    };
    const outputSize = getOutputSize(effects, sourceSize);
    const fps = await getFrameRate(videoTrack);
    const speed = getSpeed(effects);
    const reversed = effects.some((e) => e.type === 'reverse');
    const duration = (trimEnd - trimStart) / speed;
    const totalFrames = Math.max(1, Math.round(duration * fps));

    const codec = await getFirstEncodableVideoCodec(['avc', 'hevc', 'vp9', 'av1'], outputSize);
    if (!codec) {
      throw new Error(`This browser cannot encode video at ${outputSize.width}x${outputSize.height}. Try a smaller size.`);
    }
    addLog(
      'info',
      `  ${sourceSize.width}x${sourceSize.height} → ${outputSize.width}x${outputSize.height} ${codec}, ` +
        `${totalFrames} frames at ${fps.toFixed(2)} fps${speed !== 1 ? `, ${speed}x speed` : ''}${reversed ? ', reversed' : ''}`
    );

    const canvas = document.createElement('canvas');
    canvas.width = outputSize.width;
    canvas.height = outputSize.height;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Could not create a canvas for rendering.');

    output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
    const videoSource = new CanvasSource(canvas, {
      codec,
      quality: new Quality('high'),
      onEncodedPacket: (_packet, meta) => fixSafariColorRange(meta),
    });
    output.addVideoTrack(videoSource, { frameRate: fps });

    const audioTrack = await input.getPrimaryAudioTrack();
    const audio = audioTrack ? await prepareAudio(audioTrack, addLog) : null;
    if (audio) output.addAudioTrack(audio.source);

    await output.start();

    const renderVideo = async () => {
      // Aim for the middle of each frame, so rounding never lands on a neighbor
      const sourceTimes = Array.from({ length: totalFrames }, (_, i) => {
        const offset = Math.min(((i + 0.5) * speed) / fps, trimEnd - trimStart);
        return reversed ? trimEnd - offset : trimStart + offset;
      });
      let i = 0;
      for await (const frame of readFrames(videoTrack, sourceTimes, reversed, sourceSize)) {
        signal?.throwIfAborted();
        applyEffectsToFrame({ source: frame, sourceSize, ctx, outputSize, effects, time: sourceTimes[i] });
        await videoSource.add(i / fps, 1 / fps);
        i++;
        onProgress?.((i / totalFrames) * 100);
      }
      videoSource.close();
    };

    const renderAudio = async () => {
      if (!audio) return;
      const { sink, source, inputRate, outputRate, channels } = audio;
      const step = (inputRate / outputRate) * speed;
      const reader = new AudioReader(sink, trimStart, trimEnd, inputRate, channels, reversed);
      const totalSamples = Math.round(duration * outputRate);
      const chunkSize = outputRate * AUDIO_CHUNK_SECONDS;
      for (let start = 0; start < totalSamples; start += chunkSize) {
        signal?.throwIfAborted();
        const length = Math.min(chunkSize, totalSamples - start);
        // Input positions this chunk covers, counted in input samples
        const from = reversed ? trimEnd * inputRate - (start + length) * step : trimStart * inputRate + start * step;
        const first = Math.floor(from) - 1;
        const pcm = await reader.read(first, Math.ceil(length * step) + 4);
        const buffer = new AudioBuffer({ length, numberOfChannels: channels, sampleRate: outputRate });
        pcm.forEach((data, c) => {
          const out = resample(data, from - first, step, length);
          if (reversed) out.reverse();
          buffer.copyToChannel(out, c);
        });
        await source.add(buffer);
      }
      await reader.close();
      source.close();
    };

    await Promise.all([renderVideo(), renderAudio()]);
    await output.finalize();

    const blob = new Blob([output.target.buffer!], { type: 'video/mp4' });
    addLog('info', `  Export complete: ${(blob.size / 1024 / 1024).toFixed(1)} MB`);
    return blob;
  } catch (err) {
    await output?.cancel().catch(() => {});
    throw err;
  } finally {
    input.dispose();
  }
}

/**
 * Safari encodes standard limited-range video but describes it as full-range,
 * which makes players show it washed out. Correct the label before it is saved.
 */
function fixSafariColorRange(meta: EncodedVideoChunkMetadata | undefined) {
  const colorSpace = meta?.decoderConfig?.colorSpace;
  if (colorSpace?.fullRange && navigator.vendor.startsWith('Apple')) colorSpace.fullRange = false;
}

/** Yields one drawable source frame per requested time. Times are monotonic. */
async function* readFrames(
  track: InputVideoTrack,
  times: number[],
  reversed: boolean,
  size: { width: number; height: number }
): AsyncGenerator<HTMLCanvasElement> {
  const sink = new VideoSampleSink(track);
  const newCanvas = () => {
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    return canvas;
  };

  if (!reversed) {
    const canvas = newCanvas();
    const ctx = canvas.getContext('2d', { alpha: false })!;
    for await (const sample of sink.samplesAtTimestamps(times)) {
      // No sample means a gap in the source: keep showing the previous frame
      if (sample) {
        sample.draw(ctx, 0, 0, size.width, size.height);
        sample.close();
      }
      yield canvas;
    }
    return;
  }

  // Video only decodes forwards, so decode short runs and play each backwards
  const runLength = Math.min(60, Math.max(4, Math.floor(REVERSE_BUFFER_BYTES / (size.width * size.height * 4))));
  const run = Array.from({ length: Math.min(runLength, times.length) }, newCanvas);
  for (let start = 0; start < times.length; start += runLength) {
    const forward = times.slice(start, start + runLength).reverse();
    let i = 0;
    for await (const sample of sink.samplesAtTimestamps(forward)) {
      const ctx = run[i].getContext('2d', { alpha: false })!;
      if (sample) {
        sample.draw(ctx, 0, 0, size.width, size.height);
        sample.close();
      } else if (i > 0) {
        ctx.drawImage(run[i - 1], 0, 0);
      } else {
        ctx.clearRect(0, 0, size.width, size.height);
      }
      i++;
    }
    for (i = forward.length - 1; i >= 0; i--) yield run[i];
  }
}

async function prepareAudio(track: InputAudioTrack, addLog: AddLog) {
  if (!(await track.canDecode())) {
    addLog('warn', `🔇 This browser cannot decode ${(await track.getCodec()) ?? 'this'} audio — exporting without sound`);
    return null;
  }
  const inputRate = await track.getSampleRate();
  const channels = Math.min(2, await track.getNumberOfChannels());
  // Firefox and some Linux builds have no AAC encoder; Opus also works in MP4
  const codec = await getFirstEncodableAudioCodec(['aac', 'opus'], { numberOfChannels: channels, sampleRate: 48000 });
  if (!codec) {
    addLog('warn', '🔇 This browser cannot encode audio — exporting without sound');
    return null;
  }
  const keepRate = await canEncodeAudio(codec, { numberOfChannels: channels, sampleRate: inputRate });
  return {
    sink: new AudioBufferSink(track),
    source: new AudioBufferSource({ codec, quality: new Quality('high') }),
    inputRate,
    outputRate: keepRate ? inputRate : 48000,
    channels,
  };
}

/**
 * Random access to decoded audio, by sample index in the source; gaps read as
 * silence. The track is decoded in a single pass, because restarting a decoder
 * partway through leaves an audible click.
 *
 * Forward reads drop audio once it is used. Backward reads keep all of it.
 */
class AudioReader {
  private decoded: { at: number; length: number; channels: Float32Array[] }[] = [];
  private buffers: AsyncGenerator<{ buffer: AudioBuffer; timestamp: number }, void, unknown>;
  private done = false;

  constructor(
    sink: AudioBufferSink,
    start: number,
    end: number,
    private rate: number,
    private channels: number,
    private backward: boolean
  ) {
    this.buffers = sink.buffers(start - AUDIO_PREROLL, end + AUDIO_PREROLL);
  }

  async read(first: number, length: number): Promise<Float32Array[]> {
    const end = first + length;
    while (!this.done && (this.decoded.length === 0 || this.decodedEnd() < end)) {
      const next = await this.buffers.next();
      if (next.done) {
        this.done = true;
        break;
      }
      const { buffer, timestamp } = next.value;
      this.decoded.push({
        at: Math.round(timestamp * this.rate),
        length: buffer.length,
        channels: mixDown(buffer, this.channels),
      });
    }
    if (!this.backward) this.decoded = this.decoded.filter((b) => b.at + b.length > first);

    const pcm = Array.from({ length: this.channels }, () => new Float32Array(length));
    for (const block of this.decoded) {
      const from = Math.max(first, block.at);
      const to = Math.min(end, block.at + block.length);
      if (from >= to) continue;
      block.channels.forEach((data, c) => pcm[c].set(data.subarray(from - block.at, to - block.at), from - first));
    }
    return pcm;
  }

  private decodedEnd() {
    const last = this.decoded[this.decoded.length - 1];
    return last.at + last.length;
  }

  async close() {
    await this.buffers.return();
  }
}

/** Folds 5.1/7.1 into stereo, so dialogue in the center channel is kept. */
function mixDown(buffer: AudioBuffer, channels: number): Float32Array[] {
  const ch = (i: number) => buffer.getChannelData(i);
  if (channels < 2 || buffer.numberOfChannels < 6) return Array.from({ length: channels }, (_, i) => ch(i));
  const center = ch(2);
  return [0, 1].map((side) => {
    const front = ch(side);
    const rear = ch(4 + side);
    return front.map((v, i) => (v + 0.707 * center[i] + 0.707 * rear[i]) / 2.414);
  });
}

/**
 * Reads `length` values from `data`, starting at `offset` and advancing `step`
 * per value: averages when skipping ahead, interpolates otherwise.
 */
export function resample(data: Float32Array, offset: number, step: number, length: number): Float32Array<ArrayBuffer> {
  const out = new Float32Array(length);
  const width = Math.max(1, Math.floor(step));
  for (let i = 0; i < length; i++) {
    const pos = offset + i * step;
    const base = Math.floor(pos);
    const frac = pos - base;
    let sum = 0;
    for (let k = 0; k < width; k++) {
      const a = data[base + k] ?? 0;
      sum += a + ((data[base + k + 1] ?? 0) - a) * frac;
    }
    out[i] = sum / width;
  }
  return out;
}
