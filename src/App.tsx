import {
  Activity,
  Moon,
  Power,
  QrCode,
  UserPlus,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { ConnectionPanel } from './components/ConnectionPanel.tsx';
import type { BotConfig, BotStateSnapshot, BotStats, ConversionLogItem } from './types/bot.ts';

const HistoryLogs = lazy(() =>
  import('./components/HistoryLogs.tsx').then((m) => ({ default: m.HistoryLogs })),
);
const WelcomeSettings = lazy(() =>
  import('./components/WelcomeSettings.tsx').then((m) => ({ default: m.WelcomeSettings })),
);

type ActiveSection = 'connection' | 'welcome' | 'history';

const INITIAL_SNAPSHOT: BotStateSnapshot = {
  status: 'disconnected',
  qrDataUrl: null,
  pairingCode: null,
  pairingPhone: null,
  connectedPhone: null,
  connectedName: null,
  lastError: null,
  config: {
    prefix: '!',
    cmdStickerAudio: 'som',
    cmdStickerOnly: 'fig',
    cmdAudioOnly: 'audio',
    cmdHelp: 'menu',
    packName: 'Criado por Neitan',
    authorName: 'natansoarex',
    maxDurationSec: 10,
    cropSquare: true,
    alwaysSendAudioWithVideoSticker: true,
    strictAudioProtection: true,
    respondOwnMessages: true,
    respondInGroups: true,
    respondInPrivate: true,
    autoDownloadSocialLinks: false,
    welcomeEnabled: true,
    welcomeMessage:
      'Olá {membro}! Seja bem-vindo(a) ao grupo 👋\n\nAqui temos um bot automático de figurinhas. Veja o que cada comando faz:\n• !fig - Envie ou responda a uma foto ou GIF para criar uma figurinha normal (sem áudio).\n• !som - Envie um vídeo, marque um vídeo no grupo ou cole um link do TikTok, Instagram ou Twitter/X na frente para criar figurinha animada com áudio!',
    botPaused: false,
    autoClearChatsEnabled: true,
  },
  logs: [],
  stats: {
    totalStickers: 0,
    totalWithAudio: 0,
    totalWithoutAudio: 0,
    totalErrors: 0,
    avgDurationSec: 0,
  },
  queue: {
    activeCount: 0,
    waitingCount: 0,
    totalCount: 0,
    maxSize: 30,
    items: [],
  },
  diagnostics: [],
  connectionHealth: {
    lastConnectedAt: null,
    lastPingOkAt: null,
    lastActivityAt: null,
    reconnectAttempts: 0,
    consecutiveCiphertextErrors: 0,
  },
};

const NAV_ITEMS: Array<{
  id: ActiveSection;
  label: string;
  mobileLabel: string;
  breadcrumb: string;
  icon: typeof QrCode;
}> = [
  {
    id: 'connection',
    label: 'Conexão WhatsApp',
    mobileLabel: 'Conexão',
    breadcrumb: 'Conexão WhatsApp',
    icon: QrCode,
  },
  {
    id: 'welcome',
    label: 'Boas-vindas',
    mobileLabel: 'Boas-vindas',
    breadcrumb: 'Boas-vindas',
    icon: UserPlus,
  },
  {
    id: 'history',
    label: 'Histórico e Logs',
    mobileLabel: 'Histórico',
    breadcrumb: 'Histórico e Logs',
    icon: Activity,
  },
];

function getStatusInfo(state: BotStateSnapshot): {
  label: string;
  detail: string;
  tone: string;
  isOnline: boolean;
  isPaused: boolean;
} {
  switch (state.status) {
    case 'connected':
      if (state.config.botPaused) {
        return {
          label: 'Em descanso',
          detail: state.connectedPhone || 'WhatsApp conectado',
          tone: 'text-amber-700',
          isOnline: false,
          isPaused: true,
        };
      }
      return {
        label: 'Bot Online',
        detail: state.connectedPhone || 'Sessão ativa',
        tone: 'text-emerald-700',
        isOnline: true,
        isPaused: false,
      };
    case 'connecting':
      return {
        label: 'Conectando...',
        detail: 'Abrindo sessão',
        tone: 'text-amber-700',
        isOnline: false,
        isPaused: false,
      };
    case 'qr_ready':
      return {
        label: 'Bot Offline',
        detail: 'Aguardando QR Code',
        tone: 'text-amber-700',
        isOnline: false,
        isPaused: false,
      };
    case 'pairing_ready':
      return {
        label: 'Bot Offline',
        detail: `Código ${state.pairingPhone || ''}`,
        tone: 'text-amber-700',
        isOnline: false,
        isPaused: false,
      };
    case 'error':
      return {
        label: 'Bot Offline',
        detail: 'Erro na conexão',
        tone: 'text-red-700',
        isOnline: false,
        isPaused: false,
      };
    default:
      return {
        label: 'Bot Offline',
        detail: 'Desconectado',
        tone: 'text-slate-600',
        isOnline: false,
        isPaused: false,
      };
  }
}

const SESSION_STORAGE_KEY = 'figzap_wa_session_backup';
const METRICS_STORAGE_KEY = 'figzap_metrics_backup';
const CONFIG_CACHE_KEY = 'figzap_config_cache';
const AUTO_RESTORE_PAUSED_KEY = 'figzap_auto_restore_paused';
const IDB_NAME = 'figzap_session_db';
const IDB_STORE = 'backups';
const IDB_KEY = 'wa_session';
const IDB_METRICS_KEY = 'metrics_backup';

export interface SavedLocalSession {
  files: Record<string, string>;
  config?: BotConfig;
  stats?: BotStats;
  logs?: ConversionLogItem[];
  phone: string | null;
  name: string | null;
  savedAt: string;
}

export interface SavedMetricsBackup {
  stats: BotStats;
  logs: ConversionLogItem[];
  config?: BotConfig;
  savedAt: string;
}

function getMetricsScore(stats?: Partial<BotStats> | null, logs?: ConversionLogItem[] | null): number {
  const s = stats || {};
  return (
    (Number(s.totalWithAudio) || 0) +
    (Number(s.totalWithoutAudio) || 0) +
    (Number(s.totalErrors) || 0) +
    (Array.isArray(logs) ? logs.length : 0)
  );
}

function readLocalStorageBackup(): SavedLocalSession | null {
  try {
    const raw = localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SavedLocalSession;
    if (parsed && parsed.files && parsed.files['creds.json']) {
      return parsed;
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

function readLocalMetricsBackup(): SavedMetricsBackup | null {
  try {
    const raw = localStorage.getItem(METRICS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SavedMetricsBackup;
    if (parsed && parsed.stats && Array.isArray(parsed.logs)) {
      return parsed;
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

function readLocalConfigCache(): Partial<BotConfig> | null {
  try {
    const raw = localStorage.getItem(CONFIG_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<BotConfig>;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeLocalConfigCache(config?: Partial<BotConfig> | null): void {
  if (!config || typeof config !== 'object') return;
  try {
    localStorage.setItem(CONFIG_CACHE_KEY, JSON.stringify(config));
  } catch {
    // ignore storage quota issues
  }
}

function buildInitialSnapshot(): BotStateSnapshot {
  const cachedMetrics = readLocalMetricsBackup();
  const cachedConfig = cachedMetrics?.config || readLocalConfigCache();
  const mergedConfig = cachedConfig
    ? { ...INITIAL_SNAPSHOT.config, ...cachedConfig }
    : INITIAL_SNAPSHOT.config;
  if (mergedConfig.packName === 'FigZap Studio') {
    mergedConfig.packName = 'Criado por Neitan';
  }
  if (mergedConfig.authorName === 'Bot Figurinhas') {
    mergedConfig.authorName = 'natansoarex';
  }
  return {
    ...INITIAL_SNAPSHOT,
    config: mergedConfig,
    stats: cachedMetrics?.stats ? { ...INITIAL_SNAPSHOT.stats, ...cachedMetrics.stats } : INITIAL_SNAPSHOT.stats,
    logs: Array.isArray(cachedMetrics?.logs) ? cachedMetrics.logs : INITIAL_SNAPSHOT.logs,
  };
}

let cachedIdbPromise: Promise<IDBDatabase | null> | null = null;

function openSessionIdb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (cachedIdbPromise) return cachedIdbPromise;
  cachedIdbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          cachedIdbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        cachedIdbPromise = null;
        resolve(null);
      };
    } catch {
      cachedIdbPromise = null;
      resolve(null);
    }
  });
  return cachedIdbPromise;
}

async function readSavedSessionAsync(): Promise<SavedLocalSession | null> {
  const db = await openSessionIdb();
  if (db) {
    const fromIdb = await new Promise<SavedLocalSession | null>((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const store = tx.objectStore(IDB_STORE);
        const getReq = store.get(IDB_KEY);
        getReq.onsuccess = () => {
          const val = getReq.result as SavedLocalSession | undefined;
          resolve(val?.files?.['creds.json'] ? val : null);
        };
        getReq.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    if (fromIdb) return fromIdb;
  }
  return readLocalStorageBackup();
}

function buildCompactLocalBackup(bundle: SavedLocalSession): SavedLocalSession {
  const compactFiles: Record<string, string> = {};
  for (const [name, content] of Object.entries(bundle.files)) {
    if (name.startsWith('pre-key-')) continue;
    compactFiles[name] = content;
  }
  return { ...bundle, files: compactFiles };
}

async function writeSavedSessionAsync(bundle: SavedLocalSession): Promise<void> {
  const db = await openSessionIdb();
  if (db) {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(bundle, IDB_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
  try {
    const serialized = JSON.stringify(bundle);
    if (serialized.length < 3_500_000) {
      localStorage.setItem(SESSION_STORAGE_KEY, serialized);
      return;
    }
  } catch {
    // fallback to compact localStorage mirror below
  }
  try {
    const compactSerialized = JSON.stringify(buildCompactLocalBackup(bundle));
    if (compactSerialized.length < 3_500_000) {
      localStorage.setItem(SESSION_STORAGE_KEY, compactSerialized);
    }
  } catch {
    // Ignore localStorage quota exceeded; IndexedDB already persists full backup
  }
}

async function clearSavedSessionAsync(): Promise<void> {
  try {
    localStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // ignore
  }
  const db = await openSessionIdb();
  if (db) {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).delete(IDB_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
}

async function readSavedMetricsAsync(): Promise<SavedMetricsBackup | null> {
  const db = await openSessionIdb();
  if (db) {
    const fromIdb = await new Promise<SavedMetricsBackup | null>((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const store = tx.objectStore(IDB_STORE);
        const getReq = store.get(IDB_METRICS_KEY);
        getReq.onsuccess = () => {
          const val = getReq.result as SavedMetricsBackup | undefined;
          resolve(val && val.stats && Array.isArray(val.logs) ? val : null);
        };
        getReq.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    if (fromIdb) return fromIdb;
  }
  return readLocalMetricsBackup();
}

async function writeSavedMetricsAsync(backup: SavedMetricsBackup): Promise<void> {
  if (backup.config) {
    writeLocalConfigCache(backup.config);
  }
  const db = await openSessionIdb();
  if (db) {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(backup, IDB_METRICS_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
  try {
    const serialized = JSON.stringify(backup);
    if (serialized.length < 2_500_000) {
      localStorage.setItem(METRICS_STORAGE_KEY, serialized);
    }
  } catch {
    // ignore localStorage quota errors; IndexedDB already persists full backup
  }
}

async function clearSavedMetricsAsync(): Promise<void> {
  try {
    localStorage.removeItem(METRICS_STORAGE_KEY);
  } catch {
    // ignore
  }
  const db = await openSessionIdb();
  if (db) {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).delete(IDB_METRICS_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
}

export default function App() {
  const [activeSection, setActiveSection] = useState<ActiveSection>('connection');
  const [botState, setBotState] = useState<BotStateSnapshot>(() => buildInitialSnapshot());
  const [savedSession, setSavedSession] = useState<SavedLocalSession | null>(null);
  const [togglingBotPower, setTogglingBotPower] = useState(false);
  const autoRestoreInFlightRef = useRef(false);
  const lastAutoRestoreAttemptRef = useRef(0);
  const metricsRestoreInFlightRef = useRef(false);
  const lastMetricsRestoreAttemptRef = useRef(0);
  const serverStateSyncedRef = useRef(false);
  const lastSessionBackupFetchRef = useRef(0);
  const lastSyncedPhoneRef = useRef<string | null>(null);
  const savedSessionRef = useRef<SavedLocalSession | null>(null);
  const botPausedRef = useRef<boolean>(botState.config.botPaused ?? false);
  const hasDiskSessionRef = useRef<boolean>(Boolean(botState.hasDiskSession));

  savedSessionRef.current = savedSession;
  botPausedRef.current = Boolean(botState.config.botPaused);
  hasDiskSessionRef.current = Boolean(botState.hasDiskSession);

  useEffect(() => {
    let active = true;
    void readSavedSessionAsync().then((cached) => {
      if (active && cached) {
        setSavedSession(cached);
        if (cached.config) {
          writeLocalConfigCache(cached.config);
          if (!serverStateSyncedRef.current) {
            setBotState((prev) => ({
              ...prev,
              config: { ...prev.config, ...cached.config },
            }));
          }
        }
      }
    });
    const preloadTimer = setTimeout(() => {
      if (active) {
        void import('./components/HistoryLogs.tsx');
        void import('./components/WelcomeSettings.tsx');
      }
    }, 1000);
    return () => {
      active = false;
      clearTimeout(preloadTimer);
    };
  }, []);

  useEffect(() => {
    let active = true;
    let restoreRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let latestSnapshot: BotStateSnapshot | null = null;
    let metricsRestoreDone = false;
    let cachedLocalMetrics = readLocalMetricsBackup();

    const maybeAutoRestore = async (snapshot: BotStateSnapshot) => {
      latestSnapshot = snapshot;
      if (!active || !snapshot || !snapshot.config) return;
      if (snapshot.status !== 'disconnected' && snapshot.status !== 'error') return;
      if (snapshot.hasDiskSession || snapshot.pauseAutoRestore || snapshot.sessionInvalidated) {
        return;
      }
      try {
        if (localStorage.getItem(AUTO_RESTORE_PAUSED_KEY) === '1') return;
      } catch {
        // ignore storage access issues
      }

      const now = Date.now();
      if (autoRestoreInFlightRef.current || now - lastAutoRestoreAttemptRef.current < 4_000) {
        return;
      }

      autoRestoreInFlightRef.current = true;
      lastAutoRestoreAttemptRef.current = now;
      let shouldScheduleRetry = false;
      try {
        const cached = await readSavedSessionAsync();
        if (!active || !cached?.files) return;

        const restoreResp = await fetch('/api/whatsapp/session-restore', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ files: cached.files, config: cached.config, force: false }),
        });
        if (restoreResp.ok) {
          const restored = (await restoreResp.json()) as { state?: BotStateSnapshot };
          if (active && restored.state) setBotState(restored.state);
        } else {
          shouldScheduleRetry = true;
        }
      } catch {
        shouldScheduleRetry = true;
      } finally {
        autoRestoreInFlightRef.current = false;
        if (shouldScheduleRetry && active && !restoreRetryTimer) {
          restoreRetryTimer = setTimeout(() => {
            restoreRetryTimer = null;
            if (active && latestSnapshot) {
              void maybeAutoRestore(latestSnapshot);
            }
          }, 5_000);
        }
      }
    };

    const maybeAutoRestoreMetrics = async (snapshot: BotStateSnapshot) => {
      if (!active || !snapshot || !snapshot.config || metricsRestoreDone) return;
      const cached = await readSavedMetricsAsync();
      if (!active || !cached) {
        metricsRestoreDone = true;
        return;
      }

      if (snapshot.lastClearedAt && (!cached.savedAt || cached.savedAt <= snapshot.lastClearedAt)) {
        await clearSavedMetricsAsync();
        cachedLocalMetrics = null;
        metricsRestoreDone = true;
        return;
      }

      const serverScore = getMetricsScore(snapshot.stats, snapshot.logs);
      const cachedScore = getMetricsScore(cached.stats, cached.logs);
      if (cachedScore === 0 || serverScore >= cachedScore) {
        metricsRestoreDone = true;
        return;
      }

      const now = Date.now();
      if (metricsRestoreInFlightRef.current || now - lastMetricsRestoreAttemptRef.current < 4_000) {
        return;
      }

      metricsRestoreInFlightRef.current = true;
      lastMetricsRestoreAttemptRef.current = now;
      try {
        const resp = await fetch('/api/bot/metrics-restore', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            stats: cached.stats,
            logs: cached.logs,
            config: cached.config,
            savedAt: cached.savedAt,
          }),
        });
        if (!resp.ok || !active) return;
        const result = (await resp.json()) as {
          cleared?: boolean;
          state?: BotStateSnapshot;
        };
        if (result.cleared) {
          await clearSavedMetricsAsync();
          cachedLocalMetrics = null;
        }
        metricsRestoreDone = true;
        if (active && result.state) {
          setBotState(result.state);
        }
      } catch {
        // ignore network hiccup; next refresh/SSE tick will retry
      } finally {
        metricsRestoreInFlightRef.current = false;
      }
    };

    const applyServerSnapshot = async (data: BotStateSnapshot) => {
      if (!active || !data || !data.config) return;
      serverStateSyncedRef.current = true;

      const serverScore = getMetricsScore(data.stats, data.logs);
      if (!metricsRestoreDone) {
        cachedLocalMetrics = readLocalMetricsBackup();
      }
      const localMetrics = cachedLocalMetrics;
      const localScore = localMetrics ? getMetricsScore(localMetrics.stats, localMetrics.logs) : 0;
      const clearedByServer = Boolean(
        data.lastClearedAt && (!localMetrics?.savedAt || localMetrics.savedAt <= data.lastClearedAt),
      );

      if (localMetrics && !clearedByServer && localScore > serverScore) {
        // Keep local metrics visible seamlessly while syncing them back to the server
        setBotState({
          ...data,
          stats: localMetrics.stats,
          logs: localMetrics.logs,
        });
      } else {
        if (serverScore >= localScore) {
          cachedLocalMetrics = null;
        }
        setBotState(data);
      }

      await Promise.all([maybeAutoRestoreMetrics(data), maybeAutoRestore(data)]);
    };

    const refreshState = () => {
      fetch('/api/whatsapp/state')
        .then((res) => res.json())
        .then(async (data: BotStateSnapshot) => {
          await applyServerSnapshot(data);
        })
        .catch(() => {
          // ignore fetch error, SSE will recover
        });
    };

    refreshState();

    let evtSource: EventSource | null = null;
    let sseReconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let lastSseActivityAt = Date.now();

    const connectSse = () => {
      if (!active) return;
      if (evtSource) {
        evtSource.close();
        evtSource = null;
      }
      evtSource = new EventSource('/api/whatsapp/events');
      evtSource.onopen = () => {
        lastSseActivityAt = Date.now();
      };
      evtSource.addEventListener('ping', () => {
        lastSseActivityAt = Date.now();
      });
      evtSource.onmessage = (event) => {
        lastSseActivityAt = Date.now();
        try {
          const parsed = JSON.parse(event.data) as BotStateSnapshot;
          void applyServerSnapshot(parsed);
        } catch {
          // ignore malformed sse payload
        }
      };
      evtSource.onerror = () => {
        if (!active || !evtSource) return;
        refreshState();
        if (
          evtSource.readyState === EventSource.CLOSED ||
          Date.now() - lastSseActivityAt > 35 * 1000
        ) {
          evtSource.close();
          evtSource = null;
          if (!sseReconnectTimer) {
            sseReconnectTimer = setTimeout(() => {
              sseReconnectTimer = null;
              connectSse();
            }, 2500);
          }
        }
      };
    };

    connectSse();

    let wakeupTimer: ReturnType<typeof setTimeout> | null = null;
    const handleWakeup = () => {
      if (!active || wakeupTimer) return;
      wakeupTimer = setTimeout(() => {
        wakeupTimer = null;
        if (!active) return;
        refreshState();
        if (
          !evtSource ||
          evtSource.readyState === EventSource.CLOSED ||
          Date.now() - lastSseActivityAt > 35 * 1000
        ) {
          if (sseReconnectTimer) {
            clearTimeout(sseReconnectTimer);
            sseReconnectTimer = null;
          }
          connectSse();
        }
      }, 250);
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        handleWakeup();
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', handleWakeup);
    window.addEventListener('online', handleWakeup);

    // Fallback state sync every 30s only if SSE stream appears stale or closed
    const stateSyncTimer = setInterval(() => {
      const sseDisconnected =
        !evtSource ||
        evtSource.readyState !== EventSource.OPEN ||
        Date.now() - lastSseActivityAt > 35 * 1000;
      if (sseDisconnected) {
        refreshState();
        if (sseReconnectTimer) {
          clearTimeout(sseReconnectTimer);
          sseReconnectTimer = null;
        }
        connectSse();
      }
    }, 30 * 1000);

    return () => {
      active = false;
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', handleWakeup);
      window.removeEventListener('online', handleWakeup);
      if (wakeupTimer) clearTimeout(wakeupTimer);
      if (restoreRetryTimer) clearTimeout(restoreRetryTimer);
      if (sseReconnectTimer) clearTimeout(sseReconnectTimer);
      if (evtSource) evtSource.close();
      clearInterval(stateSyncTimer);
    };
  }, []);

  // Only clear saved credentials when the phone explicitly revoked/logged out the linked device
  useEffect(() => {
    if (botState.sessionInvalidated) {
      void clearSavedSessionAsync();
      setSavedSession(null);
    }
  }, [botState.sessionInvalidated]);

  // Automatically cache & refresh WhatsApp credentials + config in IndexedDB/localStorage whenever connected or creds update
  useEffect(() => {
    if (botState.status !== 'connected') return;
    let active = true;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryAttempt = 0;
    try {
      localStorage.removeItem(AUTO_RESTORE_PAUSED_KEY);
    } catch {
      // ignore storage errors
    }

    const scheduleQuickRetry = () => {
      if (!active || retryAttempt >= 4 || retryTimer) return;
      const delays = [800, 2000, 4000, 8000];
      const delay = delays[retryAttempt] ?? 8000;
      retryAttempt += 1;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        syncBackup();
      }, delay);
    };

    const syncBackup = (force = false) => {
      const phoneKey = botState.connectedPhone || 'connected';
      const now = Date.now();
      if (
        !force &&
        lastSyncedPhoneRef.current === phoneKey &&
        now - lastSessionBackupFetchRef.current < 20 * 1000
      ) {
        return;
      }
      lastSessionBackupFetchRef.current = now;
      fetch('/api/whatsapp/session-backup')
        .then((res) => (res.ok ? res.json() : null))
        .then(async (bundle: SavedLocalSession | null) => {
          if (!active) return;
          if (!bundle || !bundle.files) {
            lastSessionBackupFetchRef.current = 0;
            scheduleQuickRetry();
            return;
          }
          retryAttempt = 0;
          lastSyncedPhoneRef.current = phoneKey;
          await writeSavedSessionAsync(bundle);
          if (active) setSavedSession(bundle);
        })
        .catch(() => {
          lastSessionBackupFetchRef.current = 0;
          scheduleQuickRetry();
        });
    };

    const handleVisibilityOrHide = () => {
      if (document.visibilityState === 'hidden') {
        syncBackup(true);
      }
    };
    const handlePageHide = () => syncBackup(true);

    syncBackup(false);
    const refreshTimer = setInterval(() => syncBackup(false), 5 * 60 * 1000);
    document.addEventListener('visibilitychange', handleVisibilityOrHide);
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
      clearInterval(refreshTimer);
      document.removeEventListener('visibilitychange', handleVisibilityOrHide);
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, [botState.status, botState.connectedPhone, botState.authSyncVersion]);

  // Persist metrics, logs, and config locally in IndexedDB/localStorage so updates/restarts never wipe them
  const totalWithAudioCount = botState.stats.totalWithAudio;
  const totalWithoutAudioCount = botState.stats.totalWithoutAudio;
  const totalErrorCount = botState.stats.totalErrors;
  const logsCount = botState.logs.length;
  const latestLogId = botState.logs[0]?.id ?? '';

  const configSignature = JSON.stringify(botState.config);

  useEffect(() => {
    if (!serverStateSyncedRef.current) return;
    const score = getMetricsScore(botState.stats, botState.logs);
    if (score === 0) return;

    const timer = setTimeout(() => {
      void writeSavedMetricsAsync({
        stats: botState.stats,
        logs: botState.logs,
        config: botState.config,
        savedAt: new Date().toISOString(),
      });
    }, 1_000);
    return () => clearTimeout(timer);
  }, [
    totalWithAudioCount,
    totalWithoutAudioCount,
    totalErrorCount,
    logsCount,
    latestLogId,
    configSignature,
  ]);

  const handleStartQr = useCallback(async () => {
    localStorage.removeItem(AUTO_RESTORE_PAUSED_KEY);
    const resp = await fetch('/api/whatsapp/connect/qr', { method: 'POST' });
    const data = (await resp.json()) as { error?: string; state?: BotStateSnapshot };
    if (!resp.ok) {
      throw new Error(data.error || 'Não foi possível gerar o QR Code.');
    }
    if (data.state) setBotState(data.state);
  }, []);

  const handleStartPairing = useCallback(async (phoneNumber: string) => {
    localStorage.removeItem(AUTO_RESTORE_PAUSED_KEY);
    const resp = await fetch('/api/whatsapp/connect/pairing', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumber }),
    });
    const data = (await resp.json()) as { error?: string; state?: BotStateSnapshot };
    if (!resp.ok) {
      throw new Error(data.error || 'Não foi possível gerar o código de pareamento.');
    }
    if (data.state) setBotState(data.state);
  }, []);

  const handleDisconnect = useCallback(async (logout: boolean) => {
    if (logout) {
      await clearSavedSessionAsync();
      localStorage.removeItem(AUTO_RESTORE_PAUSED_KEY);
      setSavedSession(null);
    } else {
      localStorage.setItem(AUTO_RESTORE_PAUSED_KEY, '1');
    }
    const resp = await fetch('/api/whatsapp/disconnect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ logout }),
    });
    const data = (await resp.json()) as { error?: string; state?: BotStateSnapshot };
    if (!resp.ok) {
      throw new Error(data.error || 'Não foi possível desconectar.');
    }
    if (data.state) setBotState(data.state);
  }, []);

  const handleRestoreSavedSession = useCallback(async (customBundle?: SavedLocalSession) => {
    const target = customBundle || savedSessionRef.current || (await readSavedSessionAsync());
    if (!target?.files) {
      throw new Error('Nenhuma sessão salva encontrada neste navegador.');
    }
    localStorage.removeItem(AUTO_RESTORE_PAUSED_KEY);
    const resp = await fetch('/api/whatsapp/session-restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        files: target.files,
        config: target.config,
        stats: target.stats,
        logs: target.logs,
        savedAt: target.savedAt,
        force: true,
      }),
    });
    const data = (await resp.json()) as { error?: string; state?: BotStateSnapshot };
    if (!resp.ok) {
      throw new Error(data.error || 'Falha ao restaurar sessão do WhatsApp.');
    }
    await writeSavedSessionAsync(target);
    setSavedSession(target);
    if (data.state) setBotState(data.state);
  }, []);

  const handleReconnect = useCallback(async () => {
    try {
      localStorage.removeItem(AUTO_RESTORE_PAUSED_KEY);
    } catch {
      // ignore storage errors
    }
    if (hasDiskSessionRef.current) {
      const resp = await fetch('/api/whatsapp/reconnect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      });
      const data = (await resp.json()) as { error?: string; state?: BotStateSnapshot };
      if (resp.ok) {
        if (data.state) setBotState(data.state);
        return;
      }
      if (!savedSessionRef.current) {
        throw new Error(data.error || 'Não foi possível reconectar a sessão do WhatsApp.');
      }
    }
    await handleRestoreSavedSession();
  }, [handleRestoreSavedSession]);

  const handleSaveConfig = useCallback(async (next: Partial<BotConfig>) => {
    const resp = await fetch('/api/bot/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(next),
    });
    const data = (await resp.json()) as { error?: string; config?: BotConfig };
    if (!resp.ok) {
      throw new Error(data.error || 'Não foi possível salvar as configurações.');
    }
    if (data.config) {
      const updatedConfig = data.config;
      writeLocalConfigCache(updatedConfig);
      setBotState((prev) => ({ ...prev, config: updatedConfig }));
      const currentSaved = savedSessionRef.current;
      if (currentSaved) {
        const nextBundle = { ...currentSaved, config: updatedConfig };
        setSavedSession(nextBundle);
        void writeSavedSessionAsync(nextBundle);
      }
    }
  }, []);

  const handleToggleBotPower = useCallback(async () => {
    setTogglingBotPower(true);
    try {
      await handleSaveConfig({ botPaused: !botPausedRef.current });
    } catch (err) {
      console.warn('Falha ao alternar modo de descanso do bot:', err);
    } finally {
      setTogglingBotPower(false);
    }
  }, [handleSaveConfig]);

  const handleClearLogs = useCallback(async () => {
    const resp = await fetch('/api/logs', { method: 'DELETE' });
    if (resp.ok) {
      await clearSavedMetricsAsync();
      const currentSaved = savedSessionRef.current;
      if (currentSaved) {
        const cleanedSession: SavedLocalSession = {
          ...currentSaved,
          stats: undefined,
          logs: undefined,
          savedAt: new Date().toISOString(),
        };
        setSavedSession(cleanedSession);
        void writeSavedSessionAsync(cleanedSession);
      }
      setBotState((prev) => ({
        ...prev,
        logs: [],
        lastClearedAt: new Date().toISOString(),
        stats: {
          totalStickers: 0,
          totalWithAudio: 0,
          totalWithoutAudio: 0,
          totalErrors: 0,
          avgDurationSec: 0,
        },
      }));
    }
  }, []);

  const handleNavigateWelcome = useCallback(() => setActiveSection('welcome'), []);

  const currentNav = NAV_ITEMS.find((item) => item.id === activeSection) || NAV_ITEMS[0];
  const statusInfo = getStatusInfo(botState);

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col lg:flex-row">
      {/* Desktop Sidebar (256px) */}
      <aside className="hidden lg:flex lg:w-64 lg:shrink-0 lg:flex-col lg:border-r lg:border-slate-200 lg:bg-white">
        <div className="flex h-16 items-center border-b border-slate-200 px-6">
          <span className="font-display text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0">
            Neitan Studio
          </span>
        </div>

        <nav className="flex-1 space-y-1 px-3 py-5" aria-label="Menu principal">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveSection(item.id)}
                className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors whitespace-nowrap cursor-pointer ${
                  isActive
                    ? 'bg-emerald-50 text-emerald-800'
                    : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                }`}
              >
                <Icon
                  className={`h-4 w-4 shrink-0 ${
                    isActive ? 'text-emerald-700' : 'text-slate-400'
                  }`}
                />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="border-t border-slate-200 p-4 space-y-3 text-xs">
          <div className="space-y-2">
            <div className="space-y-1">
              <div className={`flex items-center gap-1.5 font-semibold ${statusInfo.tone}`}>
                {statusInfo.isPaused ? (
                  <Moon className="h-3.5 w-3.5 shrink-0" />
                ) : statusInfo.isOnline ? (
                  <Wifi className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <WifiOff className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>{statusInfo.label}</span>
              </div>
              <p className="font-mono text-slate-500 tabular-nums truncate">{statusInfo.detail}</p>
            </div>

            {botState.status === 'connected' && (
              <button
                type="button"
                onClick={() => void handleToggleBotPower()}
                disabled={togglingBotPower}
                className={`flex w-full items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold transition-colors whitespace-nowrap disabled:opacity-50 cursor-pointer ${
                  botState.config.botPaused
                    ? 'bg-emerald-700 text-white hover:bg-emerald-800'
                    : 'border border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
                }`}
              >
                <Power className="h-3.5 w-3.5 shrink-0" />
                <span>{botState.config.botPaused ? 'Ligar bot' : 'Desligar (descanso)'}</span>
              </button>
            )}
          </div>

          <div className="border-t border-slate-200 pt-3 space-y-1">
            <p className="text-slate-500">Pacote e Autor atuais</p>
            <p className="font-medium text-slate-900 truncate">{botState.config.packName}</p>
            <p className="text-slate-600 truncate">por {botState.config.authorName}</p>
          </div>
        </div>
      </aside>

      {/* Main Content Shell */}
      <div className="flex flex-1 flex-col min-w-0">
        {/* Top Bar Contract: Compact on mobile, 3-zone header on desktop */}
        <header className="flex h-14 lg:h-16 items-center justify-between gap-2 sm:gap-8 border-b border-slate-200 bg-white px-3 sm:px-8">
          <div className="flex items-center gap-2 min-w-0">
            <span className="font-display text-base font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 lg:hidden">
              Neitan Studio
            </span>
            <div className="hidden lg:flex items-center gap-2 text-sm truncate">
              <span className="text-slate-400">Painel do Bot</span>
              <span className="text-slate-300" aria-hidden="true">
                /
              </span>
              <span className="font-semibold text-slate-900 truncate">
                {currentNav.breadcrumb}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-4 shrink-0">
            <div
              className={`inline-flex items-center gap-1.5 text-xs font-semibold tabular-nums whitespace-nowrap ${statusInfo.tone}`}
            >
              {statusInfo.isPaused ? (
                <Moon className="h-3.5 w-3.5 shrink-0" />
              ) : statusInfo.isOnline ? (
                <Wifi className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <WifiOff className="h-3.5 w-3.5 shrink-0" />
              )}
              <span>{statusInfo.label}</span>
              <span className="hidden md:inline font-normal text-slate-400" aria-hidden="true">
                ·
              </span>
              <span className="hidden md:inline font-mono font-normal text-slate-600">
                {statusInfo.detail}
              </span>
            </div>

            {botState.status === 'connected' && (
              <button
                type="button"
                onClick={() => void handleToggleBotPower()}
                disabled={togglingBotPower}
                title={
                  botState.config.botPaused
                    ? 'Ligar respostas do bot sem reconectar WhatsApp'
                    : 'Colocar bot em descanso sem sair do WhatsApp'
                }
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer ${
                  botState.config.botPaused
                    ? 'bg-emerald-700 text-white hover:bg-emerald-800'
                    : 'border border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
                }`}
              >
                <Power className="h-3.5 w-3.5 shrink-0" />
                <span>{botState.config.botPaused ? 'Ligar bot' : 'Desligar'}</span>
              </button>
            )}
          </div>
        </header>

        <main className="flex-1 px-3.5 py-4 pb-24 sm:px-8 sm:py-8 lg:pb-8">
          <div className="mx-auto max-w-6xl space-y-6">
            {activeSection === 'connection' && (
              <ConnectionPanel
                botState={botState}
                savedSession={savedSession}
                onStartQr={handleStartQr}
                onStartPairing={handleStartPairing}
                onDisconnect={handleDisconnect}
                onRestoreSavedSession={handleRestoreSavedSession}
                onReconnect={handleReconnect}
                onSaveConfig={handleSaveConfig}
                onToggleBotPower={handleToggleBotPower}
                togglingBotPower={togglingBotPower}
                onNavigateWelcome={handleNavigateWelcome}
              />
            )}

            <Suspense
              fallback={
                <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
                  Carregando painel...
                </div>
              }
            >
              {activeSection === 'welcome' && (
                <WelcomeSettings
                  config={botState.config}
                  onSaveConfig={handleSaveConfig}
                />
              )}

              {activeSection === 'history' && (
                <HistoryLogs
                  botState={botState}
                  onClearLogs={handleClearLogs}
                />
              )}
            </Suspense>
          </div>
        </main>
      </div>

      {/* Fixed Mobile Bottom Navigation Bar (Thumb Zone) */}
      <nav
        aria-label="Navegação mobile"
        className="fixed bottom-0 left-0 right-0 z-40 grid grid-cols-3 border-t border-slate-200 bg-white/95 backdrop-blur-md pb-[env(safe-area-inset-bottom)] lg:hidden"
      >
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const isActive = activeSection === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setActiveSection(item.id);
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              className={`flex min-h-[58px] flex-col items-center justify-center gap-1 px-1 py-1.5 transition-colors cursor-pointer ${
                isActive ? 'text-emerald-700' : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              <Icon className="h-5 w-5 shrink-0" />
              <span className="text-[10px] font-medium leading-none whitespace-nowrap">
                {item.mobileLabel}
              </span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}
