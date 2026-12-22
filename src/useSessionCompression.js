import { useEffect, useState, useSyncExternalStore } from 'react';
import config from './config/config.js';
import { withSessionCompressionLock } from './sync/syncManager.js';
import { compressHistoricalSessions } from './vfs/opfs.js';
import { normalizeSessionCompression } from './vfs/sessionCompression.js';

function enabledDays() {
  const settings = normalizeSessionCompression(config.get('sessionCompression'));
  return settings.enabled ? settings.days : 0;
}

export function useSessionCompression(loaded, storageVersion) {
  const days = useSyncExternalStore(config.subscribe, enabledDays);
  const [status, setStatus] = useState(null);
  useEffect(() => {
    if (!loaded || !days) return;
    const controller = new AbortController();
    const { signal } = controller;
    // Run after startup, imports, sync refreshes and preference changes. An
    // open tab must also pick up sessions that age past the cutoff later.
    const run = async () => {
      setStatus({ running: true });
      try {
        const result = await withSessionCompressionLock(() =>
          compressHistoricalSessions({ enabled: true, days }, { signal })
        );
        if (!signal.aborted) setStatus(result);
      } catch (error) {
        console.warn('Session compression failed:', error);
        if (!signal.aborted) setStatus({ failed: true });
      }
      if (!signal.aborted) timer = setTimeout(run, 60 * 60 * 1000);
    };
    let timer = setTimeout(run, 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [loaded, days, storageVersion]);
  return days ? status : null;
}
