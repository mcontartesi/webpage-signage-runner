import * as http from 'http';
import * as crypto from 'crypto';
import type { AddressInfo } from 'net';
import { app } from 'electron';
import { ZodError } from 'zod';
import {
  SignageConfig,
  SystemStatusResponse,
  ActionResponse,
  UpdateDisplayUrlRequestSchema,
  ReloadRequestSchema,
  REDACTED_SECRET,
  isSensitiveHeaderName,
} from '../common/types';
import { APP_NAME, APP_TITLE, APP_AUTHOR, APP_VERSION } from '../common/constants';
import { logger } from './logger';
import { ConfigManager, configManager } from './config';
import { WatchdogService, watchdogService } from './watchdog';
import { WindowManager, windowManager } from './window-manager';
import { OPENAPI_SPEC, getSwaggerHtml } from './swagger';

class HttpError extends Error {
  constructor(public readonly statusCode: number, message: string) {
    super(message);
  }
}

export interface HttpServerDeps {
  configManager: Pick<ConfigManager, 'get' | 'save' | 'updateDisplayConfig'>;
  watchdogService: Pick<WatchdogService, 'reloadAll' | 'reloadDisplay' | 'updateTargetUrl'>;
  windowManager: Pick<
    WindowManager,
    'getDisplaySnapshots' | 'getWindowForDisplay' | 'identifyDisplays' | 'openSetupWindow' | 'applyConfig'
  >;
  isPowerSaveBlockerActive: () => boolean;
  onConfigUpdated?: (config: SignageConfig) => void;
  onQuit?: () => void;
}

export class HttpServer {
  private server: http.Server | null = null;
  private port: number = 9191;
  private host: string = '127.0.0.1';
  private authToken?: string;
  private corsEnabled: boolean = true;
  private deps: HttpServerDeps;

  constructor(deps: Partial<HttpServerDeps> = {}) {
    this.deps = {
      configManager: deps.configManager || configManager,
      watchdogService: deps.watchdogService || watchdogService,
      windowManager: deps.windowManager || windowManager,
      isPowerSaveBlockerActive: deps.isPowerSaveBlockerActive || (() => false),
      onConfigUpdated: deps.onConfigUpdated,
      onQuit: deps.onQuit || (() => setTimeout(() => app.quit(), 500)),
    };
  }

  public setRuntimeHooks(
    hooks: Pick<Partial<HttpServerDeps>, 'isPowerSaveBlockerActive' | 'onConfigUpdated' | 'onQuit'>
  ): void {
    if (hooks.isPowerSaveBlockerActive) {
      this.deps.isPowerSaveBlockerActive = hooks.isPowerSaveBlockerActive;
    }
    if (hooks.onConfigUpdated) {
      this.deps.onConfigUpdated = hooks.onConfigUpdated;
    }
    if (hooks.onQuit) {
      this.deps.onQuit = hooks.onQuit;
    }
  }

  /**
   * Starts the embedded HTTP server.
   */
  public start(config: SignageConfig): void {
    this.stop();

    if (!config.api.enabled) {
      logger.info('Server', 'Embedded HTTP API is disabled in configuration.');
      return;
    }

    this.configureFromConfig(config);
    const server = this.createServerInstance();
    this.server = server;

    server.listen(this.port, this.host, () => {
      const addr = server.address() as AddressInfo | null;
      const boundPort = addr?.port ?? this.port;
      logger.info('Server', `Control & Health API listening on http://${this.host}:${boundPort}`);
    });
  }

