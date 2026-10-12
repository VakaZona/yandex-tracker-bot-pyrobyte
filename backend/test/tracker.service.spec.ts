import { TrackerRateLimitException, TrackerService } from '../src/tracker.service';

describe('Tracker API rate limits', () => {
  const originalEnv = { ...process.env };
  let fetchMock: jest.SpiedFunction<typeof fetch>;

  beforeEach(() => {
    jest.useFakeTimers();
    process.env.TRACKER_TOKEN = 'test-token';
    process.env.TRACKER_ORG_ID = 'test-org';
    process.env.TRACKER_USER = 'test-user';
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each([
    ['seconds', () => '2'],
    ['HTTP date', () => new Date(Date.now() + 2_000).toUTCString()],
  ])('retries after the server cooldown expressed as %s', async (_, retryAfter) => {
    const started = Date.now();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': retryAfter() } }))
      .mockResolvedValueOnce(Response.json([]));
    const result = new TrackerService().report('today');
    await jest.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await jest.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ totalMinutes: 0 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('bounds retries and recovers for the next report', async () => {
    fetchMock.mockImplementation(async () => new Response(null, { status: 429 }));
    const service = new TrackerService();
    const failure = expect(service.report('week')).rejects.toBeInstanceOf(TrackerRateLimitException);
    await jest.runAllTimersAsync();
    await failure;
    expect(fetchMock).toHaveBeenCalledTimes(3);
    fetchMock.mockResolvedValueOnce(Response.json([]));
    const result = service.report('today');
    await jest.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ totalMinutes: 0 });
  });

  it('preserves long cooldowns without waiting inside the handler', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 429, headers: { 'Retry-After': '120' } }));
    const service = new TrackerService();
    await expect(service.report('today')).rejects.toBeInstanceOf(TrackerRateLimitException);
    await expect(service.report('month')).rejects.toBeInstanceOf(TrackerRateLimitException);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(120_000);
    fetchMock.mockResolvedValueOnce(Response.json([]));
    await expect(service.report('today')).resolves.toMatchObject({ totalMinutes: 0 });
  });

  it('paces concurrent reports', async () => {
    const times: number[] = [];
    fetchMock.mockImplementation(async () => {
      times.push(Date.now());
      return Response.json([]);
    });
    const service = new TrackerService();
    const reports = Promise.all([service.report('today'), service.report('week'), service.report('month')]);
    await jest.runAllTimersAsync();
    await reports;
    expect(times).toHaveLength(3);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(150);
    expect(times[2] - times[1]).toBeGreaterThanOrEqual(150);
  });

  it('also retries current-user lookup', async () => {
    delete process.env.TRACKER_USER;
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ id: 'current-user' }))
      .mockResolvedValueOnce(Response.json([]));
    const result = new TrackerService().report('today');
    await jest.runAllTimersAsync();
    await result;
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2][0]).toContain('createdBy=current-user');
  });

  it.each([401, 403, 500])('does not retry status %s or block later reports', async status => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValueOnce(Response.json([]));
    const service = new TrackerService();
    await expect(service.report('today')).rejects.toThrow(`Tracker API вернул ${status}`);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const result = service.report('today');
    await jest.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ totalMinutes: 0 });
  });
});
