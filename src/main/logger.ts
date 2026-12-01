import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { app } from 'electron';

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

/**
 * Safely serializes structured log metadata, preserving Error details and breaking circular references.
 */
export function safeSerializeMeta(meta: unknown): string {
  if (meta === undefined) return '';
  if (typeof meta !== 'object' || meta === null) {
    return ` ${String(meta)}`;
  }

  const seen = new WeakSet<object>();
  try {
    const serialized = JSON.stringify(meta, (_key, value: unknown) => {
      if (value instanceof Error) {
        return {
          name: value.name,
          message: value.message,
          stack: value.stack,
        };
      }
      if (typeof value === 'bigint') {
        return value.toString();
      }
      if (typeof value === 'object' && value !== null) {
        if (seen.has(value)) {
          return '[Circular]';
        }
        seen.add(value);
      }
      return value;
    });
    return serialized !== undefined ? ` ${serialized}` : '';
  } catch (err) {
    const fallbackMessage = err instanceof Error ? err.message : String(err);
    return ` [Unserializable meta: ${fallbackMessage}]`;
  }
}

export class Logger {
  private customLogDir?: string;
  private resolvedLogDir: string | null = null;
  private currentLogDate: string = '';
  private currentLogStream: fs.WriteStream | null = null;

  constructor(customLogDir?: string) {
    this.customLogDir = customLogDir;
  }

  private resolveLogDir(): string {
    if (this.customLogDir) {
      return this.customLogDir;
    }
    if (this.resolvedLogDir) {
      return this.resolvedLogDir;
    }

    try {
      if (app && typeof app.getPath === 'function') {
        this.resolvedLogDir = path.join(app.getPath('userData'), 'logs');
        return this.resolvedLogDir;
      }
    } catch {
      // Fallback below when app is unavailable (e.g. unit tests)
    }

    this.resolvedLogDir = path.join(os.tmpdir(), 'webpage-signage-runner-logs');
    return this.resolvedLogDir;
  }

  private ensureLogDir(logDir: string): void {
    try {
      if (!fs.existsSync(logDir)) {
        fs.mkdirSync(logDir, { recursive: true });
      }
    } catch (err) {
      console.error('[Logger] Failed to create log directory:', err);
    }
  }

  private getDateString(): string {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  private getLogStream(): fs.WriteStream {
    const today = this.getDateString();
    if (this.currentLogStream && this.currentLogDate === today) {
      return this.currentLogStream;
    }

    if (this.currentLogStream) {
      try {
        this.currentLogStream.end();
      } catch {}
      this.currentLogStream = null;
    }

    const logDir = this.resolveLogDir();
    this.ensureLogDir(logDir);
    this.currentLogDate = today;
    const logFilePath = path.join(logDir, `signage-${today}.log`);
    const stream = fs.createWriteStream(logFilePath, { flags: 'a', encoding: 'utf8' });
    stream.on('error', (err) => {
      console.error('[Logger] Log stream error:', err);
    });
    this.currentLogStream = stream;

    // Clean old logs asynchronously
    this.cleanOldLogs(logDir, 7);

    return this.currentLogStream;
  }

  private cleanOldLogs(logDir: string, maxDays: number): void {
    try {
      if (!fs.existsSync(logDir)) return;
      const files = fs.readdirSync(logDir);
      const now = Date.now();
      const maxAgeMs = maxDays * 24 * 60 * 60 * 1000;

      for (const file of files) {
        if (file.startsWith('signage-') && file.endsWith('.log')) {
          const filePath = path.join(logDir, file);
          const stat = fs.statSync(filePath);
          if (now - stat.mtimeMs > maxAgeMs) {
            fs.unlinkSync(filePath);
          }
        }
      }
    } catch {}
  }

  private log(level: LogLevel, tag: string, message: string, meta?: unknown): void {
    const timestamp = new Date().toISOString();
    const metaStr = safeSerializeMeta(meta);
    const formattedConsole = `[${timestamp}] [${level.padEnd(5)}] [${tag}] ${message}${metaStr}`;
    const formattedFile = `[${timestamp}] [${level}] [${tag}] ${message}${metaStr}\n`;

    switch (level) {
      case 'DEBUG':
        if (process.env.NODE_ENV === 'development' || process.env.DEBUG) {
          console.debug('\x1b[90m%s\x1b[0m', formattedConsole);
        }
        break;
      case 'INFO':
        console.log('\x1b[36m%s\x1b[0m', formattedConsole);
        break;
      case 'WARN':
        console.warn('\x1b[33m%s\x1b[0m', formattedConsole);
        break;
      case 'ERROR':
        console.error('\x1b[31m%s\x1b[0m', formattedConsole);
        break;
    }

    try {
      const stream = this.getLogStream();
      stream.write(formattedFile);
    } catch (err) {
      console.error('[Logger] Failed to write to file stream:', err);
    }
  }

  public debug(tag: string, message: string, meta?: unknown): void {
    this.log('DEBUG', tag, message, meta);
  }

  public info(tag: string, message: string, meta?: unknown): void {
    this.log('INFO', tag, message, meta);
  }

  public warn(tag: string, message: string, meta?: unknown): void {
    this.log('WARN', tag, message, meta);
  }

  public error(tag: string, message: string, meta?: unknown): void {
    this.log('ERROR', tag, message, meta);
  }

  public getLogDir(): string {
    return this.resolveLogDir();
  }

  /**
   * Closes the active file stream cleanly during application shutdown.
   */
  public close(): void {
    if (this.currentLogStream) {
      try {
        this.currentLogStream.end();
      } catch {}
      this.currentLogStream = null;
      this.currentLogDate = '';
    }
  }

  /**
   * Closes the active file stream and waits for underlying file descriptors to close.
   */
  public async closeAsync(): Promise<void> {
    const stream = this.currentLogStream;
    this.currentLogStream = null;
    this.currentLogDate = '';
    if (!stream) return;

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      stream.once('close', done);
      stream.once('error', done);
      try {
        stream.end();
      } catch {
        done();
      }
    });
  }
}

export const logger = new Logger();
