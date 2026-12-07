import { jidNormalizedUser, type ChatModification, type MinimalMessage, type WAMessage, type proto } from '@whiskeysockets/baileys';

export const AUTO_CLEAR_INTERVAL_MS = 10 * 60 * 1000;
export const AUTO_CLEAR_RETRY_MS = 60 * 1000;
export const AUTO_CLEAR_AFTER_QUEUE_DELAY_MS = 1_500;

export type ChatClearAnchor =
  | {
      kind: 'message';
      jid: string;
      message: MinimalMessage;
      timestampSec: number;
      updatedAtMs: number;
    }
  | {
      kind: 'timestamp';
      jid: string;
      timestampSec: number;
      updatedAtMs: number;
    };

export interface AutoClearRunResult {
  completed: boolean;
  abortedByOrder: boolean;
  clearedChats: number;
  failedChats: number;
  prunedCacheEntries: number;
  removedTempFiles: number;
  waSyncSkippedNoKey?: boolean;
}

export interface AutoClearSchedulerOptions {
  intervalMs?: number;
  retryMs?: number;
  afterQueueDelayMs?: number;
  isEnabled: () => boolean;
  canRunNow: () => boolean;
  hasPendingOrders: () => boolean;
  executeCleanup: (reason: 'interval' | 'retry' | 'after_queue' | 'manual') => Promise<AutoClearRunResult>;
  onStateChange?: () => void;
}

export interface AutoClearSchedulerSnapshot {
  enabled: boolean;
  pendingAfterQueue: boolean;
  inFlight: boolean;
  lastClearedAt: string | null;
  lastClearedCount: number;
  nextCheckAt: string | null;
}

export function normalizeJidForChatClear(jid?: string | null): string {
  if (!jid || typeof jid !== 'string') return '';
  const trimmed = jid.trim();
  if (!trimmed) return '';
  try {
    return jidNormalizedUser(trimmed) || trimmed;
  } catch {
    return trimmed;
  }
}

export function isEligibleChatJidForClear(jid?: string | null): jid is string {
  if (!jid) return false;
  return (
    jid !== 'status@broadcast' &&
    !jid.endsWith('@broadcast') &&
    !jid.endsWith('@newsletter')
  );
}

export function parseTimestampToUnixSeconds(val: unknown): number {
  let num = 0;
  if (typeof val === 'number') {
    num = val;
  } else if (typeof val === 'string') {
    num = Number(val) || 0;
  } else if (val && typeof val === 'object' && 'toNumber' in val) {
    try {
      num = Number((val as { toNumber: () => number }).toNumber()) || 0;
    } catch {
      num = 0;
    }
  }
  if (!Number.isFinite(num) || num <= 0) return 0;
  if (num > 1e12) {
    return Math.floor(num / 1000);
  }
  return Math.floor(num);
}

export function extractChatClearAnchorFromMessage(
  msg: Partial<WAMessage> | proto.IWebMessageInfo | null | undefined,
): ChatClearAnchor | null {
  const rawJid = msg?.key?.remoteJid;
  const jid = normalizeJidForChatClear(rawJid);
  if (!isEligibleChatJidForClear(jid)) return null;

  // Skip protocol sync notifications so internal sync stanzas never become chat anchors
  const protoType = msg?.message?.protocolMessage?.type;
  if (
    protoType !== undefined &&
    protoType !== null &&
    (protoType === 5 /* HISTORY_SYNC_NOTIFICATION */ ||
      protoType === 6 /* APP_STATE_SYNC_KEY_SHARE */ ||
      protoType === 8 /* INITIAL_SECURITY_NOTIFICATION_SETTING_SYNC */)
  ) {
    return null;
  }

  const timestampSec = parseTimestampToUnixSeconds(msg?.messageTimestamp);
  if (timestampSec <= 0) return null;

  const id = typeof msg?.key?.id === 'string' ? msg.key.id.trim() : '';
  const fromMe = Boolean(msg?.key?.fromMe);
  const rawParticipant =
    msg?.key?.participant ||
    (msg as { participant?: string | null } | null | undefined)?.participant ||
    undefined;
  const participant = rawParticipant ? normalizeJidForChatClear(rawParticipant) : undefined;
  const isGroup = jid.endsWith('@g.us');

  if (!id || (isGroup && !fromMe && !participant)) {
    return {
      kind: 'timestamp',
      jid,
      timestampSec,
      updatedAtMs: Date.now(),
    };
  }

  return {
    kind: 'message',
    jid,
    timestampSec,
    updatedAtMs: Date.now(),
    message: {
      key: {
        id,
        remoteJid: jid,
        fromMe,
        ...(participant ? { participant } : {}),
      },
      messageTimestamp: timestampSec,
    },
  };
}

