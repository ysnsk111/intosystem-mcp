import { describe, expect, it } from 'vitest';
import { normalizedCoordinatesToPoint } from '../src/tools/desktop.js';

describe('normalized screenshot coordinates', () => {
  it('maps the center of a split window using the window origin, not monitor origin', () => {
    expect(normalizedCoordinatesToPoint({ x: 960, y: 45, width: 960, height: 1035 }, 5000, 5000))
      .toEqual({ x: 1440, y: 562 });
  });

  it('maps corners to the inclusive bounds of the screenshot', () => {
    const bounds = { x: 120, y: 80, width: 800, height: 600 };
    expect(normalizedCoordinatesToPoint(bounds, 0, 0)).toEqual({ x: 120, y: 80 });
    expect(normalizedCoordinatesToPoint(bounds, 10000, 10000)).toEqual({ x: 919, y: 679 });
  });

  it('handles a one-pixel region without producing out-of-bounds coordinates', () => {
    expect(normalizedCoordinatesToPoint({ x: 17, y: 29, width: 1, height: 1 }, 10000, 10000))
      .toEqual({ x: 17, y: 29 });
  });
});
