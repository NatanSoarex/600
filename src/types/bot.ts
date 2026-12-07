export type ConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'qr_ready'
  | 'pairing_ready'
  | 'connected'
  | 'error';

export type MediaPlatform = 'whatsapp' | 'instagram' | 'twitter' | 'tiktok' | 'studio';

export interface BotConfig {
  prefix: string;
  cmdStickerAudio: string;
  cmdStickerOnly: string;
  cmdAudioOnly: string;
  cmdHelp: string;
  packName: string;
  authorName: string;
  maxDurationSec: number;
  cropSquare: boolean;
  alwaysSendAudioWithVideoSticker: boolean;
  strictAudioProtection: boolean;
  respondOwnMessages: boolean;
  respondInGroups: boolean;
  respondInPrivate: boolean;
  autoDownloadSocialLinks: boolean;
  welcomeEnabled: boolean;
  welcomeMessage: string;
  botPaused: boolean;
  autoClearChatsEnabled: boolean;
}

export interface BotAutoClearStatus {
  enabled: boolean;
  pendingAfterQueue: boolean;
  inFlight: boolean;
  trackedChatsCount: number;
  lastClearedAt: string | null;
  lastClearedCount: number;
  nextCheckAt: string | null;
}

export interface ConversionLogItem {
  id: string;
  timestamp: string;
  source: 'whatsapp' | 'studio';
  platform?: MediaPlatform;
  sender: string;
  command: string;
  mediaType: 'video' | 'image';
  durationSec: number;
  hasAudio: boolean;
  webpSizeKb: number;
  audioSizeKb: number;
  status: 'success' | 'error';
  errorMessage?: string;
  previewId?: string;
}

export interface BotStats {
  totalStickers: number;
  totalWithAudio: number;
  totalWithoutAudio: number;
  totalErrors: number;
  avgDurationSec: number;
}

export interface QueueItemSummary {
  position: number;
  sender: string;
  command: string;
  status: 'processing' | 'waiting';
}

export interface BotQueueStatus {
  activeCount: number;
  waitingCount: number;
  totalCount: number;
  maxSize: number;
  items: QueueItemSummary[];
}

export interface BotDiagnosticEvent {
  id: string;
  timestamp: string;
  level: 'error' | 'warn' | 'info';
  category: 'connection' | 'decrypt' | 'send' | 'whatsapp' | 'system';
  message: string;
  detail?: string;
}

export interface BotConnectionHealth {
  lastConnectedAt: string | null;
  lastPingOkAt: string | null;
  lastActivityAt: string | null;
  reconnectAttempts: number;
  consecutiveCiphertextErrors: number;
}

export interface BotStateSnapshot {
  status: ConnectionStatus;
  qrDataUrl: string | null;
  pairingCode: string | null;
  pairingPhone: string | null;
  connectedPhone: string | null;
  connectedName: string | null;
  lastError: string | null;
  hasDiskSession?: boolean;
  authSyncVersion?: number;
  pauseAutoRestore?: boolean;
  sessionInvalidated?: boolean;
  lastClearedAt?: string | null;
  config: BotConfig;
  logs: ConversionLogItem[];
  stats: BotStats;
  queue?: BotQueueStatus;
  autoClearStatus?: BotAutoClearStatus;
  diagnostics?: BotDiagnosticEvent[];
  connectionHealth?: BotConnectionHealth;
}

export interface StudioConvertResponse {
  previewId: string;
  webpUrl: string;
  oggUrl: string | null;
  mp3Url: string | null;
  mediaType: 'video' | 'image';
  platform: MediaPlatform;
  packName: string;
  authorName: string;
  durationSec: number;
  hasAudio: boolean;
  audioVerified?: boolean;
  webpSizeKb: number;
  audioSizeKb: number;
  sourceTitle?: string;
}

export interface SelfTestResponse {
  ok: boolean;
  elapsedMs: number;
  durationSec: number;
  webpSizeKb: number;
  audioSizeKb: number;
  hasAudio: boolean;
  exifVerified: boolean;
  packName: string;
  authorName: string;
  webpUrl: string;
  mp3Url: string | null;
  oggUrl: string | null;
  previewId: string;
}