export function buildClearChatModification(anchor: ChatClearAnchor): ChatModification {
  if (anchor.kind === 'message') {
    // Pass a fresh defensive copy because Baileys' getMessageRange normalizes participant in place
    const clonedMessage: MinimalMessage = {
      key: {
        id: anchor.message.key.id,
        remoteJid: anchor.message.key.remoteJid,
        fromMe: anchor.message.key.fromMe,
        ...(anchor.message.key.participant ? { participant: anchor.message.key.participant } : {}),
      },
      messageTimestamp: anchor.message.messageTimestamp,
    };
    return {
      clear: true,
      lastMessages: [clonedMessage],
    };
  }

  return {
    clear: true,
    lastMessages: {
      lastMessageTimestamp: anchor.timestampSec,
    },
  };
}

export class AutoClearScheduler {
  private readonly intervalMs: number;
  private readonly retryMs: number;
  private readonly afterQueueDelayMs: number;
  private readonly isEnabled: () => boolean;
  private readonly canRunNow: () => boolean;
  private readonly hasPendingOrders: () => boolean;
  private readonly executeCleanup: (
    reason: 'interval' | 'retry' | 'after_queue' | 'manual',
  ) => Promise<AutoClearRunResult>;
  private readonly onStateChange?: () => void;

  private active = false;
  private mainTimer: NodeJS.Timeout | null = null;
  private fastTimer: NodeJS.Timeout | null = null;
  private pendingAfterQueue = false;
  private inFlight = false;
  private nextCheckAtMs: number | null = null;
  private lastClearedAt: string | null = null;
  private lastClearedCount = 0;

  constructor(options: AutoClearSchedulerOptions) {
    this.intervalMs = options.intervalMs ?? AUTO_CLEAR_INTERVAL_MS;
    this.retryMs = options.retryMs ?? AUTO_CLEAR_RETRY_MS;
    this.afterQueueDelayMs = options.afterQueueDelayMs ?? AUTO_CLEAR_AFTER_QUEUE_DELAY_MS;
    this.isEnabled = options.isEnabled;
    this.canRunNow = options.canRunNow;
    this.hasPendingOrders = options.hasPendingOrders;
    this.executeCleanup = options.executeCleanup;
    this.onStateChange = options.onStateChange;
  }

  getSnapshot(): AutoClearSchedulerSnapshot {
    return {
      enabled: this.isEnabled(),
      pendingAfterQueue: this.pendingAfterQueue,
      inFlight: this.inFlight,
      lastClearedAt: this.lastClearedAt,
      lastClearedCount: this.lastClearedCount,
      nextCheckAt: this.nextCheckAtMs ? new Date(this.nextCheckAtMs).toISOString() : null,
    };
  }

  start(): void {
    this.clearTimers();
    this.active = true;
    this.pendingAfterQueue = false;
    if (!this.isEnabled() || !this.canRunNow()) {
      this.onStateChange?.();
      return;
    }
    this.scheduleMainTimer(this.intervalMs, 'interval');
    this.onStateChange?.();
  }

  stop(): void {
    this.active = false;
    this.pendingAfterQueue = false;
    this.clearTimers();
    this.onStateChange?.();
  }

  syncWithConfig(): void {
    if (!this.isEnabled() || !this.canRunNow()) {
      this.pendingAfterQueue = false;
      this.clearTimers();
      this.onStateChange?.();
      return;
    }
    if (!this.active || (!this.mainTimer && !this.fastTimer && !this.inFlight)) {
      this.active = true;
      this.scheduleMainTimer(this.pendingAfterQueue ? this.retryMs : this.intervalMs, this.pendingAfterQueue ? 'retry' : 'interval');
      this.onStateChange?.();
    }
  }

  onNewOrderArrived(): void {
    if (!this.active || !this.isEnabled()) return;
    if (this.fastTimer) {
      clearTimeout(this.fastTimer);
      this.fastTimer = null;
      if (this.pendingAfterQueue && !this.mainTimer) {
        this.scheduleMainTimer(this.retryMs, 'retry');
      }
      this.onStateChange?.();
    }
  }

