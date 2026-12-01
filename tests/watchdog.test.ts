import { describe, it, expect, vi, afterEach } from 'vitest';
import { WatchdogService } from '../src/main/watchdog';
import { WatchdogConfig } from '../src/common/types';

function createMockWindow(initialUrl = 'https://www.youtube.com') {
  const listeners = new Map<string, Array<(...args: any[]) => void>>();
  let currentUrl = initialUrl;

  const mockWindow: any = {
    isDestroyed: () => false,
    webContents: {
      on: vi.fn((event: string, cb: (...args: any[]) => void) => {
        const list = listeners.get(event) || [];
        list.push(cb);
        listeners.set(event, list);
      }),
      emit: (event: string, ...args: any[]) => {
        for (const cb of listeners.get(event) || []) {
          cb(...args);
        }
      },
      session: {
        clearCache: vi.fn().mockResolvedValue(undefined),
        clearStorageData: vi.fn().mockResolvedValue(undefined),
        clearHostResolverCache: vi.fn().mockResolvedValue(undefined),
      },
      getURL: () => currentUrl,
      setMockUrl: (url: string) => {
        currentUrl = url;
      },
      reloadIgnoringCache: vi.fn(),
      forcefullyCrashRenderer: vi.fn(),
    },
    loadURL: vi.fn((url: string) => {
      currentUrl = url;
      return Promise.resolve();
    }),
  };

  return mockWindow;
}

