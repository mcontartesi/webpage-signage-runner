import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as net from 'net';

vi.mock('electron', () => ({
  app: {
    getPath: () => os.tmpdir(),
    quit: vi.fn(),
  },
  BrowserWindow: class {},
  session: { defaultSession: {} },
}));

import { HttpServer } from '../src/main/server';
import { ConfigManager } from '../src/main/config';
import { REDACTED_SECRET, SignageConfig } from '../src/common/types';

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });
}

function sendHttpRequest(
  port: number,
  reqPath: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method: options.method || 'GET',
        headers: options.headers || {},
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode || 0, body: JSON.parse(data), headers: res.headers });
          } catch {
            resolve({ status: res.statusCode || 0, body: data, headers: res.headers });
          }
        });
      }
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe('HttpServer Control & Health API', () => {
  const secretToken = 'super-secret-kiosk-token';
  let tempDir: string;
  let cfgManager: ConfigManager;
  let server: HttpServer;
  let port: number;
  let powerSaveActive = true;
  let watchdogMock: {
    reloadAll: ReturnType<typeof vi.fn<(clearCache?: boolean) => Promise<void>>>;
    reloadDisplay: ReturnType<typeof vi.fn<(displayId: number, clearCache?: boolean) => Promise<boolean>>>;
    updateTargetUrl: ReturnType<
      typeof vi.fn<
        (
          displayId: number,
          newUrl: string,
          reloadNow?: boolean,
          httpMethod?: 'GET' | 'POST' | 'PUT',
          headers?: Record<string, string>,
          requestBody?: string
        ) => boolean
      >
    >;
  };
  let windowMock: {
    getDisplaySnapshots: ReturnType<typeof vi.fn<() => any[]>>;
    getWindowForDisplay: ReturnType<typeof vi.fn<(displayId: number) => undefined>>;
    identifyDisplays: ReturnType<typeof vi.fn<() => void>>;
    openSetupWindow: ReturnType<typeof vi.fn<() => any>>;
    applyConfig: ReturnType<typeof vi.fn<(cfg: SignageConfig) => void>>;
  };
  let onConfigUpdated: ReturnType<typeof vi.fn<(cfg: SignageConfig) => void>>;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-server-test-'));
    cfgManager = new ConfigManager(path.join(tempDir, 'config.json'));
    port = await getFreePort();
    powerSaveActive = true;

    const initialConfig = cfgManager.save({
      api: {
        enabled: true,
        port,
        host: '127.0.0.1',
        authToken: secretToken,
        cors: true,
      },
      displays: [
        {
          id: 1,
          label: 'Lobby Wall',
          url: 'https://signage.example.com',
          httpMethod: 'GET',
          headers: {
            Authorization: 'Bearer display-secret-123',
            'X-API-Key': 'display-key-456',
            'X-Custom-Tag': 'public-tag',
          },
          reloadIntervalMinutes: 60,
          retryIntervalSeconds: 10,
          hideCursor: true,
          zoomFactor: 1,
          enabled: true,
        },
      ],
    });

    watchdogMock = {
      reloadAll: vi.fn<(clearCache?: boolean) => Promise<void>>().mockResolvedValue(undefined),
      reloadDisplay: vi.fn<(displayId: number, clearCache?: boolean) => Promise<boolean>>().mockResolvedValue(true),
      updateTargetUrl: vi
        .fn<
          (
            displayId: number,
            newUrl: string,
            reloadNow?: boolean,
            httpMethod?: 'GET' | 'POST' | 'PUT',
            headers?: Record<string, string>,
            requestBody?: string
          ) => boolean
        >()
        .mockReturnValue(true),
    };

    windowMock = {
      getDisplaySnapshots: vi.fn<() => any[]>().mockReturnValue([
        {
          id: 1,
          label: 'Lobby Wall',
          bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          isPrimary: true,
          currentUrl: 'https://signage.example.com',
          status: 'active',
          lastReload: null,
          failureCount: 0,
          isResponsive: true,
        },
      ]),
      getWindowForDisplay: vi.fn<(displayId: number) => undefined>().mockReturnValue(undefined),
      identifyDisplays: vi.fn<() => void>(),
      openSetupWindow: vi.fn<() => any>(),
      applyConfig: vi.fn<(cfg: SignageConfig) => void>(),
    };

    onConfigUpdated = vi.fn<(cfg: SignageConfig) => void>();

    server = new HttpServer({
      configManager: cfgManager,
      watchdogService: watchdogMock,
      windowManager: windowMock,
      isPowerSaveBlockerActive: () => powerSaveActive,
      onConfigUpdated,
      onQuit: vi.fn(),
    });

    await server.startAsync(initialConfig);
  });

  afterEach(async () => {
    await server.stopAsync();
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('serves Swagger UI on /, /docs, and /api/docs without authentication', async () => {
    for (const p of ['/', '/docs', '/api/docs']) {
      const res = await sendHttpRequest(port, p);
      expect(res.status).toBe(200);
      expect(res.body).toContain('swagger-ui');
    }
  });

  it('serves OpenAPI JSON specification on /openapi.json', async () => {
    const res = await sendHttpRequest(port, '/openapi.json');
    expect(res.status).toBe(200);
    expect(res.body.openapi).toBe('3.0.3');
  });

  it('serves /health without authentication', async () => {
    const res = await sendHttpRequest(port, '/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.app).toBe('webpage-signage-runner');
  });

  it('enforces Bearer and X-API-Key authentication on protected endpoints', async () => {
    const unauth = await sendHttpRequest(port, '/api/status');
    expect(unauth.status).toBe(401);

    const wrong = await sendHttpRequest(port, '/api/status', {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    expect(wrong.status).toBe(401);

    const bearer = await sendHttpRequest(port, '/api/status', {
      headers: { Authorization: `Bearer ${secretToken}` },
    });
    expect(bearer.status).toBe(200);
    expect(bearer.body.displayCount).toBe(1);

    const apiKey = await sendHttpRequest(port, '/api/status', {
      headers: { 'X-API-Key': secretToken },
    });
    expect(apiKey.status).toBe(200);
  });

  it('reports dynamic powerSaveBlockerActive in GET /api/status', async () => {
    powerSaveActive = true;
    const activeRes = await sendHttpRequest(port, '/api/status', {
      headers: { 'X-API-Key': secretToken },
    });
    expect(activeRes.status).toBe(200);
    expect(activeRes.body.powerSaveBlockerActive).toBe(true);

    powerSaveActive = false;
    const inactiveRes = await sendHttpRequest(port, '/api/status', {
      headers: { 'X-API-Key': secretToken },
    });
    expect(inactiveRes.status).toBe(200);
    expect(inactiveRes.body.powerSaveBlockerActive).toBe(false);
  });

  it('redacts api.authToken and sensitive display headers in GET /api/config', async () => {
    const res = await sendHttpRequest(port, '/api/config', {
      headers: { Authorization: `Bearer ${secretToken}` },
    });
    expect(res.status).toBe(200);
    expect(res.body.api.authToken).toBe(REDACTED_SECRET);
    expect(res.body.displays[0].headers.Authorization).toBe(REDACTED_SECRET);
    expect(res.body.displays[0].headers['X-API-Key']).toBe(REDACTED_SECRET);
    expect(res.body.displays[0].headers['X-Custom-Tag']).toBe('public-tag');
  });

  it('restores redacted secrets and triggers onConfigUpdated on POST /api/config', async () => {
    const getRes = await sendHttpRequest(port, '/api/config', {
      headers: { Authorization: `Bearer ${secretToken}` },
    });
    const roundTripped = getRes.body;
    roundTripped.defaultReloadIntervalMinutes = 30;

    const postRes = await sendHttpRequest(port, '/api/config', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secretToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(roundTripped),
    });

    expect(postRes.status).toBe(200);
    expect(postRes.body.success).toBe(true);
    expect(onConfigUpdated).toHaveBeenCalledTimes(1);

    const stored = cfgManager.get();
    expect(stored.defaultReloadIntervalMinutes).toBe(30);
    expect(stored.api.authToken).toBe(secretToken);
    expect(stored.displays[0].headers?.Authorization).toBe('Bearer display-secret-123');
    expect(stored.displays[0].headers?.['X-API-Key']).toBe('display-key-456');
  });

  it('returns 400 for invalid JSON or invalid schema in POST /api/config', async () => {
    const badJson = await sendHttpRequest(port, '/api/config', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secretToken}`,
        'Content-Type': 'application/json',
      },
      body: '{bad-json',
    });
    expect(badJson.status).toBe(400);

    const badSchema = await sendHttpRequest(port, '/api/config', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secretToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ defaultUrl: 'javascript:alert(1)' }),
    });
    expect(badSchema.status).toBe(400);
  });

  it('validates display ID, URL scheme, and CRLF headers on POST /api/displays/:id/url', async () => {
    const badId = await sendHttpRequest(port, '/api/displays/1abc/url', {
      method: 'POST',
      headers: { Authorization: `Bearer ${secretToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://valid.example.com' }),
    });
    expect(badId.status).toBe(400);

    const jsUrl = await sendHttpRequest(port, '/api/displays/1/url', {
      method: 'POST',
      headers: { Authorization: `Bearer ${secretToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'javascript:alert(1)' }),
    });
    expect(jsUrl.status).toBe(400);

    const fileUrl = await sendHttpRequest(port, '/api/displays/1/url', {
      method: 'POST',
      headers: { Authorization: `Bearer ${secretToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'file:///etc/passwd' }),
    });
    expect(fileUrl.status).toBe(400);

    const crlfHeader = await sendHttpRequest(port, '/api/displays/1/url', {
      method: 'POST',
      headers: { Authorization: `Bearer ${secretToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: 'https://valid.example.com',
        headers: { 'X-Test': 'ok\r\nInjected: evil' },
      }),
    });
    expect(crlfHeader.status).toBe(400);

    const valid = await sendHttpRequest(port, '/api/displays/1/url', {
      method: 'POST',
      headers: { Authorization: `Bearer ${secretToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://updated.example.com', persist: false }),
    });
    expect(valid.status).toBe(200);
    expect(watchdogMock.updateTargetUrl).toHaveBeenCalledWith(
      1,
      'https://updated.example.com',
      true,
      'GET',
      undefined,
      undefined
    );
  });

  it('honors cors: true and cors: false configuration', async () => {
    const corsOn = await sendHttpRequest(port, '/api/status', { method: 'OPTIONS' });
    expect(corsOn.status).toBe(204);
    expect(corsOn.headers['access-control-allow-origin']).toBe('*');

    const noCorsConfig = cfgManager.save({
      api: { cors: false },
    });
    await server.startAsync(noCorsConfig);

    const corsOffOptions = await sendHttpRequest(port, '/api/status', { method: 'OPTIONS' });
    expect(corsOffOptions.status).toBe(204);
    expect(corsOffOptions.headers['access-control-allow-origin']).toBeUndefined();

    const corsOffHealth = await sendHttpRequest(port, '/health');
    expect(corsOffHealth.status).toBe(200);
    expect(corsOffHealth.headers['access-control-allow-origin']).toBeUndefined();
  });
});
