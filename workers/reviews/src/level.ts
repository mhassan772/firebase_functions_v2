/**
 * Listening minutes each level starts at.
 *
 * A copy of the app's `milestoneRequiredListenTimeInMinutes` (lib/.../milestone_thresholds.dart).
 * Change both together; test/level.test.ts pins these values.
 */
export const LEVEL_THRESHOLD_MINUTES: readonly number[] = [0, 480, 960, 2400, 6000, 18000, 42000, 90000];

/** The highest level whose threshold is at most [totalSeconds] in minutes. */
export function levelFor(totalSeconds: number): number {
  const minutes = Number.isFinite(totalSeconds) && totalSeconds > 0 ? totalSeconds / 60 : 0;
  let level = 0;
  for (let index = 0; index < LEVEL_THRESHOLD_MINUTES.length; index++) {
    if (LEVEL_THRESHOLD_MINUTES[index] <= minutes) level = index;
  }
  return level;
}
