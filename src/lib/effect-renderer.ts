/**
 * Per-frame Canvas2D effect rendering, shared by the live preview and the
 * export so both always draw the same thing. Order: crop/resize → color grade
 * → blur → vignette → glitch → filter preset → pixelate → chroma key → text.
 *
 * Speed and reverse are not handled here: they change which source frame is
 * shown when, not how a frame looks.
 */
import { getCropRect, type EffectInput, type EffectType, type Size } from '@/lib/effects';

type ColorOp =
  | { kind: 'brightness' | 'contrast' | 'saturate' | 'grayscale' | 'sepia' | 'invert'; amount: number }
  | { kind: 'hue-rotate'; amount: number };

const FILTER_PRESETS: Record<string, ColorOp[]> = {
  grayscale: [{ kind: 'grayscale', amount: 1 }],
  sepia: [{ kind: 'sepia', amount: 1 }],
  invert: [{ kind: 'invert', amount: 1 }],
  vintage: [
    { kind: 'sepia', amount: 0.5 },
    { kind: 'contrast', amount: 1.2 },
    { kind: 'saturate', amount: 0.6 },
  ],
  'night-vision': [
    { kind: 'brightness', amount: 1.3 },
    { kind: 'contrast', amount: 1.5 },
    { kind: 'saturate', amount: 4 },
    { kind: 'hue-rotate', amount: 60 },
  ],
};

export interface EffectFrameOptions {
  /** Source frame: the playing <video> (preview) or a decoded frame (export) */
  source: CanvasImageSource;
  sourceSize: Size;
  ctx: CanvasRenderingContext2D;
  /** Output size, from getOutputSize() */
  outputSize: Size;
  effects: EffectInput[];
  /** Position in the source video in seconds; drives time-varying effects */
  time: number;
}

/** Draws the source frame, then layers every effect on top. */
export function applyEffectsToFrame(opts: EffectFrameOptions): void {
  const { source, sourceSize, ctx, effects, time } = opts;
  const { width: w, height: h } = opts.outputSize;
  const each = (type: EffectType, apply: (params: Record<string, unknown>) => void) =>
    effects.filter((e) => e.type === type).forEach((e) => apply(e.params));

  const crop = getCropRect(effects, sourceSize);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(source, crop.x, crop.y, crop.width, crop.height, 0, 0, w, h);

  each('colorGrade', (p) => {
    const { brightness = 0, contrast = 1, saturation = 1, gamma = 1 } = p as Record<string, number>;
    const ops: ColorOp[] = [];
    if (brightness !== 0) ops.push({ kind: 'brightness', amount: 1 + brightness });
    if (contrast !== 1) ops.push({ kind: 'contrast', amount: contrast });
    if (saturation !== 1) ops.push({ kind: 'saturate', amount: saturation });
    applyColorOps(ctx, w, h, ops);
    if (gamma !== 1) applyGamma(ctx, w, h, gamma);
  });

  each('blur', (p) => applyBlur(ctx, w, h, (p.radius as number) ?? 5));

  each('vignette', (p) =>
    applyVignette(ctx, w, h, (p.radius as number) ?? 0.5, (p.softness as number) ?? 0.3)
  );

  each('glitch', (p) =>
    applyGlitch(ctx, w, h, {
      intensity: (p.intensity as number) ?? 5,
      chromatic: (p.chromatic as boolean) ?? true,
      scanlines: (p.scanlines as boolean) ?? true,
      seed: Math.floor(time * 15), // change the pattern 15 times a second
    })
  );

  each('filter', (p) => applyColorOps(ctx, w, h, FILTER_PRESETS[p.preset as string] ?? []));

  each('pixelate', (p) => applyPixelate(ctx, w, h, (p.blockSize as number) ?? 10));

  each('chromaKey', (p) =>
    applyChromaKey(
      ctx, w, h,
      (p.color as string) ?? '#00ff00',
      (p.similarity as number) ?? 0.4,
      (p.blend as number) ?? 0.1
    )
  );

  each('textOverlay', (p) => {
    if (!p.text) return;
    ctx.font = `${(p.fontSize as number) ?? 24}px sans-serif`;
    ctx.textBaseline = 'top';
    ctx.fillStyle = (p.color as string) ?? '#ffffff';
    ctx.fillText(p.text as string, (p.x as number) ?? 10, (p.y as number) ?? 10);
  });
}

// ── Color ──

// Safari has no ctx.filter, where setting it is silently ignored.
let filterSupport: boolean | undefined;
const supportsCanvasFilter = () =>
  (filterSupport ??= typeof CanvasRenderingContext2D !== 'undefined' && 'filter' in CanvasRenderingContext2D.prototype);