  onQueueEmpty(): void {
    if (!this.active || !this.isEnabled() || !this.canRunNow()) return;
    if (!this.pendingAfterQueue || this.inFlight) return;
    if (this.hasPendingOrders()) return;

    if (this.mainTimer) {
      clearTimeout(this.mainTimer);
      this.mainTimer = null;
    }
    if (this.fastTimer) {
      clearTimeout(this.fastTimer);
      this.fastTimer = null;
    }

    const delay = Math.max(0, this.afterQueueDelayMs);
    this.nextCheckAtMs = Date.now() + delay;
    this.fastTimer = setTimeout(() => {
      this.fastTimer = null;
      void this.runCycle('after_queue');
    }, delay);
    this.fastTimer.unref?.();
    this.onStateChange?.();
  }

  async triggerNow(): Promise<{ deferred: boolean; result?: AutoClearRunResult }> {
    if (!this.canRunNow()) {
      throw new Error('Conecte o WhatsApp antes de limpar as conversas.');
    }
    if (this.hasPendingOrders()) {
      this.active = true;
      this.pendingAfterQueue = true;
      if (!this.mainTimer && this.isEnabled()) {
        this.scheduleMainTimer(this.retryMs, 'retry');
      }
      this.onStateChange?.();
      return { deferred: true };
    }
    const result = await this.runCycle('manual');
    return { deferred: result.abortedByOrder, result };
  }

  private clearTimers(): void {
    if (this.mainTimer) {
      clearTimeout(this.mainTimer);
      this.mainTimer = null;
    }
    if (this.fastTimer) {
      clearTimeout(this.fastTimer);
      this.fastTimer = null;
    }
    this.nextCheckAtMs = null;
  }

  private scheduleMainTimer(delayMs: number, reason: 'interval' | 'retry'): void {
    if (this.mainTimer) {
      clearTimeout(this.mainTimer);
      this.mainTimer = null;
    }
    this.nextCheckAtMs = Date.now() + delayMs;
    this.mainTimer = setTimeout(() => {
      this.mainTimer = null;
      void this.runCycle(reason);
    }, delayMs);
    this.mainTimer.unref?.();
  }

  private async runCycle(reason: 'interval' | 'retry' | 'after_queue' | 'manual'): Promise<AutoClearRunResult> {
    if (!this.canRunNow() || (reason !== 'manual' && (!this.active || !this.isEnabled()))) {
      this.nextCheckAtMs = null;
      this.onStateChange?.();
      return {
        completed: false,
        abortedByOrder: false,
        clearedChats: 0,
        failedChats: 0,
        prunedCacheEntries: 0,
        removedTempFiles: 0,
      };
    }

    if (this.inFlight) {
      return {
        completed: false,
        abortedByOrder: false,
        clearedChats: 0,
        failedChats: 0,
        prunedCacheEntries: 0,
        removedTempFiles: 0,
      };
    }

    if (this.hasPendingOrders()) {
      this.pendingAfterQueue = true;
      if (this.active && this.isEnabled()) {
        this.scheduleMainTimer(this.retryMs, 'retry');
      }
      this.onStateChange?.();
      return {
        completed: false,
        abortedByOrder: true,
        clearedChats: 0,
        failedChats: 0,
        prunedCacheEntries: 0,
        removedTempFiles: 0,
      };
    }

    this.inFlight = true;
    this.nextCheckAtMs = null;
    this.onStateChange?.();

    let result: AutoClearRunResult = {
      completed: false,
      abortedByOrder: false,
      clearedChats: 0,
      failedChats: 0,
      prunedCacheEntries: 0,
      removedTempFiles: 0,
    };

    try {
      result = await this.executeCleanup(reason);
      if (result.abortedByOrder || this.hasPendingOrders()) {
        this.pendingAfterQueue = true;
        if (this.active && this.isEnabled() && this.canRunNow()) {
          this.scheduleMainTimer(this.retryMs, 'retry');
        }
      } else {
        this.pendingAfterQueue = false;
        this.lastClearedAt = new Date().toISOString();
        this.lastClearedCount = result.clearedChats;
        if (this.active && this.isEnabled() && this.canRunNow()) {
          this.scheduleMainTimer(this.intervalMs, 'interval');
        }
      }
    } catch {
      this.pendingAfterQueue = false;
      if (this.active && this.isEnabled() && this.canRunNow()) {
        this.scheduleMainTimer(this.intervalMs, 'interval');
      }
    } finally {
      this.inFlight = false;
      this.onStateChange?.();
    }

    return result;
  }
}
