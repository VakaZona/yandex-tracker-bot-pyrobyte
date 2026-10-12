import { BadGatewayException, HttpException, HttpStatus, Injectable } from '@nestjs/common';

export class TrackerRateLimitException extends HttpException {
  constructor() {
    super('Tracker временно ограничил частоту запросов. Попробуйте получить отчёт позже.', HttpStatus.TOO_MANY_REQUESTS);
  }
}

type TrackerWorklog = { id: string | number; start: string; duration: string; issue: { key: string; display: string } };
type Item = { id: string; issueKey: string; issueName: string; minutes: number };
type Day = { date: string; totalMinutes: number; items: Item[] };
export type ReportPeriod = 'today' | 'week' | 'month';
export type Report = {
  title: string;
  from: string;
  to: string;
  totalMinutes: number;
  targetMinutes: number;
  days: Day[];
};

const MINUTES_PER_DAY = 8 * 60;

function isoDurationToMinutes(value: string): number {
  const match = value.match(/^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!match) return 0;
  const [, weeks = '0', days = '0', hours = '0', minutes = '0', seconds = '0'] = match;
  return Number(weeks) * 5 * MINUTES_PER_DAY + Number(days) * MINUTES_PER_DAY + Number(hours) * 60 + Number(minutes) + Math.round(Number(seconds) / 60);
}

function dateInZone(iso: string, zone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(iso));
  const value = Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
  return `${value.year}-${value.month}-${value.day}`;
}

function addCalendarDays(date: string, amount: number): string {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + amount);
  return value.toISOString().slice(0, 10);
}

function monday(date: string): string {
  const value = new Date(`${date}T12:00:00Z`);
  const day = value.getUTCDay() || 7;
  return addCalendarDays(date, -day + 1);
}

@Injectable()
export class TrackerService {
  private requestQueue: Promise<void> = Promise.resolve();
  private nextRequestAt = 0;
  private readonly zone = process.env.TIMEZONE || 'Asia/Barnaul';
  private readonly target = Number(process.env.DAILY_TARGET_MINUTES || MINUTES_PER_DAY);
  private readonly nonWorkingDates = new Set((process.env.NON_WORKING_DATES || '').split(',').map(value => value.trim()).filter(Boolean));

  async report(period: ReportPeriod): Promise<Report> {
    const today = dateInZone(new Date().toISOString(), this.zone);
    const [year, month] = today.split('-').map(Number);
    const periods: Record<ReportPeriod, { title: string; from: string }> = {
      today: { title: 'Отчёт за сегодня', from: today },
      week: { title: 'Отчёт за текущую неделю', from: monday(today) },
      month: { title: 'Отчёт за текущий месяц', from: `${year}-${String(month).padStart(2, '0')}-01` }
    };
    const selected = periods[period];
    const records = await this.getWorklogs(
      new Date(`${selected.from}T00:00:00`),
      new Date(`${today}T23:59:59.999`),
    );
    const days = this.group(records.filter(record => {
      const date = dateInZone(record.start, this.zone);
      return date >= selected.from && date <= today;
    })).sort((a, b) => a.date.localeCompare(b.date));
    const totalMinutes = days.reduce((sum, day) => sum + day.totalMinutes, 0);
    return {
      title: selected.title,
      from: selected.from,
      to: today,
      totalMinutes,
      targetMinutes: this.workingDays(selected.from, today) * this.target,
      days,
    };
  }

  private isWorkingDay(date: string): boolean {
    const day = new Date(`${date}T12:00:00`).getDay();
    return day !== 0 && day !== 6 && !this.nonWorkingDates.has(date);
  }

  private workingDays(start: string, end: string): number {
    let count = 0;
    for (let date = start; date <= end; date = addCalendarDays(date, 1)) {
      if (this.isWorkingDay(date)) count += 1;
    }
    return count;
  }