function drawFiltered(ctx: CanvasRenderingContext2D, filter: string) {
  ctx.filter = filter;
  ctx.drawImage(ctx.canvas, 0, 0);
  ctx.filter = 'none';
}

function applyColorOps(ctx: CanvasRenderingContext2D, w: number, h: number, ops: ColorOp[]) {
  if (ops.length === 0) return;
  if (supportsCanvasFilter()) {
    drawFiltered(ctx, ops.map((op) => `${op.kind}(${op.amount}${op.kind === 'hue-rotate' ? 'deg' : ''})`).join(' '));
    return;
  }
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data; // clamps to 0-255 between operations, like CSS filters do
  for (const [a, b, c, e, f, g, i, j, k, offset] of ops.map(colorMatrix)) {
    for (let p = 0; p < d.length; p += 4) {
      const r = d[p], gr = d[p + 1], bl = d[p + 2];
      d[p] = a * r + b * gr + c * bl + offset;
      d[p + 1] = e * r + f * gr + g * bl + offset;
      d[p + 2] = i * r + j * gr + k * bl + offset;
    }
  }
  ctx.putImageData(img, 0, 0);
}

/** 3x3 matrix (row by row) plus an offset, from the CSS Filter Effects spec. */
export function colorMatrix({ kind, amount: v }: ColorOp): number[] {
  switch (kind) {
    case 'brightness':
      return [v, 0, 0, 0, v, 0, 0, 0, v, 0];
    case 'contrast':
      return [v, 0, 0, 0, v, 0, 0, 0, v, 127.5 * (1 - v)];
    case 'invert':
      return [1 - 2 * v, 0, 0, 0, 1 - 2 * v, 0, 0, 0, 1 - 2 * v, 255 * v];
    case 'grayscale':
      return colorMatrix({ kind: 'saturate', amount: 1 - v });
    case 'saturate':
      return [
        0.213 + 0.787 * v, 0.715 - 0.715 * v, 0.072 - 0.072 * v,
        0.213 - 0.213 * v, 0.715 + 0.285 * v, 0.072 - 0.072 * v,
        0.213 - 0.213 * v, 0.715 - 0.715 * v, 0.072 + 0.928 * v,
        0,
      ];
    case 'sepia': {
      const s = 1 - v;
      return [
        0.393 + 0.607 * s, 0.769 - 0.769 * s, 0.189 - 0.189 * s,
        0.349 - 0.349 * s, 0.686 + 0.314 * s, 0.168 - 0.168 * s,
        0.272 - 0.272 * s, 0.534 - 0.534 * s, 0.131 + 0.869 * s,
        0,
      ];
    }
    case 'hue-rotate': {
      const cos = Math.cos((v * Math.PI) / 180);
      const sin = Math.sin((v * Math.PI) / 180);
      return [
        0.213 + 0.787 * cos - 0.213 * sin, 0.715 - 0.715 * cos - 0.715 * sin, 0.072 - 0.072 * cos + 0.928 * sin,
        0.213 - 0.213 * cos + 0.143 * sin, 0.715 + 0.285 * cos + 0.14 * sin, 0.072 - 0.072 * cos - 0.283 * sin,
        0.213 - 0.213 * cos - 0.787 * sin, 0.715 - 0.715 * cos + 0.715 * sin, 0.072 + 0.928 * cos + 0.072 * sin,
        0,
      ];
    }
  }
}

function applyGamma(ctx: CanvasRenderingContext2D, w: number, h: number, gamma: number) {
  const lut = Uint8ClampedArray.from({ length: 256 }, (_, i) => 255 * Math.pow(i / 255, 1 / gamma));
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    d[i] = lut[d[i]];
    d[i + 1] = lut[d[i + 1]];
    d[i + 2] = lut[d[i + 2]];
  }
  ctx.putImageData(img, 0, 0);
}

// ── Blur, pixelate, vignette ──

function scratchCanvas(w: number, h: number) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w));
  canvas.height = Math.max(1, Math.round(h));
  return canvas;
}

function applyBlur(ctx: CanvasRenderingContext2D, w: number, h: number, radius: number) {
  if (radius <= 0) return;
  if (supportsCanvasFilter()) {
    drawFiltered(ctx, `blur(${radius}px)`);
    return;
  }
  // Halve repeatedly, then scale back up through the same steps: each smooth
  // resample spreads pixels a little further, close to a Gaussian blur.
  const steps = Math.max(1, Math.round(Math.log2(radius * 1.5)));
  let current: HTMLCanvasElement = ctx.canvas;
  for (let i = 1; i <= steps; i++) {
    const next = scratchCanvas(w / 2 ** i, h / 2 ** i);
    next.getContext('2d')!.drawImage(current, 0, 0, next.width, next.height);
    current = next;
  }
  for (let i = steps - 1; i > 0; i--) {
    const next = scratchCanvas(w / 2 ** i, h / 2 ** i);
    next.getContext('2d')!.drawImage(current, 0, 0, next.width, next.height);
    current = next;
  }
  ctx.drawImage(current, 0, 0, w, h);
}

