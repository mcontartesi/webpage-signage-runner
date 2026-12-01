import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Logger, safeSerializeMeta } from '../src/main/logger';

describe('Logger & safeSerializeMeta', () => {
  let tempDir: string;
  let testLogger: Logger;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-logger-test-'));
    testLogger = new Logger(tempDir);
  });

  afterEach(async () => {
    await testLogger.closeAsync();
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('serializes Error instances with name, message, and stack', () => {
    const err = new Error('Boom');
    const serialized = safeSerializeMeta(err);
    expect(serialized).toContain('Boom');
    expect(serialized).toContain('Error');
  });

  it('safely serializes objects with circular references without throwing', () => {
    const circular: Record<string, unknown> = { name: 'node' };
    circular.self = circular;

    const serialized = safeSerializeMeta(circular);
    expect(serialized).toContain('[Circular]');
    expect(() => testLogger.info('Test', 'Circular payload', circular)).not.toThrow();
  });

  it('writes log lines to the configured directory and closes cleanly', async () => {
    testLogger.info('Test', 'Logger write verification');
    await testLogger.closeAsync();

    const files = fs.readdirSync(tempDir);
    expect(files.some((f) => f.startsWith('signage-') && f.endsWith('.log'))).toBe(true);
  });
});