  private group(records: TrackerWorklog[]): Day[] {
    const byDate = new Map<string, Day>();
    for (const record of records) {
      const date = dateInZone(record.start, this.zone);
      const day = byDate.get(date) ?? { date, totalMinutes: 0, items: [] };
      const minutes = isoDurationToMinutes(record.duration);
      day.totalMinutes += minutes;
      day.items.push({ id: String(record.id), issueKey: record.issue.key, issueName: record.issue.display, minutes });
      byDate.set(date, day);
    }
    return [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date)).map(day => ({ ...day, items: day.items.sort((a, b) => a.issueKey.localeCompare(b.issueKey)) }));
  }

  private async getWorklogs(from: Date, to: Date, selectedUser?: string): Promise<TrackerWorklog[]> {
    if (!process.env.TRACKER_TOKEN || !process.env.TRACKER_ORG_ID) return this.demo();
    const headers = this.headers();
    const user = selectedUser || process.env.TRACKER_USER || await this.currentUser(headers);
    const params = new URLSearchParams({ createdBy: user });
    params.append('createdAt', `from:${from.toISOString()}`);
    params.append('createdAt', `to:${to.toISOString()}`);
    const response = await this.request(`https://api.tracker.yandex.net/v3/worklog?${params}`, headers);
    return await response.json() as TrackerWorklog[];
  }

  private request(url: string, headers: Record<string, string>): Promise<Response> {
    // Share pacing and cooldown across reports, including concurrent button presses.
    const pending = this.requestQueue.then(async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const delay = Math.max(0, this.nextRequestAt - Date.now());
        // A long server cooldown should not keep a Telegram handler waiting.
        if (delay > 30_000) throw new TrackerRateLimitException();
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        this.nextRequestAt = Date.now() + 150;
        const response = await fetch(url, { headers });
        if (response.ok) return response;
        await response.body?.cancel();
        if (response.status === 429) {
          const retryAfter = response.headers.get('Retry-After');
          const seconds = retryAfter?.trim() ? Number(retryAfter) : NaN;
          const retryAt = Number.isFinite(seconds)
            ? Date.now() + Math.max(0, seconds) * 1_000
            : Date.parse(retryAfter || '');
          this.nextRequestAt = Math.max(this.nextRequestAt, retryAt || 0, Date.now() + 1_000 * 2 ** attempt);
          if (attempt === 2) throw new TrackerRateLimitException();
          continue;
        }
        const hint = response.status === 401 || response.status === 403
          ? ' Проверьте токен, организацию и права пользователя.'
          : '';
        throw new BadGatewayException(`Tracker API вернул ${response.status}.${hint}`);
      }
      throw new TrackerRateLimitException();
    });
    this.requestQueue = pending.then(() => undefined, () => undefined);
    return pending;
  }

  private headers(): Record<string, string> {
    const orgHeader = process.env.TRACKER_ORG_HEADER === 'cloud' ? 'X-Cloud-Org-ID' : 'X-Org-ID';
    return { Authorization: `OAuth ${process.env.TRACKER_TOKEN}`, [orgHeader]: process.env.TRACKER_ORG_ID! };
  }

  private async currentUser(headers: Record<string, string>): Promise<string> {
    const response = await this.request('https://api.tracker.yandex.net/v3/myself', headers);
    const user = await response.json() as { id?: string; login?: string };
    if (!user.id && !user.login) throw new BadGatewayException('Tracker не вернул идентификатор текущего пользователя.');
    return user.id || user.login!;
  }

  private demo(): TrackerWorklog[] {
    const today = new Date();
    const iso = (offset: number) => { const d = new Date(today); d.setDate(today.getDate() - offset); d.setHours(10, 0, 0, 0); return d.toISOString(); };
    return [
      { id: 1, start: iso(0), duration: 'PT2H30M', issue: { key: 'PROF-123', display: 'Авторизация' } },
      { id: 2, start: iso(0), duration: 'PT4H', issue: { key: 'PROF-156', display: 'Исправить каталог' } },
      { id: 3, start: iso(0), duration: 'PT1H', issue: { key: 'PROF-170', display: 'Code review' } },
      { id: 4, start: iso(1), duration: 'PT5H', issue: { key: 'PROF-123', display: 'Авторизация' } },
      { id: 5, start: iso(1), duration: 'PT3H', issue: { key: 'PROF-140', display: 'Redis' } }
    ];
  }

}
