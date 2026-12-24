import type { EffectType as UiEffectType } from '@/types';

/** Effect types for the pipeline — browser-native (Canvas2D / WebCodecs) only. */
export type EffectType =
  | 'trim'
  | 'crop'
  | 'resize'
  | 'speed'
  | 'reverse'
  | 'colorGrade'
  | 'filter'
  | 'blur'
  | 'pixelate'
  | 'textOverlay'
  | 'chromaKey'
  | 'vignette'
  | 'glitch';

/** An effect as consumed by the pipeline — type and parameters. */
export interface EffectInput {
  type: EffectType;
  params: Record<string, unknown>;
}

export interface Size {
  width: number;
  height: number;
}

/** Effects that describe the whole clip, so a second one would be meaningless. */
export const SINGLE_INSTANCE_EFFECTS: readonly UiEffectType[] = ['crop', 'resize', 'speed', 'reverse'];

/**
 * Starting parameters for a newly added effect. The controls and the renderer
 * both read these, so what the panel shows is always what gets drawn.
 */
export function defaultEffectParams(type: UiEffectType, source: Size): Record<string, unknown> {
  switch (type) {
    case 'crop':
      return { x: 0, y: 0, width: source.width, height: source.height };
    case 'resize':
      return { width: source.width, height: source.height, keepAspect: true };
    case 'speed':
      return { factor: 1 };
    case 'color-grade':
      return { brightness: 0, contrast: 1, saturation: 1, gamma: 1 };
    case 'filter':
      return { preset: 'grayscale' };
    case 'blur':
      return { radius: 5 };
    case 'pixelate':
      return { blockSize: 10 };
    case 'text-overlay':
      return { text: '', x: 10, y: 10, fontSize: 24, color: '#ffffff' };
    case 'chroma-key':
      return { color: '#00ff00', similarity: 0.4, blend: 0.1 };
    case 'glitch':
      return { intensity: 5, chromatic: true, scanlines: true };
    case 'vignette':
      return { radius: 0.5, softness: 0.3 };
    default:
      return {};
  }
}

const num = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

/** The crop rectangle in source pixels, kept inside the source frame. */
export function getCropRect(effects: EffectInput[], source: Size) {
  const p = effects.find((e) => e.type === 'crop')?.params ?? {};
  const x = Math.min(Math.max(0, num(p.x, 0)), source.width - 1);
  const y = Math.min(Math.max(0, num(p.y, 0)), source.height - 1);
  const wanted = { width: num(p.width, 0), height: num(p.height, 0) };
  return {
    x,
    y,
    width: Math.min(wanted.width > 0 ? wanted.width : source.width, source.width - x),
    height: Math.min(wanted.height > 0 ? wanted.height : source.height, source.height - y),
  };
}

/** Output frame size after crop and resize. Always even, as H.264 requires. */
export function getOutputSize(effects: EffectInput[], source: Size): Size {
  const crop = getCropRect(effects, source);
  let { width, height } = crop;

  const resize = effects.find((e) => e.type === 'resize')?.params;
  if (resize) {
    width = num(resize.width, 0) > 0 ? num(resize.width, 0) : crop.width;
    if (resize.keepAspect ?? true) {
      height = (width * crop.height) / crop.width;
    } else {
      height = num(resize.height, 0) > 0 ? num(resize.height, 0) : crop.height;
    }
  }

  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
  return { width: even(width), height: even(height) };
}

/** Playback speed factor (1 = unchanged). */
export function getSpeed(effects: EffectInput[]): number {
  const factor = num(effects.find((e) => e.type === 'speed')?.params.factor, 1);
  return factor > 0 ? factor : 1;
}
