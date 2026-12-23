export interface AlertSchedule {
  quietHours?: { start: string; end: string; timeZone: string } | null;
  snoozes?: { machineId: string; paneId: string; until: number }[];
}

const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function localClock(timeZone: string) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
}

export function parseSchedule(raw: unknown, now = Date.now()): AlertSchedule {
  const result: AlertSchedule = {};
  if (!raw || typeof raw !== 'object') return result;
  const { quietHours, snoozes } = raw as AlertSchedule;
  if (quietHours === null) result.quietHours = null;
  if (quietHours && typeof quietHours.start === 'string' && typeof quietHours.end === 'string'
    && clock.test(quietHours.start) && clock.test(quietHours.end) && quietHours.start !== quietHours.end
    && typeof quietHours.timeZone === 'string' && quietHours.timeZone.length <= 100) {
    try {
      const { start, end, timeZone } = quietHours;
      localClock(timeZone);
      result.quietHours = { start, end, timeZone };
    } catch {
      // Ignore an unsupported time zone without overwriting a valid schedule.
    }
  }
  if (Array.isArray(snoozes)) {
    result.snoozes = snoozes.filter((item) =>
      item && typeof item.machineId === 'string' && item.machineId.length > 0 && item.machineId.length <= 256
      && typeof item.paneId === 'string' && item.paneId.length > 0 && item.paneId.length <= 256
      && Number.isSafeInteger(item.until) && item.until > now && item.until <= now + 48 * 3600_000,
    ).slice(0, 100).map(({ machineId, paneId, until }) => ({ machineId, paneId, until }));
  }
  return result;
}

export function snoozedUntil(schedule: AlertSchedule, machineId: string, paneId: string) {
  return schedule.snoozes?.find((s) => s.machineId === machineId && s.paneId === paneId)?.until ?? 0;
}

export function alertsPaused(schedule: AlertSchedule, machineId: string, paneId: string, now = Date.now()) {
  if (snoozedUntil(schedule, machineId, paneId) > now) return true;
  if (!schedule.quietHours) return false;
  const { start, end, timeZone } = schedule.quietHours;
  const time = localClock(timeZone).format(now);
  return start < end ? time >= start && time < end : time >= start || time < end;
}