describe('WatchdogService Forced Full Reload, Cache Purge & Resilience', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('should build load options with cache-busting headers when forceCacheBusting is true', () => {
    const options = WatchdogService.buildLoadOptions('GET', { 'X-Custom': 'test' }, undefined, true);
    expect(options.extraHeaders).toBeDefined();
    expect(options.extraHeaders).toContain('X-Custom: test');
    expect(options.extraHeaders).toContain('Pragma: no-cache');
    expect(options.extraHeaders).toContain('Cache-Control: no-cache, no-store, must-revalidate');
  });

  it('should build load options without cache-busting headers when forceCacheBusting is false', () => {
    const options = WatchdogService.buildLoadOptions('GET', { 'X-Custom': 'test' }, undefined, false);
    expect(options.extraHeaders).toBe('X-Custom: test');
    expect(options.extraHeaders).not.toContain('Pragma: no-cache');
  });

  it('should drop headers with CR/LF or invalid names in buildLoadOptions', () => {
    const options = WatchdogService.buildLoadOptions(
      'GET',
      {
        'X-Safe': 'ok',
        'X-Injected': 'bad\r\nEvil: 1',
        'Bad Name': 'nope',
      },
      undefined,
      false
    );
    expect(options.extraHeaders).toBe('X-Safe: ok');
  });

  it('should correctly include POST payload and cache-busting headers', () => {
    const options = WatchdogService.buildLoadOptions('POST', {}, '{"refresh": true}', true);
    expect(options.extraHeaders).toContain('Pragma: no-cache');
    expect(options.extraHeaders).toContain('Cache-Control: no-cache, no-store, must-revalidate');
    expect(options.postData).toBeDefined();
    expect(options.postData?.[0].type).toBe('rawData');
    expect(options.postData?.[0].bytes.toString('utf8')).toBe('{"refresh": true}');
  });

  it('should manage and register display states with default 60 minute reload interval', () => {
    const watchdog = new WatchdogService();
    const mockWindow = createMockWindow();

    watchdog.registerWindow(1, mockWindow, 'https://www.youtube.com', undefined, 60, 10, 'GET');

    const state = watchdog.getState(1);
    expect(state).toBeDefined();
    expect(state?.displayId).toBe(1);
    expect(state?.targetUrl).toBe('https://www.youtube.com');
    expect(state?.reloadIntervalMinutes).toBe(60);
    expect(state?.retryIntervalSeconds).toBe(10);
    expect(state?.cacheReloadTimer).toBeDefined();

    watchdog.unregisterWindow(1);
    expect(watchdog.getState(1)).toBeUndefined();
  });

  it('should execute reloadIgnoringCache on standard GET when display is already on targetUrl', async () => {
    const watchdog = new WatchdogService();
    const mockWindow = createMockWindow('https://www.youtube.com');

    watchdog.registerWindow(2, mockWindow, 'https://www.youtube.com', undefined, 60, 10, 'GET');

    const success = await watchdog.reloadDisplay(2, true);
    expect(success).toBe(true);
    expect(mockWindow.webContents.session.clearCache).toHaveBeenCalled();
    expect(mockWindow.webContents.session.clearStorageData).toHaveBeenCalledWith({
      storages: ['cachestorage', 'serviceworkers', 'shadercache'],
    });
    expect(mockWindow.webContents.session.clearHostResolverCache).toHaveBeenCalled();
    expect(mockWindow.webContents.reloadIgnoringCache).toHaveBeenCalled();

    watchdog.unregisterWindow(2);
  });

  it('should dynamically update display config and reset scheduled reload timer', () => {
    const watchdog = new WatchdogService();
    const mockWindow = createMockWindow('https://app.local');

    watchdog.registerWindow(3, mockWindow, 'https://app.local', undefined, 60, 10, 'GET');
    const oldTimer = watchdog.getState(3)?.cacheReloadTimer;

    const updated = watchdog.updateDisplayConfig(3, {
      reloadIntervalMinutes: 30,
      targetUrl: 'https://app.local/v2',
    });

    expect(updated).toBe(true);
    const state = watchdog.getState(3);
    expect(state?.reloadIntervalMinutes).toBe(30);
    expect(state?.targetUrl).toBe('https://app.local/v2');
    expect(state?.cacheReloadTimer).not.toBe(oldTimer);

    watchdog.unregisterWindow(3);
  });

  it('does NOT reset offline status, failureCount, or retryTimer when offline.html finishes loading', () => {
    const watchdog = new WatchdogService();
    const mockWindow = createMockWindow('https://down.example.com');

    watchdog.registerWindow(4, mockWindow, 'https://down.example.com', undefined, 60, 10, 'GET');

    mockWindow.webContents.emit('did-fail-load', {}, -106, 'ERR_INTERNET_DISCONNECTED', 'https://down.example.com', true);
    // Simulate offline.html finishing load right after handleLoadFailure calls loadURL(offlineUrl)
    mockWindow.webContents.emit('did-finish-load');

    const state = watchdog.getState(4);
    expect(state?.status).toBe('offline');
    expect(state?.failureCount).toBe(1);
    expect(state?.retryTimer).toBeDefined();

    watchdog.unregisterWindow(4);
  });

  it('deduplicates rapid did-fail-load and did-fail-provisional-load events', () => {
    const watchdog = new WatchdogService();
    const mockWindow = createMockWindow('https://down.example.com');

    watchdog.registerWindow(5, mockWindow, 'https://down.example.com', undefined, 60, 10, 'GET');

    mockWindow.webContents.emit('did-fail-provisional-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://down.example.com', true);
    mockWindow.webContents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://down.example.com', true);

    expect(watchdog.getState(5)?.failureCount).toBe(1);

    watchdog.unregisterWindow(5);
  });

  it('honors unresponsiveTimeoutSeconds, clearCacheOnReload, autoRecoverCrashes, and maxRetries fallbackUrl', async () => {
    vi.useFakeTimers();

    const cfg: WatchdogConfig = {
      maxRetries: 2,
      unresponsiveTimeoutSeconds: 7,
      clearCacheOnReload: false,
      autoRecoverCrashes: false,
    };

    const watchdog = new WatchdogService(() => cfg);
    const crashHandler = vi.fn();
    watchdog.setCrashRecoveryHandler(crashHandler);

    const mockWindow = createMockWindow('https://app.example.com');
    watchdog.registerWindow(6, mockWindow, 'https://app.example.com', 'https://fallback.example.com', 1, 5, 'GET');

    // 1. clearCacheOnReload: false during scheduled 1m reload
    await vi.advanceTimersByTimeAsync(60 * 1000);
    expect(mockWindow.webContents.session.clearCache).not.toHaveBeenCalled();

    // 2. unresponsiveTimeoutSeconds: 7s
    mockWindow.webContents.emit('unresponsive');
    await vi.advanceTimersByTimeAsync(6999);
    expect(mockWindow.webContents.forcefullyCrashRenderer).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mockWindow.webContents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1);

    // 3. autoRecoverCrashes: false
    mockWindow.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(crashHandler).not.toHaveBeenCalled();

    // 4. maxRetries + fallbackUrl
    mockWindow.webContents.emit('did-fail-load', {}, -106, 'ERR_INTERNET_DISCONNECTED', 'https://app.example.com', true);
    expect(mockWindow.loadURL).toHaveBeenLastCalledWith(expect.stringContaining('offline.html'));

    // Advance past 500ms dedupe window + 5s retry
    await vi.advanceTimersByTimeAsync(5000);
    mockWindow.webContents.emit('did-fail-load', {}, -106, 'ERR_INTERNET_DISCONNECTED', 'https://app.example.com', true);
    expect(watchdog.getState(6)?.failureCount).toBe(2);
    expect(mockWindow.loadURL).toHaveBeenLastCalledWith('https://fallback.example.com');

    watchdog.unregisterWindow(6);
  });
});
