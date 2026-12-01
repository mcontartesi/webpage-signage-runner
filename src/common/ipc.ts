/**
 * IPC Channel Constants (kept free of runtime schema dependencies for minimal preload bundles).
 */
export const IPC_CHANNELS = {
  GET_CONFIG: 'signage:get-config',
  SAVE_CONFIG: 'signage:save-config',
  GET_DISPLAYS: 'signage:get-displays',
  IDENTIFY_DISPLAYS: 'signage:identify-displays',
  TEST_URL: 'signage:test-url',
  OPEN_LOGS_FOLDER: 'signage:open-logs-folder',
  RESTART_APP: 'signage:restart-app',
  CLOSE_SETUP: 'signage:close-setup',
  RETRY_DISPLAY: 'signage:retry-display',
  RELOAD_DISPLAY: 'signage:reload-display',
  RELOAD_ALL: 'signage:reload-all',
  QUIT_APP: 'signage:quit-app',
} as const;
