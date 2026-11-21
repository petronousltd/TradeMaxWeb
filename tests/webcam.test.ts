import { describe, expect, it } from 'vitest';
import { chromaKey, pickRecMime, recordBitrate, RES_CHOICES } from '../src/ui/webcamMount';

describe('recording quality', () => {
  it('bitrate scales with pixels × frame rate within 4–120 Mbps', () => {
    expect(recordBitrate(1920, 1080, 30)).toBe(6_220_800);
    expect(recordBitrate(3840, 2160, 30)).toBe(24_883_200);
    expect(recordBitrate(3840, 2160, 60)).toBe(49_766_400);
    expect(recordBitrate(7680, 4320, 30)).toBe(99_532_800);
    expect(recordBitrate(7680, 4320, 60)).toBe(120_000_000);
    expect(recordBitrate(640, 360, 15)).toBe(4_000_000);
    expect(recordBitrate(NaN, 1080, 30)).toBe(4_000_000);
  });

  it('prefers H.264 MP4, falls back to WebM, empty when nothing fits', () => {
    expect(pickRecMime(() => true)).toMatch(/^video\/mp4;codecs=avc1/);
    expect(pickRecMime((m) => m.startsWith('video/webm'))).toBe('video/webm;codecs=h264,opus');
    expect(pickRecMime((m) => m.includes('vp8'))).toBe('video/webm;codecs=vp8,opus');
    expect(pickRecMime(() => false)).toBe('');
  });

  it('offers up to 8K plus the camera’s best', () => {
    expect(RES_CHOICES.map(([r]) => r)).toEqual([480, 720, 1080, 1440, 2160, 4320, 0]);
  });
});

const px = (...rgb: number[][]) => new Uint8ClampedArray(rgb.flatMap(([r, g, b]) => [r, g, b, 255]));

describe('chromaKey (green screen)', () => {
  it('makes the key colour transparent and keeps other colours', () => {
    const d = px([0, 177, 64], [10, 170, 70], [200, 150, 120], [30, 30, 30]);
    chromaKey(d, [0, 177, 64], 40);
    expect(d[3]).toBe(0); // exact key
    expect(d[7]).toBe(0); // close to the key
    expect(d[11]).toBe(255); // skin tone stays
    expect(d[15]).toBe(255); // dark shirt stays
  });

  it('softens the edge band and pulls green spill down', () => {
    // Distance ≈ 50 from the key: inside the soft band (40 … 60).
    const d = px([30, 177, 104]);
    chromaKey(d, [0, 177, 64], 40);
    expect(d[3]).toBeGreaterThan(0);
    expect(d[3]).toBeLessThan(255);
    expect(d[1]).toBeLessThanOrEqual(Math.max(d[0], d[2]));
  });

  it('blue screen keys on blue', () => {
    const d = px([0, 71, 187], [240, 240, 240]);
    chromaKey(d, [0, 71, 187], 40);
    expect(d[3]).toBe(0);
    expect(d[7]).toBe(255);
  });
});
