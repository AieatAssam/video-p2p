import { describe, it, expect } from 'vitest';
import {
  defaultEffectParams,
  getCropRect,
  getOutputSize,
  getSpeed,
  type EffectInput,
  type EffectType,
} from '../../src/lib/effects';
import { colorMatrix } from '../../src/lib/effect-renderer';
import { resample } from '../../src/lib/webcodecs-pipeline';

const HD = { width: 1920, height: 1080 };

describe('output size', () => {
  it('keeps the source size for untouched crop and resize effects', () => {
    const effects: EffectInput[] = [
      { type: 'crop', params: defaultEffectParams('crop', HD) },
      { type: 'resize', params: defaultEffectParams('resize', HD) },
    ];
    expect(getOutputSize(effects, HD)).toEqual(HD);
    expect(getOutputSize([], HD)).toEqual(HD);
  });

  it('follows the crop, and stays inside the frame', () => {
    const crop: EffectInput = { type: 'crop', params: { x: 1800, y: 0, width: 640, height: 480 } };
    expect(getCropRect([crop], HD)).toEqual({ x: 1800, y: 0, width: 120, height: 480 });
    expect(getOutputSize([crop], HD)).toEqual({ width: 120, height: 480 });
  });

  it('derives height from width when keeping the aspect ratio', () => {
    const params = { width: 640, height: 9999, keepAspect: true };
    expect(getOutputSize([{ type: 'resize', params }], HD)).toEqual({ width: 640, height: 360 });
    expect(getOutputSize([{ type: 'resize', params: { ...params, keepAspect: false } }], HD).height).toBe(10000);
  });

  it('is always even and never zero', () => {
    expect(getOutputSize([], { width: 641, height: 361 })).toEqual({ width: 642, height: 362 });
    const empty: EffectInput = { type: 'crop', params: { x: 0, y: 0, width: 0, height: 0 } };
    expect(getOutputSize([empty], HD)).toEqual(HD);
  });
});

describe('speed', () => {
  it('defaults to 1 and ignores nonsense', () => {
    expect(getSpeed([])).toBe(1);
    expect(getSpeed([{ type: 'speed', params: { factor: 2 } }])).toBe(2);
    expect(getSpeed([{ type: 'speed', params: { factor: 0 } }])).toBe(1);
  });
});

describe('colorMatrix (used where the browser has no canvas filter)', () => {
  it('is the identity at neutral values', () => {
    const neutral = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0];
    for (const op of [
      { kind: 'brightness', amount: 1 },
      { kind: 'contrast', amount: 1 },
      { kind: 'saturate', amount: 1 },
      { kind: 'sepia', amount: 0 },
      { kind: 'hue-rotate', amount: 0 },
    ] as const) {
      colorMatrix(op).forEach((v, i) => expect(v).toBeCloseTo(neutral[i]));
    }
  });
});

describe('resample', () => {
  const ramp = Float32Array.from({ length: 10 }, (_, i) => i);
  it('copies at step 1, interpolates below and averages above', () => {
    expect([...resample(ramp, 2, 1, 3)]).toEqual([2, 3, 4]);
    expect([...resample(ramp, 2, 0.5, 3)]).toEqual([2, 2.5, 3]);
    expect([...resample(ramp, 2, 2, 3)]).toEqual([2.5, 4.5, 6.5]);
  });
});

describe('Effects module', () => {
  describe('EffectType', () => {
    it('has the expected browser-native effect types', () => {
      const validTypes: EffectType[] = [
        'trim', 'crop', 'resize', 'speed', 'reverse',
        'colorGrade', 'filter', 'blur', 'pixelate',
        'textOverlay', 'chromaKey', 'vignette', 'glitch',
      ];
      // All should be valid EffectType values (type-check passes)
      expect(validTypes.length).toBe(13);
    });
  });

  describe('EffectInput', () => {
    it('creates valid effect inputs', () => {
      const effect: EffectInput = {
        type: 'blur',
        params: { radius: 5 },
      };
      expect(effect.type).toBe('blur');
      expect(effect.params.radius).toBe(5);
    });

    it('accepts crop effect params', () => {
      const effect: EffectInput = {
        type: 'crop',
        params: { x: 10, y: 20, width: 640, height: 480 },
      };
      expect(effect.type).toBe('crop');
    });

    it('accepts resize effect params', () => {
      const effect: EffectInput = {
        type: 'resize',
        params: { width: 320, height: 240, keepAspect: true },
      };
      expect(effect.type).toBe('resize');
    });

    it('accepts colorGrade effect params', () => {
      const effect: EffectInput = {
        type: 'colorGrade',
        params: { brightness: 0.1, contrast: 1.2, saturation: 0.8 },
      };
      expect(effect.type).toBe('colorGrade');
    });

    it('accepts filter effect params', () => {
      const effect: EffectInput = {
        type: 'filter',
        params: { preset: 'grayscale' },
      };
      expect(effect.type).toBe('filter');
    });

    it('accepts textOverlay effect params', () => {
      const effect: EffectInput = {
        type: 'textOverlay',
        params: { text: 'Hello', x: 10, y: 20, fontSize: 24, color: '#fff' },
      };
      expect(effect.type).toBe('textOverlay');
    });

    it('accepts chromaKey effect params', () => {
      const effect: EffectInput = {
        type: 'chromaKey',
        params: { color: '#00ff00', similarity: 0.1, blend: 0.1 },
      };
      expect(effect.type).toBe('chromaKey');
    });

    it('accepts pixelate effect params', () => {
      const effect: EffectInput = {
        type: 'pixelate',
        params: { blockSize: 10 },
      };
      expect(effect.type).toBe('pixelate');
    });

    it('accepts trim effect params', () => {
      const effect: EffectInput = {
        type: 'trim',
        params: { start: 10, end: 20 },
      };
      expect(effect.type).toBe('trim');
    });

    it('accepts speed effect params', () => {
      const effect: EffectInput = {
        type: 'speed',
        params: { factor: 2 },
      };
      expect(effect.type).toBe('speed');
    });

    it('accepts reverse effect params', () => {
      const effect: EffectInput = {
        type: 'reverse',
        params: {},
      };
      expect(effect.type).toBe('reverse');
    });

    it('accepts vignette effect params', () => {
      const effect: EffectInput = {
        type: 'vignette',
        params: { radius: 0.5, softness: 0.3 },
      };
      expect(effect.type).toBe('vignette');
    });

    it('accepts glitch effect params', () => {
      const effect: EffectInput = {
        type: 'glitch',
        params: { intensity: 5 },
      };
      expect(effect.type).toBe('glitch');
    });
  });
});