function applyPixelate(ctx: CanvasRenderingContext2D, w: number, h: number, blockSize: number) {
  if (blockSize <= 1) return;
  const small = scratchCanvas(w / blockSize, h / blockSize);
  const smallCtx = small.getContext('2d')!;
  smallCtx.imageSmoothingEnabled = false;
  smallCtx.drawImage(ctx.canvas, 0, 0, small.width, small.height);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(small, 0, 0, w, h);
  ctx.imageSmoothingEnabled = true;
}

function applyVignette(ctx: CanvasRenderingContext2D, w: number, h: number, radius: number, softness: number) {
  const cx = w / 2;
  const cy = h / 2;
  const maxR = Math.sqrt(cx * cx + cy * cy);
  const gradient = ctx.createRadialGradient(cx, cy, maxR * radius, cx, cy, maxR);
  gradient.addColorStop(0, 'rgba(0,0,0,0)');
  gradient.addColorStop(1 - softness, 'rgba(0,0,0,0)');
  gradient.addColorStop(1, 'rgba(0,0,0,0.85)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, w, h);
}

// ── Pixel-level effects ──

/** Fades pixels near the key color to black (MP4 video has no transparency). */
function applyChromaKey(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  hexColor: string,
  similarity: number,
  blend: number
) {
  const rgb = parseInt(hexColor.replace(/^(#|0x)/, ''), 16);
  if (Number.isNaN(rgb)) return; // half-typed color
  const r = (rgb >> 16) & 255, g = (rgb >> 8) & 255, b = rgb & 255;
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const dr = d[i] - r, dg = d[i + 1] - g, db = d[i + 2] - b;
    const dist = Math.sqrt(dr * dr + dg * dg + db * db) / 441; // 441 ≈ black-to-white distance
    if (dist < similarity) {
      const keep = blend > 0 ? Math.max(0, (dist - similarity + blend) / blend) : 0;
      d[i] *= keep;
      d[i + 1] *= keep;
      d[i + 2] *= keep;
    }
  }
  ctx.putImageData(img, 0, 0);
}

/** Bursts of shifted slices and color fringing, plus constant scanlines. */
function applyGlitch(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  opts: { intensity: number; chromatic: boolean; scanlines: boolean; seed: number }
) {
  const { intensity, chromatic, scanlines, seed } = opts;

  if (scanlines) {
    ctx.fillStyle = 'rgba(0,0,0,0.25)';
    for (let y = 0; y < height; y += 4) ctx.fillRect(0, y, width, 2);
  }

  // Only glitch some of the time, more often at higher intensity
  if ((seed * 137 + 42) % 256 > 50 + intensity * 3) return;

  const imageData = ctx.getImageData(0, 0, width, height);
  const src = imageData.data;
  const dst = new Uint8ClampedArray(src);

  const sliceHeight = Math.max(2, Math.round(height / (20 - intensity)));
  const numSlices = 3 + Math.floor(intensity / 2);

  for (let s = 0; s < numSlices; s++) {
    const yStart = (seed * 73 + s * 191) % height;
    const yEnd = Math.min(yStart + sliceHeight, height);
    const shift =
      ((seed * 31 + s * 97) % 2 === 0 ? 1 : -1) * Math.round(intensity * 3 * ((s + 1) / numSlices));
    if (Math.abs(shift) < 2) continue;

    for (let y = yStart; y < yEnd; y++) {
      const row = y * width * 4;
      for (let x = Math.max(0, -shift); x < Math.min(width, width - shift); x++) {
        const from = row + (x + shift) * 4;
        const to = row + x * 4;
        dst[to] = src[from];
        dst[to + 1] = src[from + 1];
        dst[to + 2] = src[from + 2];
      }
    }
  }

  if (chromatic) {
    const shift = Math.max(1, Math.round(intensity * 0.5));
    for (let y = 0; y < height; y++) {
      const row = y * width * 4;
      for (let x = shift; x < width; x++) dst[row + x * 4] = src[row + (x - shift) * 4];
    }
  }

  ctx.putImageData(new ImageData(dst, width, height), 0, 0);
}
