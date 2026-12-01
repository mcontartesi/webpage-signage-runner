import { app, powerSaveBlocker, globalShortcut, ipcMain, shell, net, IpcMainInvokeEvent } from 'electron';
import { CHROMIUM_FLAGS, DEFAULT_EMERGENCY_SHORTCUTS, APP_TITLE, APP_NAME, APP_VERSION } from '../common/constants';
import {
  IPC_CHANNELS,
  SignageConfig,
  SaveConfigRequest,
  ActionResponse,
  HttpUrlSchema,
} from '../common/types';
import { logger } from './logger';
import { configManager } from './config';
import { WindowManager, windowManager } from './window-manager';
import { watchdogService } from './watchdog';
import { httpServer } from './server';
import { autostartManager } from './autostart';

// Explicitly set application name before any userData path resolution
app.name = APP_NAME;

// Apply Chromium performance, video autoplay, touch & kiosk command line flags
for (const flag of CHROMIUM_FLAGS) {
  if (flag.includes('=')) {
    const [key, value] = flag.split('=');
    app.commandLine.appendSwitch(key.replace(/^--/, ''), value);
  } else {
    app.commandLine.appendSwitch(flag.replace(/^--/, ''));
  }
}

// Handle termination signals (Ctrl+C from console, task managers, shutdown)
const handleProcessTermination = (signal: string) => {
  logger.info('Main', `Received termination signal ${signal}. Quitting application cleanly.`);
  app.quit();
};

process.on('SIGINT', () => handleProcessTermination('SIGINT'));
process.on('SIGTERM', () => handleProcessTermination('SIGTERM'));
process.on('SIGBREAK', () => handleProcessTermination('SIGBREAK'));
process.on('SIGHUP', () => handleProcessTermination('SIGHUP'));

// On Windows, hook readline for console Ctrl+C if standard input is a TTY
if (process.platform === 'win32' && process.stdin.isTTY) {
  try {
    const readline = require('readline');
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.on('SIGINT', () => {
      handleProcessTermination('SIGINT (readline)');
    });
  } catch {}
}

// Ensure single instance lock for unattended kiosk operation
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  logger.warn('Main', 'Another instance of Webpage Signage Runner is already running. Exiting.');
  app.quit();
  process.exit(0);
}

app.on('second-instance', () => {
  logger.info('Main', 'Second instance launch detected. Focusing setup or reopening interface.');
  windowManager.openSetupWindow();
});

// Structured global exception and rejection catching
process.on('uncaughtException', (error) => {
  logger.error('Main:UncaughtException', error.message, error);
});

process.on('unhandledRejection', (reason) => {
  logger.error('Main:UnhandledRejection', `Promise rejection: ${String(reason)}`, reason);
});

let powerSaveBlockerId: number | null = null;

function isPowerSaveBlockerActive(): boolean {
  return powerSaveBlockerId !== null && powerSaveBlocker.isStarted(powerSaveBlockerId);
}

function assertSetupSender(event: IpcMainInvokeEvent): void {
  const setupUrl = windowManager.getSetupHtmlUrl();
  const frameUrl = event.senderFrame?.url || '';
  if (!windowManager.isSetupWebContents(event.sender) || !WindowManager.matchesFileUrlPrefix(frameUrl, setupUrl)) {
    logger.warn('IPC', `Blocked unauthorized admin IPC call from: ${frameUrl || 'unknown'}`);
    throw new Error('Unauthorized IPC caller');
  }
}

function assertOfflineSender(event: IpcMainInvokeEvent, displayId: number): void {
  const offlineUrl = windowManager.getOfflineHtmlUrl();
  const frameUrl = event.senderFrame?.url || '';
  const senderDisplayId = windowManager.getDisplayIdForWebContents(event.sender);
  if (
    !WindowManager.matchesFileUrlPrefix(frameUrl, offlineUrl) ||
    senderDisplayId === undefined ||
    senderDisplayId !== displayId
  ) {
    logger.warn('IPC', `Blocked unauthorized retry IPC call from: ${frameUrl || 'unknown'} (display=${displayId})`);
    throw new Error('Unauthorized IPC caller');
  }
}

