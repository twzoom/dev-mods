import type { LimitHold, StartLimits, ToolLimits } from './types.ts';

/** Only the two known settings go to the page. */
export function startLimits(settings?: Partial<StartLimits>): StartLimits {
  return { fiveHourStartBelow: settings?.fiveHourStartBelow ?? 80, weeklyStartBelow: settings?.weeklyStartBelow ?? 90 };
}

/** The same reading advises a manual start and holds a batch. All high windows must clear. */
export function usageForStart(tool: ToolLimits | undefined, limits: StartLimits, now: number, pending = false) {
  let hold: LimitHold | undefined;
  const windows = (tool?.windows ?? []).map(({ label, minutes, remaining, resetsAt, resetSinceReading, readAt }) => {
    const reset = resetSinceReading || (resetsAt !== undefined && resetsAt <= now);
    const used = reset ? 0 : Math.round((100 - remaining) * 10) / 10;
    const threshold = minutes === 300 ? limits.fiveHourStartBelow : minutes === 10080 ? limits.weeklyStartBelow : 100;
    if (used > threshold && (!hold || (resetsAt ?? Infinity) > (hold.resetsAt ?? Infinity))) {
      hold = { label, used, threshold, resetsAt, readAt };
    }
    return { label, used, threshold };
  });
  const reading = pending && (limits.fiveHourStartBelow < 100 || limits.weeklyStartBelow < 100);
  return { windows, hold, reading };
}

export function limitWait({ resetsAt }: LimitHold) {
  if (resetsAt === undefined) return 'Waiting for limit reset (time unknown)';
  const time = new Date(resetsAt).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  return `Waiting for limit reset at ${time}`;
}

export const limitDetail = ({ label, used, threshold }: LimitHold) => `${label} ${used}% used, above ${threshold}%`;
