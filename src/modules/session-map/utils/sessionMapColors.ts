import type { SessionMapStatus } from '@/shared/types';

const DAY_MS = 86_400_000;

/** Used by the map graph and its toolbar, so that the legend shows exactly what a bubble carries. */
export const STATUS_MARKS: Record<SessionMapStatus, string> = { waiting: '!', unseen: '✓', running: '▶', idle: '' };

/**
 * Used by the map graph for its fading and the legend that explains it: how
 * much of a bubble's colour is lost by age. Few and clear steps, because small
 * differences in shade cannot be told apart.
 */
export const AGE_STEPS = [
  { key: 'day', maxAgeMs: DAY_MS, fade: 0 },
  { key: 'week', maxAgeMs: 7 * DAY_MS, fade: 0.4 },
  { key: 'month', maxAgeMs: 30 * DAY_MS, fade: 0.68 },
  { key: 'older', maxAgeMs: Infinity, fade: 0.88 },
] as const;

/** Used by the map graph; a session without a known time counts as old. */
export function getAgeFade(lastActivity: string | null, now: number): number {
  const age = lastActivity ? now - Date.parse(lastActivity) : Infinity;
  return (AGE_STEPS.find(({ maxAgeMs }) => age <= maxAgeMs) ?? AGE_STEPS[AGE_STEPS.length - 1]).fade;
}

const readChannels = (color: string): number[] => [1, 3, 5].map((start) => Number.parseInt(color.slice(start, start + 2), 16));

/** Used by the map graph for faded bubbles and tinted regions; `amount` 0 is all `base`. Colours are `#rrggbb`. */
export function mixColors(base: string, tint: string, amount: number): string {
  const tintChannels = readChannels(tint);
  return `#${readChannels(base)
    .map((channel, index) => Math.round(channel + (tintChannels[index] - channel) * amount).toString(16).padStart(2, '0'))
    .join('')}`;
}

/** Used by the map graph to choose readable text; the WCAG contrast ratio, 1 to 21. */
export function getContrast(first: string, second: string): number {
  const [light, dark] = [first, second].map((color) => {
    const [red, green, blue] = readChannels(color).map((channel) => {
      const value = channel / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  }).sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}
