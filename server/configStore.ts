import fs from 'fs';
import path from 'path';
import type { BotConfig, BotStats, ConversionLogItem } from '../src/types/bot.ts';

function resolveDataDir(): string {
  const envDir = process.env.DATA_DIR?.trim() || process.env.BOT_DATA_DIR?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }
  try {
    if (fs.existsSync('/var/data')) {
      fs.accessSync('/var/data', fs.constants.W_OK);
      return path.join('/var/data', 'figzap');
    }
  } catch {
    // fallback to local ./data when /var/data is absent or read-only
  }
  return path.resolve(process.cwd(), 'data');
}

export const DATA_DIR = resolveDataDir();
const STORE_FILE = path.join(DATA_DIR, 'bot-store.json');
export const PREVIEWS_DIR = path.join(DATA_DIR, 'previews');
export const AUTH_DIR = path.join(DATA_DIR, 'wa-auth');

export const DEFAULT_WELCOME_MESSAGE = [
  'Olá {membro}! Seja bem-vindo(a) ao grupo 👋',
  '',
  'Aqui temos um bot automático de figurinhas. Veja o que cada comando faz:',
  '• !fig - Envie ou responda a uma foto ou GIF para criar uma figurinha normal (sem áudio).',
  '• !som - Envie um vídeo, marque um vídeo no grupo ou cole um link do TikTok, Instagram ou Twitter/X na frente para criar figurinha animada com áudio!',
].join('\n');

export const DEFAULT_BOT_CONFIG: BotConfig = {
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
  welcomeMessage: DEFAULT_WELCOME_MESSAGE,
  botPaused: false,
  autoClearChatsEnabled: true,
};

interface PersistedCounters {
  totalWithAudio: number;
  totalWithoutAudio: number;
  totalErrors: number;
}

interface PersistedStore {
  config: BotConfig;
  logs: ConversionLogItem[];
  counters: PersistedCounters;
  lastClearedAt?: string | null;
}

function ensureDirs(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(PREVIEWS_DIR)) {
    fs.mkdirSync(PREVIEWS_DIR, { recursive: true });
  }
  if (!fs.existsSync(AUTH_DIR)) {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
  }
}

const MAX_RETAINED_LOGS = 60;

class ConfigStore {
  private data: PersistedStore;
  private saveTimer: NodeJS.Timeout | null = null;
  private saveInFlight: Promise<void> | null = null;
  private saveQueued = false;
  private dirty = false;

  private storeRevision = 0;

  constructor() {
    ensureDirs();
    this.data = this.load();
  }

  private isWelcomeLog(command?: string): boolean {
    return typeof command === 'string' && command.startsWith('Boas-vindas');
  }

  private deriveCountersFromLogs(logs: ConversionLogItem[]): PersistedCounters {
    const stickerSuccesses = logs.filter(
      (item) => item.status === 'success' && !this.isWelcomeLog(item.command),
    );
    return {
      totalWithAudio: stickerSuccesses.filter((item) => item.hasAudio).length,
      totalWithoutAudio: stickerSuccesses.filter((item) => !item.hasAudio).length,
      totalErrors: logs.filter((item) => item.status === 'error').length,
    };
  }

  private load(): PersistedStore {
    try {
      if (fs.existsSync(STORE_FILE)) {
        const raw = fs.readFileSync(STORE_FILE, 'utf-8');
        const parsed = JSON.parse(raw) as Partial<PersistedStore>;
        const loadedCfg = {
          ...DEFAULT_BOT_CONFIG,
          ...(parsed.config || {}),
          autoDownloadSocialLinks: false,
          botPaused: Boolean((parsed.config as Partial<BotConfig> | undefined)?.botPaused),
          autoClearChatsEnabled:
            typeof (parsed.config as Partial<BotConfig> | undefined)?.autoClearChatsEnabled === 'boolean'
              ? Boolean((parsed.config as Partial<BotConfig> | undefined)?.autoClearChatsEnabled)
              : true,
        };
        // Upgrade untouched legacy defaults from initial setup
        if (loadedCfg.cmdStickerAudio === 'fig' && loadedCfg.cmdStickerOnly === 'sofig') {
          loadedCfg.prefix = '/';
          loadedCfg.cmdStickerAudio = 'som';
          loadedCfg.cmdStickerOnly = 'fig';
        }
        if (loadedCfg.packName === 'FigZap Studio') {
          loadedCfg.packName = 'Criado por Neitan';
        }
        if (loadedCfg.authorName === 'Bot Figurinhas') {
          loadedCfg.authorName = 'natansoarex';
        }
        const logs = Array.isArray(parsed.logs) ? parsed.logs.slice(0, MAX_RETAINED_LOGS) : [];
        const derived = this.deriveCountersFromLogs(logs);
        const counters: PersistedCounters = {
          totalWithAudio:
            typeof parsed.counters?.totalWithAudio === 'number'
              ? parsed.counters.totalWithAudio
              : derived.totalWithAudio,
          totalWithoutAudio:
            typeof parsed.counters?.totalWithoutAudio === 'number'
              ? parsed.counters.totalWithoutAudio
              : derived.totalWithoutAudio,
          totalErrors:
            typeof parsed.counters?.totalErrors === 'number'
              ? parsed.counters.totalErrors
              : derived.totalErrors,
        };
        return {
          config: loadedCfg,
          logs,
          counters,
          lastClearedAt: typeof parsed.lastClearedAt === 'string' ? parsed.lastClearedAt : null,
        };
      }
    } catch {
      // fallback to defaults if store file is malformed
    }
    return {
      config: { ...DEFAULT_BOT_CONFIG },
      logs: [],
      counters: { totalWithAudio: 0, totalWithoutAudio: 0, totalErrors: 0 },
      lastClearedAt: null,
    };
  }

