import { contextBridge, ipcRenderer } from 'electron';
import { IPC_CHANNELS } from '../common/ipc';

export interface KioskOfflineAPI {
  retryDisplay: (displayId: number) => Promise<{ success: boolean }>;
}

const isLocalOfflinePage =
  window.location.protocol === 'file:' &&
  window.location.pathname.replace(/\\/g, '/').endsWith('/offline.html');

if (isLocalOfflinePage) {
  const api: KioskOfflineAPI = {
    retryDisplay: (displayId: number) => ipcRenderer.invoke(IPC_CHANNELS.RETRY_DISPLAY, displayId),
  };
  contextBridge.exposeInMainWorld('signageAPI', api);
}