function registerGlobalShortcuts(config: SignageConfig): void {
  globalShortcut.unregisterAll();

  const shortcuts = [
    config.emergencyShortcut || 'CommandOrControl+Shift+C',
    ...DEFAULT_EMERGENCY_SHORTCUTS,
  ];

  const uniqueShortcuts = Array.from(new Set(shortcuts));

  for (const shortcut of uniqueShortcuts) {
    try {
      const registered = globalShortcut.register(shortcut, () => {
        logger.info('Shortcuts', `Emergency setup shortcut triggered: ${shortcut}`);
        windowManager.openSetupWindow();
      });

      if (registered) {
        logger.info('Shortcuts', `Registered emergency shortcut: ${shortcut}`);
      } else {
        logger.warn('Shortcuts', `Failed to register emergency shortcut: ${shortcut}`);
      }
    } catch (err) {
      logger.error('Shortcuts', `Error registering shortcut ${shortcut}:`, err);
    }
  }
}

function applyRuntimeConfig(
  saved: SignageConfig,
  options: { launchKiosk?: boolean; applyDisplays?: boolean; restartHttp?: boolean; deferHttpRestart?: boolean } = {}
): void {
  if (saved.autoStartOnBoot !== undefined) {
    autostartManager.setAutostart(saved.autoStartOnBoot);
  }

  registerGlobalShortcuts(saved);

  if (options.launchKiosk) {
    logger.info('Main', 'Launching kiosk mode after configuration update');
    windowManager.launchKiosk();
  } else if (options.applyDisplays !== false) {
    windowManager.applyConfig(saved);
  }

  if (options.restartHttp) {
    if (options.deferHttpRestart) {
      setImmediate(() => httpServer.start(saved));
    } else {
      httpServer.start(saved);
    }
  }
}

function registerIpcHandlers(): void {
  // 1. Get current config
  ipcMain.handle(IPC_CHANNELS.GET_CONFIG, (event) => {
    assertSetupSender(event);
    return configManager.get();
  });

  // 2. Save config from setup UI
  ipcMain.handle(IPC_CHANNELS.SAVE_CONFIG, async (event, payload: SaveConfigRequest): Promise<ActionResponse> => {
    assertSetupSender(event);
    try {
      logger.info('IPC', 'Received save configuration request from UI');
      const saved = configManager.save(payload.config);

      applyRuntimeConfig(saved, {
        launchKiosk: Boolean(payload.launchKioskImmediately),
        restartHttp: true,
      });

      return { success: true, message: 'Configuration saved successfully', data: saved };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Validation or disk write error';
      logger.error('IPC', 'Failed to save configuration:', err);
      return { success: false, error: message };
    }
  });

  // 3. Get connected displays info
  ipcMain.handle(IPC_CHANNELS.GET_DISPLAYS, (event) => {
    assertSetupSender(event);
    return windowManager.getDisplaysInfo();
  });

  // 4. Identify displays visually with flashing badges
  ipcMain.handle(IPC_CHANNELS.IDENTIFY_DISPLAYS, (event) => {
    assertSetupSender(event);
    windowManager.identifyDisplays();
    return { success: true };
  });

  // 5. Test target URL connectivity (http/https only)
  ipcMain.handle(
    IPC_CHANNELS.TEST_URL,
    async (event, urlToTest: string): Promise<ActionResponse<{ status: number; ok: boolean }>> => {
      assertSetupSender(event);

      const urlCheck = HttpUrlSchema.safeParse(urlToTest);
      if (!urlCheck.success) {
        return { success: false, error: 'Target must be a valid HTTP or HTTPS URL' };
      }

      return new Promise((resolve) => {
        let settled = false;
        const finish = (result: ActionResponse<{ status: number; ok: boolean }>) => {
          if (settled) return;
          settled = true;
          resolve(result);
        };

        try {
          const request = net.request({
            method: 'HEAD',
            url: urlCheck.data,
          });

          const timeout = setTimeout(() => {
            request.abort();
            finish({ success: false, error: 'Connection timed out (5s)' });
          }, 5000);

          request.on('response', (response) => {
            clearTimeout(timeout);
            const ok = response.statusCode >= 200 && response.statusCode < 400;
            finish({
              success: ok,
              data: { status: response.statusCode, ok },
            });
          });

          request.on('error', (err) => {
            clearTimeout(timeout);
            finish({ success: false, error: err.message || 'Network request failed' });
          });

          request.on('abort', () => {
            clearTimeout(timeout);
            finish({ success: false, error: 'Connection timed out (5s)' });
          });

          request.end();
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : 'Invalid URL format';
          finish({ success: false, error: message });
        }
      });
    }
  );

  // 6. Open logs folder
  ipcMain.handle(IPC_CHANNELS.OPEN_LOGS_FOLDER, async (event) => {
    assertSetupSender(event);
    try {
      await shell.openPath(logger.getLogDir());
      return { success: true };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to open logs folder';
      return { success: false, error: message };
    }
  });

  // 7. Restart application
  ipcMain.handle(IPC_CHANNELS.RESTART_APP, (event) => {
    assertSetupSender(event);
    logger.info('Main', 'Restart application requested via IPC');
    app.relaunch();
    app.quit();
  });

  // 8. Close setup & launch kiosk
  ipcMain.handle(IPC_CHANNELS.CLOSE_SETUP, (event) => {
    assertSetupSender(event);
    windowManager.launchKiosk();
    return { success: true };
  });

  // 9. Retry display load (only allowed from local offline.html for the owning display)
  ipcMain.handle(IPC_CHANNELS.RETRY_DISPLAY, (event, displayId: number) => {
    assertOfflineSender(event, displayId);
    watchdogService.retryDisplay(displayId);
    return { success: true };
  });

  // 10. Force reload specific display (with cache clearing)
  ipcMain.handle(IPC_CHANNELS.RELOAD_DISPLAY, async (event, displayId: number, clearCache: boolean = true) => {
    assertSetupSender(event);
    const success = await watchdogService.reloadDisplay(displayId, clearCache);
    return {
      success,
      message: success ? `Display #${displayId} reloaded successfully` : `Display #${displayId} not found`,
    };
  });

  // 11. Force reload all active displays (with cache clearing)
  ipcMain.handle(IPC_CHANNELS.RELOAD_ALL, async (event, clearCache: boolean = true) => {
    assertSetupSender(event);
    await watchdogService.reloadAll(clearCache);
    return { success: true, message: 'All displays reloaded successfully' };
  });

  // 12. Quit application cleanly
  ipcMain.handle(IPC_CHANNELS.QUIT_APP, (event) => {
    assertSetupSender(event);
    logger.info('Main', 'Quit application requested via IPC');
    app.quit();
    return { success: true };
  });
}