  private saveSync(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.storeRevision += 1;
    this.saveQueued = false;
    this.dirty = false;
    ensureDirs();
    const tmpFile = `${STORE_FILE}.${process.pid}.sync.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(this.data), 'utf-8');
    fs.renameSync(tmpFile, STORE_FILE);
  }

  private scheduleAsyncSave(delayMs = 250): void {
    this.storeRevision += 1;
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.runAsyncSaveLoop();
    }, delayMs);
    this.saveTimer.unref?.();
  }

  private async runAsyncSaveLoop(): Promise<void> {
    if (this.saveInFlight) {
      this.saveQueued = true;
      return this.saveInFlight;
    }

    this.saveInFlight = (async () => {
      do {
        this.saveQueued = false;
        this.dirty = false;
        const capturedRevision = this.storeRevision;
        const serialized = JSON.stringify(this.data);
        try {
          ensureDirs();
          const tmpFile = `${STORE_FILE}.${process.pid}.async.tmp`;
          await fs.promises.writeFile(tmpFile, serialized, 'utf-8');
          if (capturedRevision === this.storeRevision) {
            await fs.promises.rename(tmpFile, STORE_FILE);
          } else {
            await fs.promises.unlink(tmpFile).catch(() => {});
          }
        } catch (err) {
          console.error('[FigZap] Falha ao salvar store em disco:', err);
        }
      } while (this.saveQueued || this.dirty);
    })().finally(() => {
      this.saveInFlight = null;
    });

    return this.saveInFlight;
  }

  public flushSync(): void {
    if (!this.dirty && !this.saveTimer) return;
    this.saveSync();
  }

  getConfig(): BotConfig {
    return { ...this.data.config };
  }

  updateConfig(partial: Partial<BotConfig>): BotConfig {
    const nextMax =
      typeof partial.maxDurationSec === 'number'
        ? Math.min(10, Math.max(2, Math.round(partial.maxDurationSec)))
        : this.data.config.maxDurationSec;

    this.data.config = {
      ...this.data.config,
      ...partial,
      prefix: (partial.prefix ?? this.data.config.prefix).trim().slice(0, 3) || '!',
      cmdStickerAudio:
        (partial.cmdStickerAudio ?? this.data.config.cmdStickerAudio).trim().toLowerCase() || 'som',
      cmdStickerOnly:
        (partial.cmdStickerOnly ?? this.data.config.cmdStickerOnly).trim().toLowerCase() || 'fig',
      cmdAudioOnly:
        (partial.cmdAudioOnly ?? this.data.config.cmdAudioOnly).trim().toLowerCase() || 'audio',
      cmdHelp: (partial.cmdHelp ?? this.data.config.cmdHelp).trim().toLowerCase() || 'menu',
      packName: (partial.packName ?? this.data.config.packName).trim().slice(0, 40) || 'Criado por Neitan',
      authorName:
        (partial.authorName ?? this.data.config.authorName).trim().slice(0, 40) || 'natansoarex',
      maxDurationSec: nextMax,
      autoDownloadSocialLinks: false,
      welcomeMessage:
        (partial.welcomeMessage ?? this.data.config.welcomeMessage).trim().slice(0, 1500) ||
        DEFAULT_WELCOME_MESSAGE,
      botPaused:
        typeof partial.botPaused === 'boolean'
          ? partial.botPaused
          : Boolean(this.data.config.botPaused),
      autoClearChatsEnabled:
        typeof partial.autoClearChatsEnabled === 'boolean'
          ? partial.autoClearChatsEnabled
          : Boolean(this.data.config.autoClearChatsEnabled ?? true),
    };
    this.scheduleAsyncSave(150);
    return this.getConfig();
  }

  getLogs(): ConversionLogItem[] {
    return [...this.data.logs];
  }

  addLog(entry: ConversionLogItem): ConversionLogItem[] {
    this.data.logs = [entry, ...this.data.logs].slice(0, MAX_RETAINED_LOGS);
    if (!this.isWelcomeLog(entry.command)) {
      if (entry.status === 'success') {
        if (entry.hasAudio) {
          this.data.counters.totalWithAudio += 1;
        } else {
          this.data.counters.totalWithoutAudio += 1;
        }
      } else if (entry.status === 'error') {
        this.data.counters.totalErrors += 1;
      }
    }
    this.scheduleAsyncSave(350);
    return this.getLogs();
  }

  clearLogs(): void {
    this.data.logs = [];
    this.data.counters = { totalWithAudio: 0, totalWithoutAudio: 0, totalErrors: 0 };
    this.data.lastClearedAt = new Date().toISOString();
    this.saveSync();
  }

  getLastClearedAt(): string | null {
    return this.data.lastClearedAt ?? null;
  }

  hasAnyMetrics(): boolean {
    const { totalWithAudio, totalWithoutAudio, totalErrors } = this.data.counters;
    return totalWithAudio + totalWithoutAudio + totalErrors + this.data.logs.length > 0;
  }

  restoreMetricsBackup(payload: {
    stats?: Partial<BotStats>;
    logs?: ConversionLogItem[];
    savedAt?: string;
  }): { restored: boolean; cleared?: boolean } {
    if (
      this.data.lastClearedAt &&
      (!payload.savedAt || payload.savedAt <= this.data.lastClearedAt)
    ) {
      return { restored: false, cleared: true };
    }

    const incomingLogs = Array.isArray(payload.logs)
      ? payload.logs
          .filter(
            (item): item is ConversionLogItem =>
              Boolean(item) &&
              typeof item === 'object' &&
              typeof item.id === 'string' &&
              typeof item.timestamp === 'string' &&
              typeof item.command === 'string' &&
              (item.status === 'success' || item.status === 'error'),
          )
          .slice(0, MAX_RETAINED_LOGS)
      : [];

    const stickerLogs = incomingLogs.filter(
      (item) => item.status === 'success' && !this.isWelcomeLog(item.command),
    );
    const derivedWithAudio = stickerLogs.filter((item) => item.hasAudio).length;
    const derivedWithoutAudio = stickerLogs.filter((item) => !item.hasAudio).length;
    const derivedErrors = incomingLogs.filter((item) => item.status === 'error').length;

    const toNonNegInt = (val: unknown, fallback: number): number =>
      typeof val === 'number' && Number.isFinite(val) && val >= 0 ? Math.floor(val) : fallback;

    const incomingCounters: PersistedCounters = {
      totalWithAudio: Math.max(toNonNegInt(payload.stats?.totalWithAudio, derivedWithAudio), derivedWithAudio),
      totalWithoutAudio: Math.max(
        toNonNegInt(payload.stats?.totalWithoutAudio, derivedWithoutAudio),
        derivedWithoutAudio,
      ),
      totalErrors: Math.max(toNonNegInt(payload.stats?.totalErrors, derivedErrors), derivedErrors),
    };

    const incomingScore =
      incomingCounters.totalWithAudio +
      incomingCounters.totalWithoutAudio +
      incomingCounters.totalErrors +
      incomingLogs.length;

    const serverScore =
      this.data.counters.totalWithAudio +
      this.data.counters.totalWithoutAudio +
      this.data.counters.totalErrors +
      this.data.logs.length;

    if (incomingScore === 0 || serverScore >= incomingScore) {
      return { restored: false };
    }

    if (serverScore === 0) {
      this.data.counters = incomingCounters;
      this.data.logs = incomingLogs;
    } else {
      const mergedById = new Map<string, ConversionLogItem>();
      for (const item of [...this.data.logs, ...incomingLogs]) {
        if (!mergedById.has(item.id)) {
          mergedById.set(item.id, item);
        }
      }
      this.data.logs = Array.from(mergedById.values())
        .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
        .slice(0, MAX_RETAINED_LOGS);
      this.data.counters = {
        totalWithAudio: Math.max(this.data.counters.totalWithAudio, incomingCounters.totalWithAudio),
        totalWithoutAudio: Math.max(
          this.data.counters.totalWithoutAudio,
          incomingCounters.totalWithoutAudio,
        ),
        totalErrors: Math.max(this.data.counters.totalErrors, incomingCounters.totalErrors),
      };
    }

    this.scheduleAsyncSave(150);
    return { restored: true };
  }

  getStats(): BotStats {
    const logs = this.data.logs;
    const stickerSuccesses = logs.filter(
      (item) => item.status === 'success' && !this.isWelcomeLog(item.command),
    );
    const { totalWithAudio, totalWithoutAudio, totalErrors } = this.data.counters;
    const videoDurations = stickerSuccesses
      .filter((item) => item.mediaType === 'video' && item.durationSec > 0)
      .map((item) => item.durationSec);
    const avgDurationSec =
      videoDurations.length > 0
        ? Number((videoDurations.reduce((acc, v) => acc + v, 0) / videoDurations.length).toFixed(1))
        : 0;

    return {
      totalStickers: totalWithAudio + totalWithoutAudio,
      totalWithAudio,
      totalWithoutAudio,
      totalErrors,
      avgDurationSec,
    };
  }
}

export const configStore = new ConfigStore();