  /**
   * Starts the embedded HTTP server and resolves once listening (primarily for deterministic tests).
   */
  public async startAsync(config: SignageConfig): Promise<AddressInfo> {
    await this.stopAsync();

    if (!config.api.enabled) {
      throw new Error('Embedded HTTP API is disabled in configuration.');
    }

    this.configureFromConfig(config);
    const server = this.createServerInstance();
    this.server = server;

    return new Promise((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        const addr = server.address() as AddressInfo;
        this.port = addr.port;
        resolve(addr);
      };

      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.port, this.host);
    });
  }

  private configureFromConfig(config: SignageConfig): void {
    this.port = config.api.port;
    this.host = config.api.host;
    this.authToken = config.api.authToken;
    this.corsEnabled = config.api.cors;

    if ((this.host === '0.0.0.0' || this.host === '::') && (!this.authToken || this.authToken.trim() === '')) {
      logger.warn(
        'Server',
        `HTTP Control API is bound to ${this.host}:${this.port} WITHOUT an authToken. Configure api.authToken or bind to 127.0.0.1 for security.`
      );
    }
  }

  private createServerInstance(): http.Server {
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    server.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        logger.error('Server', `Port ${this.port} is already in use. HTTP Control API could not start.`);
      } else {
        logger.error('Server', 'HTTP server encountered an error:', err);
      }
    });

    return server;
  }

  /**
   * Stops the embedded HTTP server.
   */
  public stop(): void {
    if (this.server) {
      this.server.close();
      this.server = null;
      logger.info('Server', 'HTTP Control API stopped.');
    }
  }

  public async stopAsync(): Promise<void> {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  public getAddress(): AddressInfo | null {
    if (!this.server) return null;
    const addr = this.server.address();
    return addr && typeof addr !== 'string' ? addr : null;
  }

  private applyCorsHeaders(headers: Record<string, string | number>): void {
    if (this.corsEnabled) {
      headers['Access-Control-Allow-Origin'] = '*';
      headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS, PUT, DELETE';
      headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization, X-API-Key';
    }
  }

  private sendJson(res: http.ServerResponse, statusCode: number, data: unknown): void {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=utf-8',
    };
    this.applyCorsHeaders(headers);

    res.writeHead(statusCode, headers);
    res.end(JSON.stringify(data, null, 2));
  }

  private sendError(res: http.ServerResponse, statusCode: number, message: string): void {
    this.sendJson(res, statusCode, {
      success: false,
      error: message,
    } as ActionResponse);
  }

  /**
   * Performs constant-time comparison to protect against side-channel timing attacks.
   */
  private safeCompare(a: string, b: string): boolean {
    if (typeof a !== 'string' || typeof b !== 'string') {
      return false;
    }
    const aBuf = Buffer.from(a, 'utf8');
    const bBuf = Buffer.from(b, 'utf8');
    if (aBuf.length !== bBuf.length) {
      return false;
    }
    return crypto.timingSafeEqual(aBuf, bBuf);
  }

  private authenticate(req: http.IncomingMessage): boolean {
    if (!this.authToken || this.authToken.trim() === '') {
      return true;
    }

    const authHeader = req.headers['authorization'];
    const apiKeyHeader = req.headers['x-api-key'];

    if (typeof apiKeyHeader === 'string' && this.safeCompare(apiKeyHeader, this.authToken)) {
      return true;
    }

    if (typeof authHeader === 'string') {
      const match = authHeader.match(/^Bearer\s+(.+)$/i);
      if (match && match[1] && this.safeCompare(match[1].trim(), this.authToken)) {
        return true;
      }
    }

    return false;
  }

  private async parseBody<T = unknown>(req: http.IncomingMessage): Promise<T> {
    return new Promise((resolve, reject) => {
      let body = '';
      let rejected = false;
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        if (rejected) return;
        body += chunk;
        if (body.length > 1e6) {
          rejected = true;
          req.destroy();
          reject(new HttpError(413, 'Request body too large'));
        }
      });
      req.on('end', () => {
        if (rejected) return;
        if (!body) {
          return resolve({} as T);
        }
        try {
          resolve(JSON.parse(body) as T);
        } catch {
          reject(new HttpError(400, 'Invalid JSON payload'));
        }
      });
      req.on('error', (err) => {
        if (!rejected) reject(err);
      });
    });
  }

  private parseNumericId(raw: string): number {
    if (!/^\d+$/.test(raw)) {
      throw new HttpError(400, 'Invalid display ID');
    }
    const displayId = Number.parseInt(raw, 10);
    if (!Number.isSafeInteger(displayId)) {
      throw new HttpError(400, 'Invalid display ID');
    }
    return displayId;
  }

  private sanitizeConfigForResponse(conf: SignageConfig): SignageConfig {
    return {
      ...conf,
      api: {
        ...conf.api,
        authToken: conf.api.authToken ? REDACTED_SECRET : '',
      },
      displays: conf.displays.map((display) => {
        if (!display.headers) return display;
        const sanitizedHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(display.headers)) {
          sanitizedHeaders[k] = isSensitiveHeaderName(k) ? REDACTED_SECRET : v;
        }
        return { ...display, headers: sanitizedHeaders };
      }),
    };
  }

  private restoreRedactedSecrets(
    incoming: Record<string, unknown>,
    existing: SignageConfig
  ): Partial<SignageConfig> {
    const result = { ...incoming } as Partial<SignageConfig>;

    if (
      result.api &&
      typeof result.api === 'object' &&
      !Array.isArray(result.api) &&
      result.api.authToken === REDACTED_SECRET
    ) {
      result.api = {
        ...result.api,
        authToken: existing.api.authToken,
      };
    }

    if (Array.isArray(result.displays)) {
      result.displays = result.displays.map((disp, idx) => {
        if (!disp || typeof disp !== 'object' || !disp.headers || typeof disp.headers !== 'object') {
          return disp;
        }
        const matchedExisting =
          existing.displays.find((e) => String(e.id) === String(disp.id)) || existing.displays[idx];
        if (!matchedExisting?.headers) return disp;

        const restoredHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(disp.headers)) {
          if (v === REDACTED_SECRET && matchedExisting.headers[k] !== undefined) {
            restoredHeaders[k] = matchedExisting.headers[k];
          } else {
            restoredHeaders[k] = v;
          }
        }
        return { ...disp, headers: restoredHeaders };
      });
    }

    return result;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;
    const method = req.method?.toUpperCase() || 'GET';

    // Handle CORS preflight
    if (method === 'OPTIONS') {
      const headers: Record<string, string> = {};
      this.applyCorsHeaders(headers);
      res.writeHead(204, headers);
      res.end();
      return;
    }

    // Swagger UI Interactive Documentation Explorer
    if (
      (pathname === '/' || pathname === '/docs' || pathname === '/api/docs' || pathname === '/swagger' || pathname === '/api-docs') &&
      method === 'GET'
    ) {
      const headers: Record<string, string> = {
        'Content-Type': 'text/html; charset=utf-8',
      };
      this.applyCorsHeaders(headers);
      res.writeHead(200, headers);
      res.end(getSwaggerHtml());
      return;
    }

    // OpenAPI Specification JSON
    if ((pathname === '/openapi.json' || pathname === '/swagger.json') && method === 'GET') {
      return this.sendJson(res, 200, OPENAPI_SPEC);
    }

    // Health check endpoint (always unauthenticated)
    if (pathname === '/health' && method === 'GET') {
      return this.sendJson(res, 200, {
        status: 'ok',
        app: APP_NAME,
        version: APP_VERSION,
        uptimeSeconds: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
      });
    }

    // Authentication check for protected API endpoints
    if (!this.authenticate(req)) {
      return this.sendError(res, 401, 'Unauthorized: Invalid or missing authentication token');
    }

    try {
      // 1. GET /api/status
      if (pathname === '/api/status' && method === 'GET') {
        const mem = process.memoryUsage();
        const displays = this.deps.windowManager.getDisplaySnapshots();

        const statusPayload: SystemStatusResponse = {
          name: APP_NAME,
          version: APP_VERSION,
          author: APP_AUTHOR,
          uptimeSeconds: Math.floor(process.uptime()),
          platform: process.platform,
          arch: process.arch,
          nodeVersion: process.versions.node,
          electronVersion: process.versions.electron || 'N/A',
          chromeVersion: process.versions.chrome || 'N/A',
          memoryUsageMb: {
            rss: Math.round(mem.rss / (1024 * 1024)),
            heapTotal: Math.round(mem.heapTotal / (1024 * 1024)),
            heapUsed: Math.round(mem.heapUsed / (1024 * 1024)),
            external: Math.round(mem.external / (1024 * 1024)),
          },
          powerSaveBlockerActive: this.deps.isPowerSaveBlockerActive(),
          displayCount: displays.length,
          displays,
        };
        return this.sendJson(res, 200, statusPayload);
      }

      // 2. GET /api/config
      if (pathname === '/api/config' && method === 'GET') {
        const currentConf = this.deps.configManager.get();
        return this.sendJson(res, 200, this.sanitizeConfigForResponse(currentConf));
      }

      // 3. POST /api/config
      if (pathname === '/api/config' && method === 'POST') {
        const rawBody = await this.parseBody<unknown>(req);
        if (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody)) {
          throw new HttpError(400, 'Request body must be a JSON object');
        }
        const existing = this.deps.configManager.get();
        const mergedInput = this.restoreRedactedSecrets(rawBody as Record<string, unknown>, existing);
        const updated = this.deps.configManager.save(mergedInput);
        this.deps.windowManager.applyConfig(updated);
        if (this.deps.onConfigUpdated) {
          this.deps.onConfigUpdated(updated);
        }
        return this.sendJson(res, 200, {
          success: true,
          message: 'Configuration updated and applied successfully',
        } as ActionResponse);
      }

      // 4. POST /api/reload
      if (pathname === '/api/reload' && method === 'POST') {
        const rawBody = await this.parseBody<unknown>(req);
        const body = ReloadRequestSchema.parse(rawBody);
        await this.deps.watchdogService.reloadAll(body.clearCache);
        return this.sendJson(res, 200, {
          success: true,
          message: 'All displays reloaded successfully',
        } as ActionResponse);
      }

      // 5. POST /api/displays/:id/reload
      const displayReloadMatch = pathname.match(/^\/api\/displays\/([^/]+)\/reload$/);
      if (displayReloadMatch && method === 'POST') {
        const displayId = this.parseNumericId(displayReloadMatch[1]);
        const rawBody = await this.parseBody<unknown>(req);
        const body = ReloadRequestSchema.parse(rawBody);
        const success = await this.deps.watchdogService.reloadDisplay(displayId, body.clearCache);
        if (!success) {
          return this.sendError(res, 404, `Display with ID ${displayId} not found`);
        }
        return this.sendJson(res, 200, {
          success: true,
          message: `Display #${displayId} reloaded successfully`,
        } as ActionResponse);
      }

      // 6. POST /api/displays/:id/url
      const displayUrlMatch = pathname.match(/^\/api\/displays\/([^/]+)\/url$/);
      if (displayUrlMatch && method === 'POST') {
        const displayId = this.parseNumericId(displayUrlMatch[1]);
        const rawBody = await this.parseBody<unknown>(req);
        const body = UpdateDisplayUrlRequestSchema.parse(rawBody);

        const success = this.deps.watchdogService.updateTargetUrl(
          displayId,
          body.url,
          true,
          body.httpMethod,
          body.headers,
          body.requestBody
        );

        if (!success) {
          return this.sendError(res, 404, `Display with ID ${displayId} not found`);
        }

        if (body.persist) {
          this.deps.configManager.updateDisplayConfig(displayId, {
            url: body.url,
            httpMethod: body.httpMethod,
            headers: body.headers,
            requestBody: body.requestBody,
          });
        }

        return this.sendJson(res, 200, {
          success: true,
          message: `Display #${displayId} target URL updated to [${body.httpMethod}] ${body.url}`,
        } as ActionResponse);
      }

      // 7. GET /api/displays/:id/screenshot
      const displayScreenshotMatch = pathname.match(/^\/api\/displays\/([^/]+)\/screenshot$/);
      if (displayScreenshotMatch && method === 'GET') {
        const displayId = this.parseNumericId(displayScreenshotMatch[1]);
        const win = this.deps.windowManager.getWindowForDisplay(displayId);
        if (!win || win.isDestroyed()) {
          return this.sendError(res, 404, `Display with ID ${displayId} not found`);
        }

        const image = await win.webContents.capturePage();
        const pngBuffer = image.toPNG();

        const headers: Record<string, string | number> = {
          'Content-Type': 'image/png',
          'Content-Length': pngBuffer.length,
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        };
        this.applyCorsHeaders(headers);

        res.writeHead(200, headers);
        res.end(pngBuffer);
        return;
      }

      // 8. POST /api/identify
      if (pathname === '/api/identify' && method === 'POST') {
        this.deps.windowManager.identifyDisplays();
        return this.sendJson(res, 200, {
          success: true,
          message: 'Display identification badges flashed on all screens',
        } as ActionResponse);
      }

      // 9. POST /api/setup
      if (pathname === '/api/setup' && method === 'POST') {
        this.deps.windowManager.openSetupWindow();
        return this.sendJson(res, 200, {
          success: true,
          message: 'Setup window opened',
        } as ActionResponse);
      }

      // 10. POST /api/quit
      if (pathname === '/api/quit' && method === 'POST') {
        this.sendJson(res, 200, {
          success: true,
          message: 'Signage runner is shutting down...',
        } as ActionResponse);
        if (this.deps.onQuit) {
          this.deps.onQuit();
        }
        return;
      }

      // 404 Not Found
      return this.sendError(res, 404, `Route ${method} ${pathname} not found`);
    } catch (err: unknown) {
      if (err instanceof HttpError) {
        return this.sendError(res, err.statusCode, err.message);
      }
      if (err instanceof ZodError) {
        const details = err.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; ');
        return this.sendError(res, 400, details || 'Validation error');
      }
      const message = err instanceof Error ? err.message : 'Internal server error';
      logger.error('Server', `Unhandled API error on ${method} ${pathname}:`, err);
      return this.sendError(res, 500, message);
    }
  }
}

export const httpServer = new HttpServer();