// App Initialization
app.whenReady().then(() => {
  logger.info('Main', `Starting ${APP_TITLE} v${APP_VERSION} on ${process.platform} (${process.arch})`);

  // Prevent display sleep & system standby in unattended kiosk environments
  try {
    powerSaveBlockerId = powerSaveBlocker.start('prevent-display-sleep');
    logger.info('Main', `Power save blocker active (ID: ${powerSaveBlockerId}) - Display sleep prevented.`);
  } catch (err) {
    logger.warn('Main', 'Failed to start powerSaveBlocker:', err);
  }

  httpServer.setRuntimeHooks({
    isPowerSaveBlockerActive,
    onConfigUpdated: (updated) => {
      applyRuntimeConfig(updated, {
        launchKiosk: false,
        applyDisplays: false,
        restartHttp: true,
        deferHttpRestart: true,
      });
    },
  });

  // Register screen event listeners for hotplugging
  windowManager.initScreenListeners();

  // Register IPC handlers
  registerIpcHandlers();

  // Check if configuration exists
  const hasConfig = configManager.hasConfigFile();
  const config = configManager.get();

  registerGlobalShortcuts(config);

  if (!hasConfig) {
    logger.info('Main', 'First-run detected (no config.json). Opening Setup Wizard.');
    windowManager.openSetupWindow();
  } else {
    logger.info('Main', 'Existing configuration found. Launching Kiosk and Control API.');
    httpServer.start(config);
    windowManager.launchKiosk();
  }
});

app.on('window-all-closed', () => {
  // In unattended kiosk mode, do not quit if all displays are active or reloading
  // If explicitly closed in development or non-kiosk, stay alive or quit cleanly
  if (process.platform !== 'darwin' && !configManager.hasConfigFile()) {
    app.quit();
  }
});

app.on('will-quit', () => {
  logger.info('Main', 'Application shutting down cleanly...');
  globalShortcut.unregisterAll();
  httpServer.stop();

  if (powerSaveBlockerId !== null && powerSaveBlocker.isStarted(powerSaveBlockerId)) {
    powerSaveBlocker.stop(powerSaveBlockerId);
  }

  logger.close();
});
