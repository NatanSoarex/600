import makeWASocket, {
  Browsers,
  DEFAULT_ORIGIN,
  DisconnectReason,
  MEDIA_PATH_MAP,
  S_WHATSAPP_NET,
  downloadMediaMessage,
  encodeBase64EncodedStringForUpload,
  fetchLatestWaWebVersion,
  generateMessageIDV2,
  generateWAMessageFromContent,
  getBinaryNodeChild,
  getBinaryNodeChildren,
  getContentType,
  isHostedLidUser,
  isHostedPnUser,
  isLidUser,
  isPnUser,
  jidDecode,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  prepareWAMessageMedia,
  useMultiFileAuthState,
  type GroupMetadata,
  type MediaConnInfo,
  type MediaType,
  type PossiblyExtendedCacheStore,
  type WAMediaUploadFunction,
  proto,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import crypto from 'crypto';
import { EventEmitter } from 'events';
import fs from 'fs';
import https from 'https';
import os from 'os';
import path from 'path';
import pino from 'pino';
import QRCode from 'qrcode';
import type {
  BotConnectionHealth,
  BotDiagnosticEvent,
  BotQueueStatus,
  BotStateSnapshot,
  ConnectionStatus,
  ConversionLogItem,
  QueueItemSummary,
} from '../src/types/bot.ts';
import {
  AutoClearScheduler,
  buildClearChatModification,
  extractChatClearAnchorFromMessage,
  isEligibleChatJidForClear,
  normalizeJidForChatClear,
  parseTimestampToUnixSeconds,
  type AutoClearRunResult,
  type ChatClearAnchor,
} from './chatAutoCleaner.ts';
import { AUTH_DIR, DATA_DIR, PREVIEWS_DIR, configStore } from './configStore.ts';
import { wrapFastMultiFileAuthState, type WrappedMultiFileAuth } from './fastAuthStore.ts';
import {
  computeOggWaveform,
  extractAudioOnly,
  imageToWebpSticker,
  videoToStickerAndAudio,
} from './mediaPipeline.ts';
import {
  detectSocialPlatform,
  downloadFromSocialUrl,
  extractUrlFromText,
  type SocialPlatform,
} from './socialDownloader.ts';
import {
  buildSoundStickerWrapper,
  createStreamingSidecar,
  getEmbeddedStickerAudio,
  installSoundStickerProtoPatch,
  registerPendingSoundSticker,
  SOUND_STICKER_WRAPPER,
  type MarkedSoundMessage,
} from './soundStickerPatch.ts';

installSoundStickerProtoPatch();

let onBaileysLogLine: ((levelNum: number, parsed: Record<string, unknown>) => void) | null = null;
let onLibsignalDiagnostic:
  | ((level: 'error' | 'warn', message: string, detail?: string) => void)
  | null = null;

let libsignalConsolePatched = false;
function installLibsignalConsoleFilter(): void {
  if (libsignalConsolePatched) return;
  libsignalConsolePatched = true;

  const origInfo = console.info.bind(console);
  const origWarn = console.warn.bind(console);
  const origError = console.error.bind(console);

  const isNoisySignalDump = (first: string): boolean =>
    first.startsWith('Closing session:') ||
    first.startsWith('Opening session:') ||
    first.startsWith('Removing old closed session:') ||
    first.startsWith('Migrating session to:') ||
    first.startsWith('Session already closed') ||
    first.startsWith('Session already open') ||
    first.startsWith('Closing open session in favor of incoming prekey bundle') ||
    first.startsWith('Decrypted message with closed session.');

  console.info = (...args: unknown[]) => {
    const first = typeof args[0] === 'string' ? args[0] : '';
    if (first && isNoisySignalDump(first)) return;
    origInfo(...args);
  };

  console.warn = (...args: unknown[]) => {
    const first = typeof args[0] === 'string' ? args[0] : '';
    if (first && isNoisySignalDump(first)) return;
    origWarn(...args);
  };

  console.error = (...args: unknown[]) => {
    const first = typeof args[0] === 'string' ? args[0] : '';
    if (first.startsWith('Failed to decrypt message with any known session')) {
      origWarn('[FigZap Signal] Mensagem sem sessão Signal válida; reenvio automático solicitado.');
      return;
    }
    if (first.startsWith('Session error:')) {
      const summary = first.split('\n')[0].trim().slice(0, 180);
      origWarn(`[FigZap Signal] ${summary}`);
      return;
    }
    if (first.startsWith('V1 session storage migration error')) {
      onLibsignalDiagnostic?.('error', 'Erro na migração de sessão Signal v1.', first);
    }
    origError(...args);
  };
}

installLibsignalConsoleFilter();

const baileysLogStream = {
  write(chunk: string): void {
    try {
      const parsed = JSON.parse(chunk) as Record<string, unknown>;
      const levelNum = Number(parsed.level || 30);
      if (levelNum >= 50) {
        process.stderr.write(chunk);
      } else {
        process.stdout.write(chunk);
      }
      onBaileysLogLine?.(levelNum, parsed);
    } catch {
      process.stdout.write(chunk);
    }
  },
};

const logger = pino({ level: 'warn' }, baileysLogStream);
const WA_UPLOAD_HTTPS_AGENT = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxSockets: 24,
  maxFreeSockets: 8,
  family: 4,
});
const WA_WS_HTTPS_AGENT = new https.Agent({ keepAlive: false, family: 4 });
const WA_SOCKET_HTTPS_AGENT = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxSockets: 24,
  maxFreeSockets: 8,
  family: 4,
});
const IS_LOW_HARDWARE =
  os.totalmem() <= 1536 * 1024 * 1024 ||
  os.cpus().length <= 1;
const IS_LOW_RESOURCE =
  Boolean(process.env.RENDER) ||
  IS_LOW_HARDWARE;
const MAX_QUEUE_SIZE = IS_LOW_RESOURCE ? 20 : 30;
const MAX_PER_USER_QUEUE = 4;
const MAX_CONCURRENT_WORKERS = IS_LOW_HARDWARE ? 3 : 5;
const WORKER_JOB_TIMEOUT_MS = 180_000;
const SEND_MESSAGE_TIMEOUT_MS = 75_000;
const MEDIA_PREPARE_TIMEOUT_MS = 65_000;
const MAX_WA_MEDIA_BYTES = IS_LOW_RESOURCE ? 35 * 1024 * 1024 : 50 * 1024 * 1024;
const MAX_DIAGNOSTICS_LOG = 25;

export function shouldSyncFigZapHistoryMessage(
  syncType: proto.HistorySync.HistorySyncType | number | null | undefined,
): boolean {
  // Enable lightweight bootstrap/pushname/non-blocking sync so Baileys v7 populates LID-PN mappings
  // and tcTokens without triggering RECENT AwaitingInitialSync (ev.buffer) stalls or full history downloads.
  return (
    syncType === proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP ||
    syncType === proto.HistorySync.HistorySyncType.PUSH_NAME ||
    syncType === proto.HistorySync.HistorySyncType.NON_BLOCKING_DATA
  );
}

export interface RelayAckGuardResult {
  confirmedViaAck: boolean;
  slowPostAckCommit: boolean;
}

export async function relayWithAckAndTimeout(
  sock: Pick<WASocket, 'relayMessage' | 'ws'>,
  jid: string,
  content: proto.IMessage,
  messageId: string,
  timeoutMs: number,
  timeoutErrorMessage: string,
  onSlowCommitWarn?: () => void,
  useCachedGroupMetadata = true,
): Promise<RelayAckGuardResult> {
  const wsEmitter = (sock as unknown as {
    ws?: {
      on?: (event: string, fn: (node: { attrs?: Record<string, string> }) => void) => void;
      off?: (event: string, fn: (node: { attrs?: Record<string, string> }) => void) => void;
    };
  }).ws;

  let serverAcked = false;
  let ackError: string | undefined;

  const onTagAck = (node: { attrs?: Record<string, string> }) => {
    if (node?.attrs?.error) {
      ackError = node.attrs.error;
    } else {
      serverAcked = true;
    }
  };
  const onCbAck = (node: { attrs?: Record<string, string> }) => {
    if (node?.attrs?.id === messageId) {
      if (node.attrs?.error) {
        ackError = node.attrs.error;
      } else {
        serverAcked = true;
      }
    }
  };

  wsEmitter?.on?.(`TAG:${messageId}`, onTagAck);
  wsEmitter?.on?.('CB:ack,class:message', onCbAck);

  let timer: NodeJS.Timeout | null = null;
  let timedOut = false;

  const relayPromise = sock.relayMessage(jid, content, {
    messageId,
    useCachedGroupMetadata,
  });
  relayPromise.catch(() => {});

  try {
    await Promise.race([
      relayPromise.then(() => {
        if (ackError) {
          throw new Error(
            `O servidor do WhatsApp recusou a entrega da mensagem (código ${ackError}).`,
          );
        }
      }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          if (ackError) {
            reject(
              new Error(
                `O servidor do WhatsApp recusou a entrega da mensagem (código ${ackError}).`,
              ),
            );
            return;
          }
          if (serverAcked) {
            reject(new Error('__ACKED_POST_COMMIT_SLOW__'));
            return;
          }
          reject(new Error(timeoutErrorMessage));
        }, timeoutMs);
      }),
    ]);

    if (ackError) {
      throw new Error(
        `O servidor do WhatsApp recusou a entrega da mensagem (código ${ackError}).`,
      );
    }

    return {
      confirmedViaAck: serverAcked,
      slowPostAckCommit: false,
    };
  } catch (err) {
    if (timedOut && err instanceof Error && err.message === '__ACKED_POST_COMMIT_SLOW__') {
      onSlowCommitWarn?.();
      return {
        confirmedViaAck: true,
        slowPostAckCommit: true,
      };
    }
    if (!ackError && serverAcked) {
      onSlowCommitWarn?.();
      return {
        confirmedViaAck: true,
        slowPostAckCommit: true,
      };
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    wsEmitter?.off?.(`TAG:${messageId}`, onTagAck);
    wsEmitter?.off?.('CB:ack,class:message', onCbAck);
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, errorMessage: string): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(errorMessage));
      }, ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function detectDocumentMediaKind(
  doc?: proto.Message.IDocumentMessage | null,
): 'video' | 'image' | null {
  if (!doc) return null;
  const mime = (doc.mimetype || '').toLowerCase();
  const name = (doc.fileName || '').toLowerCase();
  if (
    mime.startsWith('video/') ||
    mime === 'image/gif' ||
    /\.(mp4|mov|webm|mkv|avi|m4v|3gp|gif)$/i.test(name)
  ) {
    return 'video';
  }
  if (mime.startsWith('image/') || /\.(jpe?g|png|webp|bmp)$/i.test(name)) {
    return 'image';
  }
  return null;
}

function getWhatsappMediaExtension(
  container: proto.IMessage | null,
  fallbackType: 'video' | 'image' | null,
): string {
  const doc = container?.documentMessage;
  if (doc) {
    const extMatch = (doc.fileName || '').match(/\.([a-z0-9]{2,5})$/i);
    if (extMatch?.[1]) return extMatch[1].toLowerCase();
    const mime = (doc.mimetype || '').toLowerCase();
    if (mime.includes('gif')) return 'gif';
    if (mime.includes('webm')) return 'webm';
    if (mime.includes('quicktime')) return 'mov';
    if (mime.includes('png')) return 'png';
    if (mime.includes('webp')) return 'webp';
    if (mime.includes('jpeg') || mime.includes('jpg')) return 'jpg';
  }
  const vidMime = (
    container?.videoMessage?.mimetype ||
    container?.ptvMessage?.mimetype ||
    ''
  ).toLowerCase();
  if (vidMime.includes('webm')) return 'webm';
  if (vidMime.includes('quicktime')) return 'mov';
  const imgMime = (container?.imageMessage?.mimetype || '').toLowerCase();
  if (imgMime.includes('png')) return 'png';
  if (imgMime.includes('webp')) return 'webp';
  return fallbackType === 'image' ? 'jpg' : 'mp4';
}

function parseProtoUint64(val: unknown): number {
  if (typeof val === 'number') return val;
  if (typeof val === 'string') return Number(val) || 0;
  if (val && typeof val === 'object' && 'toNumber' in val) {
    return Number((val as { toNumber: () => number }).toNumber()) || 0;
  }
  return Number(val || 0) || 0;
}

type MatchedBotCommand = 'sticker_audio' | 'sticker_only' | 'audio_only' | 'help';

interface QueuedStickerRequest {
  id: string;
  requesterId: string;
  requesterAliases: string[];
  senderLabel: string;
  sock: WASocket;
  msg: WAMessage;
  jid: string;
  text: string;
  matchedCmd: Exclude<MatchedBotCommand, 'help'>;
  mediaMessageContainer: proto.IMessage | null;
  mediaDownloadKey: WAMessage['key'];
  mediaType: 'video' | 'image' | 'sticker' | null;
  socialUrlToDownload: string | null;
  detectedPlatform: SocialPlatform | 'whatsapp';
  commandLabel: string;
  retryCount?: number;
  fingerprintKey?: string;
  stickerDelivered?: boolean;
  reactChain?: Promise<void>;
  reactFinished?: boolean;
  lastReactTs?: number;
}

export function unwrapMessage(msg?: proto.IMessage | null): proto.IMessage | null {
  let current = msg || null;
  for (let i = 0; i < 10 && current; i++) {
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message;
      continue;
    }
    if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message;
      continue;
    }
    if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message;
      continue;
    }
    if (current.viewOnceMessageV2Extension?.message) {
      current = current.viewOnceMessageV2Extension.message;
      continue;
    }
    if (current.documentWithCaptionMessage?.message) {
      current = current.documentWithCaptionMessage.message;
      continue;
    }
    if (current.associatedChildMessage?.message) {
      current = current.associatedChildMessage.message;
      continue;
    }
    if (current.groupStatusMessage?.message) {
      current = current.groupStatusMessage.message;
      continue;
    }
    if (current.groupStatusMessageV2?.message) {
      current = current.groupStatusMessageV2.message;
      continue;
    }
    if (current.botInvokeMessage?.message) {
      current = current.botInvokeMessage.message;
      continue;
    }
    if (current.deviceSentMessage?.message) {
      current = current.deviceSentMessage.message;
      continue;
    }
    if (current.lottieStickerMessage?.message) {
      current = current.lottieStickerMessage.message;
      continue;
    }
    if (current.editedMessage?.message) {
      current = current.editedMessage.message;
      continue;
    }
    if (current.protocolMessage?.editedMessage) {
      current = current.protocolMessage.editedMessage;
      continue;
    }
    break;
  }
  return current;
}

export function extractTextFromMessage(content: proto.IMessage | null): string {
  if (!content) return '';
  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.ptvMessage?.caption ||
    content.documentMessage?.caption ||
    content.buttonsResponseMessage?.selectedDisplayText ||
    content.templateButtonReplyMessage?.selectedDisplayText ||
    content.listResponseMessage?.title ||
    content.listResponseMessage?.singleSelectReply?.selectedRowId ||
    content.interactiveResponseMessage?.body?.text ||
    ''
  ).trim();
}

export function stripLeadingMentions(text: string, prefix?: string): string {
  const normalized = text
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .trim();
  if (!normalized) return '';
  if (prefix && normalized.startsWith(prefix)) return normalized;
  return normalized.replace(/^(?:@[^\s!/.:,]+[:,\s]*)+/, '').trim();
}

export function extractGroupLidPnPairs(
  participants?: Array<{ id?: string; phoneNumber?: string; lid?: string }> | null,
): Array<{ lid: string; pn: string }> {
  if (!Array.isArray(participants) || participants.length === 0) return [];
  const seen = new Set<string>();
  const pairs: Array<{ lid: string; pn: string }> = [];
  for (const member of participants) {
    if (!member) continue;
    const idNorm = safeNormalizeJid(member.id);
    const pnNorm = safeNormalizeJid(member.phoneNumber);
    const lidNorm = safeNormalizeJid(member.lid);

    let lid: string | null = null;
    let pn: string | null = null;
    if (idNorm && (isLidUser(idNorm) || isHostedLidUser(idNorm)) && pnNorm && (isPnUser(pnNorm) || isHostedPnUser(pnNorm))) {
      lid = idNorm;
      pn = pnNorm;
    } else if (idNorm && (isPnUser(idNorm) || isHostedPnUser(idNorm)) && lidNorm && (isLidUser(lidNorm) || isHostedLidUser(lidNorm))) {
      lid = lidNorm;
      pn = idNorm;
    } else if (lidNorm && pnNorm && (isLidUser(lidNorm) || isHostedLidUser(lidNorm)) && (isPnUser(pnNorm) || isHostedPnUser(pnNorm))) {
      lid = lidNorm;
      pn = pnNorm;
    }
    if (!lid || !pn) continue;
    const dedupeKey = `${lid}|${pn}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    pairs.push({ lid, pn });
  }
  return pairs;
}

export function buildSafeQuotedMessage(msg?: WAMessage): WAMessage | undefined {
  if (!msg?.key?.id || !msg.message) return undefined;
  const unwrapped = unwrapMessage(msg.message);
  if (!unwrapped || !getContentType(unwrapped)) return undefined;
  return {
    ...msg,
    message: unwrapped,
  };
}

export function resolveGroupUserJid(
  sock: Pick<WASocket, 'user'>,
  meta?: Pick<GroupMetadata, 'addressingMode'> | null,
): string {
  const meId = normalizeJidSafe(sock.user?.id) || sock.user?.id || '';
  const meLid = normalizeJidSafe((sock.user as { lid?: string } | undefined)?.lid);
  if (meta?.addressingMode === 'lid' && meLid) {
    return meLid;
  }
  return meId;
}

export function formatPhoneFromJid(jid?: string | null): string | null {
  if (!jid) return null;
  const normalized = normalizeJidSafe(jid);
  if (
    !normalized ||
    normalized.endsWith('@g.us') ||
    normalized.endsWith('@broadcast') ||
    normalized.endsWith('@newsletter') ||
    normalized.endsWith('@lid') ||
    normalized === 'status@broadcast'
  ) {
    return null;
  }
  const digits = normalized.split('@')[0].split(':')[0];
  return digits ? `+${digits}` : null;
}

export function formatDiagnosticSourceLabel(
  chatJid?: string | null,
  participantJid?: string | null,
  groupSubject?: string | null,
): string {
  const cleanChat = normalizeJidSafe(chatJid);
  const memberPhone = formatPhoneFromJid(participantJid);
  if (cleanChat.endsWith('@g.us')) {
    const cleanSubject = groupSubject?.trim();
    if (cleanSubject && memberPhone) {
      return `grupo "${cleanSubject}" (${memberPhone})`;
    }
    if (cleanSubject) {
      return `grupo "${cleanSubject}"`;
    }
    if (memberPhone) {
      return `um grupo (${memberPhone})`;
    }
    const groupId = cleanChat.split('@')[0];
    return groupId ? `grupo (${groupId})` : 'um grupo';
  }

  return (
    formatPhoneFromJid(cleanChat) ||
    memberPhone ||
    (cleanChat.endsWith('@lid') ? `contato (${cleanChat.split('@')[0]})` : cleanChat || 'desconhecido')
  );
}

function extractBaileysLogErrorMessage(field: unknown): string {
  if (typeof field === 'string') return field;
  if (field && typeof field === 'object') {
    const obj = field as {
      message?: unknown;
      output?: { payload?: { message?: unknown } };
      cause?: { message?: unknown };
    };
    if (typeof obj.message === 'string') return obj.message;
    if (typeof obj.output?.payload?.message === 'string') return obj.output.payload.message;
    if (typeof obj.cause?.message === 'string') return obj.cause.message;
  }
  return '';
}

export function classifyBaileysLogDiagnostic(
  levelNum: number,
  parsed: Record<string, unknown>,
  context?: { isSocketClosed?: boolean },
): {
  level: BotDiagnosticEvent['level'];
  category: BotDiagnosticEvent['category'];
  message: string;
  detail: string;
} | null {
  if (levelNum < 40) return null;
  const msg = typeof parsed.msg === 'string' ? parsed.msg : '';
  const errStr =
    extractBaileysLogErrorMessage(parsed.err) ||
    extractBaileysLogErrorMessage(parsed.ackErr) ||
    extractBaileysLogErrorMessage(parsed.uploadError) ||
    extractBaileysLogErrorMessage(parsed.error) ||
    extractBaileysLogErrorMessage(parsed.e);
  const combined = `${msg} ${errStr}`.trim();
  if (!combined) return null;
  const lower = combined.toLowerCase();

  const isClosedTransportMsg =
    lower.includes('connection already closed') ||
    lower.includes('connection closed') ||
    lower.includes('connection was lost') ||
    lower.includes('connection terminated') ||
    lower.includes('websocket is not open');

  const isAckOrKeepAliveMsg =
    lower.includes('failed to ack notification') ||
    lower.includes('failed to ack receipt') ||
    lower.includes('failed to ack call') ||
    lower.includes('failed to ack msmsg') ||
    lower.includes('failed to ack message') ||
    lower.includes('error in sending ack') ||
    lower.includes('error in sending keep alive');

  if (
    lower.includes('connection already closed') ||
    lower.includes('react timeout') ||
    lower.includes('failed to load tctoken index') ||
    lower.includes('failed to save tctoken index') ||
    lower.includes('base key collision on retry') ||
    lower.includes('message absent from node') ||
    (isAckOrKeepAliveMsg && (isClosedTransportMsg || Boolean(context?.isSocketClosed))) ||
    (lower.includes('error in handling received frame') && isClosedTransportMsg)
  ) {
    return null;
  }

  if (isAckOrKeepAliveMsg) {
    return {
      level: 'warn',
      category: 'connection',
      message: 'Oscilação temporária ao confirmar pacote do WhatsApp.',
      detail: combined,
    };
  }

  const isSignalDecryptError =
    lower.includes('bad mac') ||
    lower.includes('badmac') ||
    lower.includes('no session') ||
    lower.includes('no matching sessions') ||
    lower.includes('no sender key') ||
    lower.includes('sender key') ||
    lower.includes('session error') ||
    lower.includes('decrypt') ||
    lower.includes('ciphertext') ||
    lower.includes('old counter') ||
    lower.includes('over 2000 messages') ||
    lower.includes('invalidmessage') ||
    lower.includes('invalid message') ||
    lower.includes('invalid key') ||
    lower.includes('invalid signature') ||
    lower.includes('key used already');

  // Libsignal transactions log "transaction failed, rolling back" or "transactWith failed, rolling back"
  // right before decode-wa-message handles the CIPHERTEXT retry receipt; avoid emitting a bogus error.
  if (
    (lower.includes('transaction failed') || lower.includes('transactwith failed')) &&
    (isSignalDecryptError ||
      lower.includes('tctoken') ||
      lower.includes('device-list') ||
      lower.includes('lid'))
  ) {
    return null;
  }

  // decode-wa-message emits CIPHERTEXT to messages.upsert right after logging "failed to decrypt message";
  // suppressing this duplicate raw log avoids 2-3 stacked alerts for a single automatic retry.
  if (lower.includes('failed to decrypt message')) {
    return null;
  }

  if (lower.includes('failed to process sender key distribution message')) {
    return {
      level: 'warn',
      category: 'decrypt',
      message: 'Falha ao atualizar chave de criptografia de grupo.',
      detail: combined,
    };
  }

  if (isSignalDecryptError) {
    return {
      level: 'warn',
      category: 'decrypt',
      message: 'Oscilação temporária de criptografia ao ler mensagem do WhatsApp.',
      detail: combined,
    };
  }

  if (lower.includes('buffer timeout reached')) {
    return {
      level: 'info',
      category: 'connection',
      message: 'Sincronização inicial concluída após reconectar.',
      detail: 'Fila de eventos do WhatsApp liberada normalmente',
    };
  }

  if (lower.includes('smax-invalid (479)') || lower.includes('error 463:')) {
    return {
      level: 'warn',
      category: 'whatsapp',
      message: 'Sessão de dispositivo dessincronizada temporariamente.',
      detail: combined,
    };
  }

  if (
    lower.includes('timed out waiting for message') ||
    lower.includes('buffer timeout') ||
    lower.includes('stream errored') ||
    lower.includes('connection was lost') ||
    lower.includes('transaction failed') ||
    lower.includes('pre-key') ||
    /\blid\b/.test(lower) ||
    lower.includes('danger:')
  ) {
    return {
      level: levelNum >= 50 ? 'error' : 'warn',
      category: 'connection',
      message: 'Alerta interno na conexão com o WhatsApp.',
      detail: combined,
    };
  }

  if (levelNum >= 50) {
    return {
      level: 'error',
      category: 'whatsapp',
      message: 'Erro interno registrado pelo cliente WhatsApp.',
      detail: combined,
    };
  }

  return null;
}

function normalizeJidSafe(jid?: string | null): string {
  if (!jid) return '';
  try {
    return jidNormalizedUser(jid);
  } catch {
    return jid;
  }
}

function isUserJid(jid?: string | null): jid is string {
  if (!jid) return false;
  return (
    !jid.endsWith('@g.us') &&
    !jid.endsWith('@broadcast') &&
    !jid.endsWith('@newsletter') &&
    jid !== 'status@broadcast'
  );
}

function getRequesterAliases(sock: WASocket, msg: WAMessage, jid: string): string[] {
  const isGroup = jid.endsWith('@g.us');
  if (msg.key.fromMe) {
    return [`self:${jid}`];
  }

  const candidates: Array<string | null | undefined> = isGroup
    ? [msg.key.participantAlt, msg.key.participant, msg.participant]
    : [msg.key.remoteJidAlt, jid];

  const normalized = candidates
    .map((c) => normalizeJidSafe(c))
    .filter((c) => isUserJid(c));

  const unique = Array.from(new Set(normalized));
  if (unique.length > 0) {
    return unique;
  }

  // Fallback per-message so an unidentifiable sender never blocks other group members
  return [`unknown:${jid}:${msg.key.id || crypto.randomUUID()}`];
}

function getRequesterId(sock: WASocket, msg: WAMessage, jid: string): string {
  return getRequesterAliases(sock, msg, jid)[0];
}

function formatPairingCode(code: string): string {
  const clean = code.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (clean.length === 8) {
    return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  }
  return clean;
}

function isCredsAuthenticated(
  creds: { registered?: boolean; me?: { id?: string }; account?: unknown } | null | undefined,
): boolean {
  if (!creds || typeof creds !== 'object') return false;
  // Pairing code sets registered=true; QR pairing in Baileys v7 populates me.id + account without registered=true
  return Boolean(creds.registered || (creds.me?.id && creds.account));
}

const MESSAGE_DEDUPE_TTL_MS = 15 * 60 * 1000;
const REQUEST_FINGERPRINT_TTL_MS = 4 * 1000;
const MAX_UNREGISTERED_RECONNECT_ATTEMPTS = 6;
const VERSION_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const WA_VERSION_CACHE_FILE = path.join(DATA_DIR, 'wa-version.json');
const WATCHDOG_INTERVAL_MS = 12_000;
const WATCHDOG_IDLE_PROBE_MS = 20_000;
const WATCHDOG_HEARTBEAT_MAX_MS = 35_000;
const WATCHDOG_PING_TIMEOUT_MS = 10_000;
const CONNECTING_STALL_TIMEOUT_MS = 65_000;
const CONNECTING_SUPERVISOR_MAX_MS = 75_000;
const SUPERVISOR_INTERVAL_MS = 15_000;
const RECONNECT_CLOSE_COOLDOWN_MS = 1_000;
const RECOVER_COOLDOWN_MS = 25_000;
const GROUP_CACHE_TTL_MS = 15 * 60 * 1000;
const SENT_MESSAGE_TTL_MS = 10 * 60 * 1000;
const AUTH_BUNDLE_CACHE_TTL_MS = 15_000;
const AUTH_SYNC_THROTTLE_MS = 20_000;
const MAX_BACKUP_PREKEYS = 1000;
const WELCOME_BATCH_DEBOUNCE_MS = 4_500;
const WELCOME_BATCH_MAX_WAIT_MS = 15_000;
const WELCOME_RECENT_DEDUPE_MS = 120_000;

export type RawGroupParticipant =
  | string
  | {
      id?: string;
      phoneNumber?: string;
      lid?: string;
    };

export interface NormalizedWelcomeParticipant {
  mentionJid: string;
  identityKeys: string[];
}

interface PendingWelcomeBatch {
  sock: WASocket;
  expectedGen: number;
  participants: NormalizedWelcomeParticipant[];
  firstAddedAt: number;
  timer: NodeJS.Timeout | null;
}

function safeNormalizeJid(jid?: string | null): string | null {
  if (!jid || typeof jid !== 'string') return null;
  const trimmed = jid.trim();
  if (!trimmed) return null;
  try {
    return jidNormalizedUser(trimmed) || trimmed;
  } catch {
    return trimmed;
  }
}

export function extractParticipantIdentities(
  raw: RawGroupParticipant,
): NormalizedWelcomeParticipant | null {
  const rawId = typeof raw === 'string' ? raw : raw?.id;
  const rawPn = typeof raw === 'string' ? undefined : raw?.phoneNumber;
  const rawLid = typeof raw === 'string' ? undefined : raw?.lid;

  const primaryJid = safeNormalizeJid(rawId);
  const pnJid = safeNormalizeJid(rawPn);
  const lidJid = safeNormalizeJid(rawLid);

  const mentionJid = primaryJid || pnJid || lidJid;
  if (!mentionJid) return null;

  const identityKeys = Array.from(
    new Set([primaryJid, pnJid, lidJid].filter((v): v is string => Boolean(v))),
  );
  return { mentionJid, identityKeys };
}

export function mergeWelcomeBatchParticipants(
  existing: NormalizedWelcomeParticipant[],
  incoming: NormalizedWelcomeParticipant[],
): NormalizedWelcomeParticipant[] {
  const result = existing.map((entry) => ({
    mentionJid: entry.mentionJid,
    identityKeys: [...entry.identityKeys],
  }));

  for (const candidate of incoming) {
    const matchIndex = result.findIndex((item) =>
      candidate.identityKeys.some((key) => item.identityKeys.includes(key)),
    );
    if (matchIndex >= 0) {
      const target = result[matchIndex];
      target.identityKeys = Array.from(
        new Set([...target.identityKeys, ...candidate.identityKeys]),
      );
    } else {
      result.push({
        mentionJid: candidate.mentionJid,
        identityKeys: [...candidate.identityKeys],
      });
    }
  }

  return result;
}

export function deduplicateWelcomeParticipants(
  participants: NormalizedWelcomeParticipant[],
  metaParticipants?: Array<{ id?: string; phoneNumber?: string; lid?: string }>,
  ownIdentityKeys?: Set<string>,
): NormalizedWelcomeParticipant[] {
  const aliasMap = new Map<string, string[]>();
  if (Array.isArray(metaParticipants)) {
    for (const member of metaParticipants) {
      const normalized = extractParticipantIdentities(member);
      if (!normalized) continue;
      for (const key of normalized.identityKeys) {
        const prev = aliasMap.get(key) || [];
        aliasMap.set(key, Array.from(new Set([...prev, ...normalized.identityKeys])));
      }
    }
  }

  const enriched: NormalizedWelcomeParticipant[] = [];
  for (const item of participants) {
    const expanded = new Set(item.identityKeys);
    for (const key of item.identityKeys) {
      const aliases = aliasMap.get(key);
      if (aliases) {
        for (const alias of aliases) {
          expanded.add(alias);
        }
      }
    }
    const expandedKeys = Array.from(expanded);
    if (ownIdentityKeys && expandedKeys.some((k) => ownIdentityKeys.has(k))) {
      continue;
    }
    enriched.push({
      mentionJid: item.mentionJid,
      identityKeys: expandedKeys,
    });
  }

  return mergeWelcomeBatchParticipants([], enriched);
}

class MemoryTtlCache implements PossiblyExtendedCacheStore {
  private readonly store = new Map<string, { value: unknown; expiresAt: number }>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(ttlMs: number, maxEntries = 2500) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
  }

  get<T>(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return undefined;
    }
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value as T;
  }

  set<T>(key: string, value: T): boolean {
    const now = Date.now();
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      for (const [entryKey, entryVal] of this.store.entries()) {
        if (entryVal.expiresAt <= now) {
          this.store.delete(entryKey);
        }
      }
      if (this.store.size >= this.maxEntries) {
        const oldestKey = this.store.keys().next().value;
        if (oldestKey !== undefined) {
          this.store.delete(oldestKey);
        }
      }
    }
    this.store.set(key, { value, expiresAt: now + this.ttlMs });
    return true;
  }

  del(key: string): number {
    return this.store.delete(key) ? 1 : 0;
  }

  flushAll(): void {
    this.store.clear();
  }

  async mget<T>(keys: string[]): Promise<Record<string, T | undefined>> {
    const out: Record<string, T | undefined> = {};
    for (const key of keys) {
      out[key] = this.get<T>(key);
    }
    return out;
  }

  mset<T>(entries: { key: string; value: T }[]): boolean {
    for (const entry of entries) {
      this.set(entry.key, entry.value);
    }
    return true;
  }

  mdel(keys: string[]): number {
    let deleted = 0;
    for (const key of keys) {
      if (this.store.delete(key)) deleted += 1;
    }
    return deleted;
  }

  pruneExpired(now = Date.now()): number {
    let removed = 0;
    for (const [key, entry] of this.store.entries()) {
      if (entry.expiresAt <= now) {
        this.store.delete(key);
        removed += 1;
      }
    }
    return removed;
  }
}

class WhatsAppBotManager extends EventEmitter {
  private sock: WASocket | null = null;
  private status: ConnectionStatus = 'disconnected';
  private qrDataUrl: string | null = null;
  private pairingCode: string | null = null;
  private pairingPhone: string | null = null;
  private connectedPhone: string | null = null;
  private connectedName: string | null = null;
  private lastError: string | null = null;
  private pauseAutoRestore = false;
  private sessionInvalidated = false;
  private authSyncVersion = 0;
  private authSyncTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private connectingTimer: NodeJS.Timeout | null = null;
  private connectionStableTimer: NodeJS.Timeout | null = null;
  private healthWatchdogTimer: NodeJS.Timeout | null = null;
  private supervisorTimer: NodeJS.Timeout | null = null;
  private socketStartQueue: Promise<void> = Promise.resolve();
  private activeSaveCredsQueue: Promise<void> = Promise.resolve();
  private readonly bootedAtMs = Date.now();
  private connectingStartedAt = 0;
  private lastSocketActivityAt = Date.now();
  private lastHealthPingOkAt = Date.now();
  private lastSocketClosedAt = 0;
  private lastRecoveryAt = 0;
  private consecutiveWatchdogFailures = 0;
  private consecutiveSendTimeouts = 0;
  private isIntentionalClose = false;
  private pairingRequestedForSocket = false;
  private pendingPairingPhone: string | null = null;
  private sentByBotIds = new Set<string>();
  private sentMessageStore = new Map<string, { message: proto.IMessage; savedAt: number }>();
  private groupMetadataCache = new Map<string, { meta: GroupMetadata; fetchedAt: number }>();
  private groupMetadataInFlight = new Map<string, Promise<GroupMetadata | undefined>>();
  private groupSendQueues = new Map<string, Promise<void>>();
  private processedMessageIds = new Map<string, number>();
  private recentRequestFingerprints = new Map<string, number>();
  private generation = 0;
  private reconnectAttempts = 0;
  private restartRequiredCount = 0;
  private badSessionCount = 0;
  private connectionReplacedCount = 0;
  private cachedBaileysVersion: { version: [number, number, number]; fetchedAt: number } | null =
    null;
  private activeRequests: QueuedStickerRequest[] = [];
  private waitingQueue: QueuedStickerRequest[] = [];
  private activeControllers = new Map<string, AbortController>();
  private mediaConnRefreshInFlight = new WeakMap<WASocket, Promise<MediaConnInfo>>();
  private mediaConnForceRefreshInFlight = new WeakMap<WASocket, Promise<MediaConnInfo>>();
  private recoveryTriggeredForSock = new WeakSet<WASocket>();
  private preferredUploadHost: string | null = null;
  private preferMmgDownloadUntil = 0;
  private lastConnectedAt: number | null = null;
  private consecutiveCiphertextErrors = 0;
  private firstCiphertextErrorAt = 0;
  private diagnostics: BotDiagnosticEvent[] = [];
  private recentDiagnosticKeys = new Map<string, number>();
  private peerSessionHealAt = new Map<string, number>();
  private peerCorruptHistory = new Map<string, { count: number; firstAt: number }>();
  private preKeyIntegrityCheckedForSock = new WeakSet<WASocket>();
  private pendingWelcomeBatches = new Map<string, PendingWelcomeBatch>();
  private recentWelcomedParticipants = new Map<string, number>();
  private readonly signalKeyCache = new MemoryTtlCache(60 * 60 * 1000, 15_000);
  private readonly userDevicesCache = new MemoryTtlCache(60 * 60 * 1000, 10_000);
  private activeFastAuth: WrappedMultiFileAuth | null = null;
  private cachedHasDiskSession: boolean | null = null;
  private lastAuthSyncEmittedAt = 0;
  private emitUpdateTimer: NodeJS.Timeout | null = null;
  private lastEmittedStatus: ConnectionStatus | null = null;
  private chatClearAnchors = new Map<string, ChatClearAnchor>();
  private readonly autoClearScheduler: AutoClearScheduler;
  private cachedAuthBundle: {
    data: { files: Record<string, string>; phone: string | null; name: string | null };
    createdAt: number;
  } | null = null;

  constructor() {
    super();
    this.autoClearScheduler = new AutoClearScheduler({
      isEnabled: () => Boolean(configStore.getConfig().autoClearChatsEnabled),
      canRunNow: () =>
        Boolean(this.sock && this.status === 'connected' && !this.isIntentionalClose),
      hasPendingOrders: () => this.hasPendingOrActiveRequests(),
      executeCleanup: (reason) => this.executeAutoClearChats(reason),
      onStateChange: () => this.emitUpdate(),
    });
    onBaileysLogLine = (levelNum, parsed) => {
      this.handleBaileysLog(levelNum, parsed);
    };
    onLibsignalDiagnostic = (level, message, detail) => {
      this.recordDiagnostic(level, 'decrypt', message, detail);
    };
  }

  private recordDiagnostic(
    level: BotDiagnosticEvent['level'],
    category: BotDiagnosticEvent['category'],
    message: string,
    detail?: string,
  ): void {
    const cleanMsg = message.trim();
    if (!cleanMsg) return;
    const dedupeKey = `${level}:${category}:${cleanMsg}`;
    const now = Date.now();
    const prevTs = this.recentDiagnosticKeys.get(dedupeKey);
    if (prevTs && now - prevTs < 10_000) {
      return;
    }
    this.recentDiagnosticKeys.set(dedupeKey, now);
    if (this.recentDiagnosticKeys.size > 150) {
      for (const [k, ts] of this.recentDiagnosticKeys.entries()) {
        if (now - ts > 30_000) {
          this.recentDiagnosticKeys.delete(k);
        }
      }
    }

    const event: BotDiagnosticEvent = {
      id: crypto.randomUUID(),
      timestamp: new Date(now).toISOString(),
      level,
      category,
      message: cleanMsg,
      ...(detail ? { detail: detail.trim().slice(0, 220) } : {}),
    };
    this.diagnostics = [event, ...this.diagnostics].slice(0, MAX_DIAGNOSTICS_LOG);
    this.emitUpdate();
  }

  private handleBaileysLog(levelNum: number, parsed: Record<string, unknown>): void {
    const isSocketClosed =
      !this.sock ||
      this.isIntentionalClose ||
      this.status !== 'connected' ||
      this.isTransportClosed(this.sock);
    const classified = classifyBaileysLogDiagnostic(levelNum, parsed, { isSocketClosed });
    if (!classified) return;
    this.recordDiagnostic(
      classified.level,
      classified.category,
      classified.message,
      classified.detail,
    );
  }

  private async healCorruptPeerSession(
    sock: WASocket,
    expectedGen: number,
    chatJid: string,
    peerCandidates: string[],
    sourceLabel: string,
    includeSenderKey = false,
  ): Promise<void> {
    if (expectedGen !== this.generation || this.sock !== sock || this.isIntentionalClose) {
      return;
    }

    const now = Date.now();
    const resolvedJids = new Set<string>();

    for (const rawCandidate of peerCandidates) {
      const normalized = normalizeJidSafe(rawCandidate);
      if (!isUserJid(normalized)) continue;
      resolvedJids.add(normalized);
      try {
        if (normalized.endsWith('@lid')) {
          const pn = await sock.signalRepository?.lidMapping?.getPNForLID(normalized);
          if (pn && isUserJid(pn)) resolvedJids.add(normalizeJidSafe(pn));
        } else if (normalized.endsWith('@s.whatsapp.net')) {
          const lid = await sock.signalRepository?.lidMapping?.getLIDForPN(normalized);
          if (lid && isUserJid(lid)) resolvedJids.add(normalizeJidSafe(lid));
        }
      } catch {
        // ignore LID lookup error
      }
    }

    if (resolvedJids.size === 0) return;

    const peerList = Array.from(resolvedJids);
    const throttleKey = `${expectedGen}:${peerList.slice().sort().join(',')}`;
    const lastHeal = this.peerSessionHealAt.get(throttleKey);
    if (lastHeal && now - lastHeal < 120_000) {
      return;
    }
    this.peerSessionHealAt.set(throttleKey, now);
    if (this.peerSessionHealAt.size > 200) {
      for (const [k, ts] of this.peerSessionHealAt.entries()) {
        if (now - ts > 180_000) {
          this.peerSessionHealAt.delete(k);
        }
      }
    }

    try {
      if (typeof sock.signalRepository?.deleteSession === 'function') {
        await sock.signalRepository.deleteSession(peerList);
      }

      if (includeSenderKey && chatJid.endsWith('@g.us') && sock.authState?.keys && sock.signalRepository) {
        const senderKeyClears: Record<string, null> = {};
        for (const peerJid of peerList) {
          try {
            const addr = sock.signalRepository.jidToSignalProtocolAddress(peerJid);
            if (addr) {
              senderKeyClears[`${chatJid}::${addr}`] = null;
            }
          } catch {
            // ignore address formatting edge case
          }
        }
        if (Object.keys(senderKeyClears).length > 0) {
          await sock.authState.keys.set({
            'sender-key': senderKeyClears,
          });
        }
      }

      if (expectedGen !== this.generation || this.sock !== sock || this.isIntentionalClose) {
        return;
      }

      if (typeof sock.assertSessions === 'function') {
        await withTimeout(sock.assertSessions(peerList, true), 6_000, 'assertSessions timeout');
      }

      console.info(`[FigZap] Sessão Signal ressincronizada com ${sourceLabel}.`);
      this.scheduleAuthSyncNotification();
    } catch (err) {
      console.warn(
        `[FigZap] Falha ao ressincronizar sessão Signal com ${sourceLabel}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  getQueueStatus(): BotQueueStatus {
    const items: QueueItemSummary[] = [];
    this.activeRequests.forEach((item, index) => {
      items.push({
        position: index + 1,
        sender: item.senderLabel,
        command: item.commandLabel,
        status: 'processing',
      });
    });
    this.waitingQueue.forEach((item, index) => {
      items.push({
        position: this.activeRequests.length + index + 1,
        sender: item.senderLabel,
        command: item.commandLabel,
        status: 'waiting',
      });
    });

    const activeCount = this.activeRequests.length;
    const waitingCount = this.waitingQueue.length;
    return {
      activeCount,
      waitingCount,
      totalCount: activeCount + waitingCount,
      maxSize: MAX_QUEUE_SIZE,
      items,
    };
  }

  getConnectionHealth(): BotConnectionHealth {
    return {
      lastConnectedAt: this.lastConnectedAt ? new Date(this.lastConnectedAt).toISOString() : null,
      lastPingOkAt: this.lastHealthPingOkAt ? new Date(this.lastHealthPingOkAt).toISOString() : null,
      lastActivityAt: this.lastSocketActivityAt
        ? new Date(this.lastSocketActivityAt).toISOString()
        : null,
      reconnectAttempts: this.reconnectAttempts,
      consecutiveCiphertextErrors: this.consecutiveCiphertextErrors,
    };
  }

  getSnapshot(): BotStateSnapshot {
    return {
      status: this.status,
      qrDataUrl: this.qrDataUrl,
      pairingCode: this.pairingCode,
      pairingPhone: this.pairingPhone,
      connectedPhone: this.connectedPhone,
      connectedName: this.connectedName,
      lastError: this.lastError,
      hasDiskSession: this.hasRegisteredSession(),
      authSyncVersion: this.authSyncVersion,
      pauseAutoRestore: this.pauseAutoRestore,
      sessionInvalidated: this.sessionInvalidated,
      lastClearedAt: configStore.getLastClearedAt(),
      config: configStore.getConfig(),
      logs: configStore.getLogs(),
      stats: configStore.getStats(),
      queue: this.getQueueStatus(),
      autoClearStatus: {
        ...this.autoClearScheduler.getSnapshot(),
        trackedChatsCount: this.chatClearAnchors.size,
      },
      diagnostics: this.diagnostics,
      connectionHealth: this.getConnectionHealth(),
    };
  }

  emitUpdate(immediate = false): void {
    const statusChanged = this.status !== this.lastEmittedStatus;
    if (immediate || statusChanged) {
      if (this.emitUpdateTimer) {
        clearTimeout(this.emitUpdateTimer);
        this.emitUpdateTimer = null;
      }
      this.lastEmittedStatus = this.status;
      this.emit('state', this.getSnapshot());
      return;
    }

    if (this.emitUpdateTimer) return;
    this.emitUpdateTimer = setTimeout(() => {
      this.emitUpdateTimer = null;
      this.lastEmittedStatus = this.status;
      this.emit('state', this.getSnapshot());
    }, 80);
    this.emitUpdateTimer.unref?.();
  }

  private clearQueue(): void {
    for (const controller of this.activeControllers.values()) {
      controller.abort();
    }
    this.activeControllers.clear();
    this.activeRequests = [];
    this.waitingQueue = [];
  }

  private requeueInterruptedJobsForResume(): void {
    for (const controller of this.activeControllers.values()) {
      controller.abort();
    }
    this.activeControllers.clear();

    const retryable = this.activeRequests
      .filter((job) => !job.stickerDelivered && (job.retryCount ?? 0) < 4)
      .map((job) => ({
        ...job,
        retryCount: (job.retryCount ?? 0) + 1,
        reactFinished: false,
      }));
    this.activeRequests = [];

    if (retryable.length > 0) {
      const existingIds = new Set(this.waitingQueue.map((j) => j.id));
      const toPrepend = retryable.filter((j) => !existingIds.has(j.id));
      this.waitingQueue = [...toPrepend, ...this.waitingQueue].slice(0, MAX_QUEUE_SIZE);
    }
  }

  private drainWaitingQueue(sock: WASocket, expectedGen: number): void {
    if (
      expectedGen !== this.generation ||
      this.isIntentionalClose ||
      this.sock !== sock ||
      this.status !== 'connected'
    ) {
      return;
    }

    while (
      this.activeRequests.length < MAX_CONCURRENT_WORKERS &&
      this.waitingQueue.length > 0
    ) {
      const nextJob = this.waitingQueue.shift();
      if (!nextJob) break;
      nextJob.sock = sock;
      this.activeRequests.push(nextJob);
      void this.runWorkerJob(nextJob);
    }
    this.emitUpdate();
  }

  private isTransportClosed(sock: WASocket | null): boolean {
    if (!sock) return true;
    const wsClient = (sock as { ws?: { isOpen?: boolean; isClosed?: boolean } }).ws;
    return wsClient?.isOpen === false || wsClient?.isClosed === true;
  }

  private isSocketConnectionError(err: unknown): boolean {
    const errObj = err as { output?: { statusCode?: number }; status?: number; message?: string } | null;
    const statusCode = Number(errObj?.output?.statusCode ?? errObj?.status ?? 0);
    if (statusCode === DisconnectReason.connectionReplaced || statusCode === 428) {
      return true;
    }
    const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
    return (
      msg.includes('connection closed') ||
      msg.includes('connection failure') ||
      msg.includes('connection was lost') ||
      msg.includes('connection terminated') ||
      msg.includes('stream errored') ||
      msg.includes('websocket is not open') ||
      msg.includes('conexão do whatsapp foi fechada')
    );
  }

  private enableTcpKeepAlive(sock: WASocket | null): void {
    if (!sock) return;
    try {
      const wsClient = sock.ws as unknown as {
        socket?: {
          _socket?: {
            setKeepAlive?: (enable: boolean, initialDelay?: number) => void;
            setNoDelay?: (noDelay?: boolean) => void;
          };
        };
      };
      wsClient?.socket?._socket?.setKeepAlive?.(true, 15_000);
      wsClient?.socket?._socket?.setNoDelay?.(true);
    } catch {
      // ignore socket option errors on closing transports
    }
  }

  private isSendTimeoutError(err: unknown): boolean {
    const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
    return (
      msg.includes('tempo esgotado ao enviar a figurinha pelo whatsapp') ||
      msg.includes('tempo esgotado ao entregar a figurinha com som') ||
      msg.includes('tempo esgotado ao enviar o áudio pelo whatsapp') ||
      msg.includes('tempo esgotado ao enviar áudio pelo whatsapp') ||
      msg.includes('send text timeout') ||
      msg.includes('reply timeout') ||
      msg.includes('error reply timeout')
    );
  }

  private markSendSuccess(): void {
    this.consecutiveSendTimeouts = 0;
    this.scheduleAuthSyncNotification();
  }

  private isGroupSendBusy(jid: string): boolean {
    return jid.endsWith('@g.us') && this.groupSendQueues.has(jid);
  }

  // Baileys does not lock per-group relayMessage; concurrent sends (e.g. ⏳ reaction + sticker)
  // race on sender-key-memory, duplicate USync/assertSessions across all group devices, and can fail.
  private enqueueGroupSend<T>(jid: string, fn: () => Promise<T>): Promise<T> {
    if (!jid.endsWith('@g.us')) {
      return fn();
    }
    const prev = this.groupSendQueues.get(jid) ?? Promise.resolve();
    const runPromise = prev.catch(() => {}).then(() => fn());
    const chainTail = runPromise.then(
      () => {},
      () => {},
    );
    this.groupSendQueues.set(jid, chainTail);
    void chainTail.finally(() => {
      if (this.groupSendQueues.get(jid) === chainTail) {
        this.groupSendQueues.delete(jid);
      }
    });
    return runPromise;
  }

  private queueMessageReaction(
    sock: WASocket,
    jid: string,
    msgKey: WAMessage['key'],
    emoji: '🕒' | '⏳' | '✅' | '❌',
    job?: QueuedStickerRequest,
    skipIfFinished = false,
  ): Promise<void> {
    const prev = job?.reactChain ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        if (skipIfFinished && job?.reactFinished) return;
        const targetSock = job?.sock && this.sock === job.sock ? job.sock : sock;
        if (this.isIntentionalClose || !targetSock || this.sock !== targetSock) return;

        const isGroup = jid.endsWith('@g.us');
        const isFinalEmoji = emoji === '✅' || emoji === '❌';
        if (!isFinalEmoji && isGroup && this.isGroupSendBusy(jid)) {
          return;
        }
        const maxAttempts = isFinalEmoji ? 2 : 1;
        const reactTimeoutMs = isGroup ? 18_000 : isFinalEmoji ? 12_000 : 8_000;

        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          if (skipIfFinished && job?.reactFinished) return;
          if (!isFinalEmoji && isGroup && this.isGroupSendBusy(jid)) return;
          if (this.isIntentionalClose || this.sock !== targetSock) return;
          const senderTimestampMs = Math.max(Date.now(), (job?.lastReactTs ?? 0) + 5);
          if (job) {
            job.lastReactTs = senderTimestampMs;
          }
          try {
            const groupMeta = isGroup ? this.groupMetadataCache.get(jid)?.meta : undefined;
            const ephemeralExpiration =
              isGroup && groupMeta?.ephemeralDuration && groupMeta.ephemeralDuration > 0
                ? groupMeta.ephemeralDuration
                : undefined;
            const r = await this.enqueueGroupSend(jid, () =>
              withTimeout(
                targetSock.sendMessage(
                  jid,
                  { react: { text: emoji, key: msgKey, senderTimestampMs } },
                  ephemeralExpiration ? { ephemeralExpiration } : undefined,
                ),
                reactTimeoutMs,
                'react timeout',
              ),
            );
            this.rememberBotMessage(r?.key.id);
            return;
          } catch (err) {
            if (this.isTransportClosed(targetSock) || this.isSocketConnectionError(err)) {
              return;
            }
            if (attempt + 1 < maxAttempts) {
              await new Promise((r) => setTimeout(r, 350));
            } else if (isFinalEmoji) {
              console.warn(`[FigZap] Falha ao atualizar emoji para ${emoji}:`, err);
            }
          }
        }
      });
    if (job) {
      job.reactChain = next;
    }
    return next;
  }

  private recordSendTimeout(sock: WASocket, err: unknown): boolean {
    if (this.sock !== sock || this.isIntentionalClose || !this.hasRegisteredSession()) {
      return false;
    }
    if (!this.isSendTimeoutError(err)) {
      return false;
    }
    this.consecutiveSendTimeouts += 1;
    if (this.consecutiveSendTimeouts >= 2) {
      console.warn(
        `[FigZap Connection Filter] ${this.consecutiveSendTimeouts} timeouts consecutivos de envio; recuperando sessão...`,
      );
      this.consecutiveSendTimeouts = 0;
      this.recoverDeadSocket(sock, true);
      return true;
    }
    return false;
  }

  private recoverDeadSocket(sock: WASocket, forceFromWatchdog = false): void {
    if (
      this.isIntentionalClose ||
      this.sock !== sock ||
      !this.hasRegisteredSession() ||
      this.recoveryTriggeredForSock.has(sock)
    ) {
      return;
    }
    const transportClosed = this.isTransportClosed(sock);
    const isStuckConnectingClosed =
      this.status === 'connecting' && transportClosed && !this.reconnectTimer;
    if (
      this.status !== 'connected' &&
      !(forceFromWatchdog && this.status === 'error') &&
      !isStuckConnectingClosed
    ) {
      return;
    }
    const now = Date.now();
    if (!transportClosed) {
      const minCooldownMs = forceFromWatchdog ? 10_000 : RECOVER_COOLDOWN_MS;
      if (now - this.lastRecoveryAt < minCooldownMs) {
        return;
      }
      if (!forceFromWatchdog && now - this.lastSocketActivityAt < RECOVER_COOLDOWN_MS) {
        return;
      }
    }

    this.recoveryTriggeredForSock.add(sock);
    this.lastRecoveryAt = now;
    this.status = 'connecting';
    this.connectingStartedAt = now;
    this.emitUpdate();
    console.warn(
      `[FigZap Connection Filter] ${transportClosed ? 'WebSocket fechado' : 'Conexão sem resposta'}; reconectando sessão...`,
    );
    this.stopHealthWatchdog();
    void this.startSocket({ mode: 'resume' });
  }

  private syncGroupMetadataAndMappings(
    sock: WASocket | null,
    meta?: GroupMetadata | null,
  ): void {
    if (!meta?.id) return;
    this.groupMetadataCache.set(meta.id, { meta, fetchedAt: Date.now() });
    if (this.groupMetadataCache.size > 100) {
      const oldestKey = this.groupMetadataCache.keys().next().value;
      if (oldestKey) this.groupMetadataCache.delete(oldestKey);
    }

    const pairs = extractGroupLidPnPairs(meta.participants);
    if (pairs.length > 0 && sock?.signalRepository?.lidMapping?.storeLIDPNMappings) {
      void sock.signalRepository.lidMapping.storeLIDPNMappings(pairs).catch(() => {});
    }
  }

  private async prewarmParticipatingGroups(sock: WASocket, myGen: number): Promise<void> {
    if (
      myGen !== this.generation ||
      this.sock !== sock ||
      this.isIntentionalClose ||
      typeof sock.groupFetchAllParticipating !== 'function'
    ) {
      return;
    }
    try {
      const allGroups = await withTimeout(
        sock.groupFetchAllParticipating(),
        15_000,
        'groupFetchAllParticipating timeout',
      );
      if (myGen !== this.generation || this.sock !== sock || this.isIntentionalClose || !allGroups) {
        return;
      }
      for (const meta of Object.values(allGroups)) {
        if (meta?.id && Array.isArray(meta.participants)) {
          this.syncGroupMetadataAndMappings(sock, meta);
        }
      }
    } catch {
      // Non-fatal: groups will still be fetched on demand
    }
  }

  private async getOrFetchGroupMetadata(
    sock: WASocket | null,
    jid: string,
    forceRefresh = false,
  ): Promise<GroupMetadata | undefined> {
    if (!jid.endsWith('@g.us')) return undefined;
    const cached = this.groupMetadataCache.get(jid);
    if (!forceRefresh && cached && Date.now() - cached.fetchedAt < GROUP_CACHE_TTL_MS) {
      return cached.meta;
    }
    if (!sock) return cached?.meta;

    if (!forceRefresh) {
      const existing = this.groupMetadataInFlight.get(jid);
      if (existing) return existing;
    }

    let fetchPromise: Promise<GroupMetadata | undefined> | null = null;
    fetchPromise = (async () => {
      try {
        const meta = await withTimeout(sock.groupMetadata(jid), 10_000, 'groupMetadata timeout');
        if (meta) {
          this.syncGroupMetadataAndMappings(sock, meta);
        }
        return meta;
      } catch {
        return cached?.meta;
      } finally {
        if (fetchPromise && this.groupMetadataInFlight.get(jid) === fetchPromise) {
          this.groupMetadataInFlight.delete(jid);
        }
      }
    })();

    this.groupMetadataInFlight.set(jid, fetchPromise);
    return fetchPromise;
  }

  private isGroupRetryableSendError(err: unknown): boolean {
    if (this.isSocketConnectionError(err)) return false;
    const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
    return (
      msg.includes('all encryptions failed') ||
      msg.includes('sender key') ||
      msg.includes('sender-key') ||
      msg.includes('session') ||
      msg.includes('smax') ||
      msg.includes('479') ||
      msg.includes('400') ||
      msg.includes('404') ||
      msg.includes('bad-request') ||
      msg.includes('item-not-found') ||
      msg.includes('not-acceptable') ||
      msg.includes('recusou a entrega') ||
      msg.includes('prekey') ||
      msg.includes('timeout') ||
      msg.includes('tempo esgotado')
    );
  }

  private async prepareGroupSessionsSafely(
    sock: WASocket,
    jid: string,
    meta?: GroupMetadata,
  ): Promise<void> {
    if (!jid.endsWith('@g.us') || !meta?.participants?.length) return;
    const participantIds = meta.participants.map((p) => p.id).filter(Boolean);
    if (participantIds.length === 0) return;

    // Evict stale device cache for these participants before querying fresh devices
    for (const pid of participantIds) {
      try {
        const decoded = jidDecode(pid);
        if (decoded?.user) {
          this.userDevicesCache.del(decoded.user);
        }
      } catch {
        // ignore decode error
      }
    }

    if (typeof sock.getUSyncDevices !== 'function' || typeof sock.assertSessions !== 'function') {
      return;
    }

    let devices: Array<{ jid: string; device?: number }> = [];
    try {
      devices = await withTimeout(
        sock.getUSyncDevices(participantIds, false, false),
        12_000,
        'group USync timeout',
      );
    } catch {
      return;
    }

    const meId = normalizeJidSafe(sock.user?.id);
    const meLid = normalizeJidSafe((sock.user as { lid?: string } | undefined)?.lid);
    const targetDeviceJids = Array.from(
      new Set(
        devices
          .filter(
            (d) =>
              Boolean(d?.jid) &&
              d.device !== 99 &&
              !isHostedLidUser(d.jid) &&
              !isHostedPnUser(d.jid) &&
              d.jid !== sock.user?.id &&
              d.jid !== (sock.user as { lid?: string } | undefined)?.lid &&
              normalizeJidSafe(d.jid) !== meId &&
              (!meLid || normalizeJidSafe(d.jid) !== meLid),
          )
          .map((d) => d.jid),
      ),
    );

    if (targetDeviceJids.length === 0) return;

    const unreachableDevices: Record<string, boolean> = {};
    const CHUNK_SIZE = 15;
    for (let i = 0; i < targetDeviceJids.length; i += CHUNK_SIZE) {
      if (this.sock !== sock || this.isIntentionalClose || this.isTransportClosed(sock)) {
        return;
      }
      const chunk = targetDeviceJids.slice(i, i + CHUNK_SIZE);
      try {
        await withTimeout(sock.assertSessions(chunk, false), 8_000, 'assertSessions batch timeout');
      } catch {
        // Isolate the exact dead/invalid device(s) inside this chunk so valid group members still receive
        for (const deviceJid of chunk) {
          try {
            const valid = await sock.signalRepository?.validateSession?.(deviceJid);
            if (valid?.exists) continue;
            await withTimeout(sock.assertSessions([deviceJid], false), 4_000, 'assertSessions single timeout');
          } catch {
            unreachableDevices[deviceJid] = true;
          }
        }
      }
    }

    if (Object.keys(unreachableDevices).length > 0 && sock.authState?.keys) {
      try {
        const existingMem = await sock.authState.keys.get('sender-key-memory', [jid]);
        const mergedMem = {
          ...(existingMem[jid] || {}),
          ...unreachableDevices,
        };
        await sock.authState.keys.set({ 'sender-key-memory': { [jid]: mergedMem } });
      } catch {
        // ignore sender-key-memory update error
      }
    }
  }

  private async healGroupSendState(
    sock: WASocket,
    jid: string,
    err: unknown,
  ): Promise<GroupMetadata | undefined> {
    if (!jid.endsWith('@g.us') || this.sock !== sock || this.isIntentionalClose || this.isTransportClosed(sock)) {
      return undefined;
    }

    this.groupMetadataCache.delete(jid);
    const freshMeta = await this.getOrFetchGroupMetadata(sock, jid, true);

    if (sock.authState?.keys) {
      try {
        await sock.authState.keys.set({ 'sender-key-memory': { [jid]: null } });
      } catch {
        // ignore sender-key-memory reset error
      }

      if (this.isGroupRetryableSendError(err) && sock.signalRepository) {
        const ownKeyDeletes: Record<string, null> = {};
        for (const selfJid of [sock.user?.id, (sock.user as { lid?: string } | undefined)?.lid]) {
          if (!selfJid) continue;
          try {
            const addr = sock.signalRepository.jidToSignalProtocolAddress(selfJid);
            if (addr) {
              ownKeyDeletes[`${jid}::${addr}`] = null;
            }
          } catch {
            // ignore address formatting error
          }
        }
        if (Object.keys(ownKeyDeletes).length > 0) {
          try {
            await sock.authState.keys.set({ 'sender-key': ownKeyDeletes });
          } catch {
            // ignore sender-key delete error
          }
        }
      }
    }

    await this.prepareGroupSessionsSafely(sock, jid, freshMeta);
    return freshMeta;
  }

  private async sendWithGroupRecovery<T>(
    sock: WASocket,
    jid: string,
    runner: (opts: {
      userJid: string;
      ephemeralExpiration?: number;
      useCachedGroupMetadata: boolean;
      attempt: number;
    }) => Promise<T>,
  ): Promise<T> {
    const isGroup = jid.endsWith('@g.us');
    let groupMeta = isGroup ? await this.getOrFetchGroupMetadata(sock, jid) : undefined;
    const toOpts = (meta: GroupMetadata | undefined, useCachedGroupMetadata: boolean, attempt: number) => ({
      userJid: isGroup ? resolveGroupUserJid(sock, meta) : sock.user?.id || '',
      ephemeralExpiration:
        isGroup && meta?.ephemeralDuration && meta.ephemeralDuration > 0
          ? meta.ephemeralDuration
          : undefined,
      useCachedGroupMetadata,
      attempt,
    });

    try {
      return await runner(toOpts(groupMeta, true, 0));
    } catch (err) {
      if (
        !isGroup ||
        this.isIntentionalClose ||
        this.sock !== sock ||
        this.isTransportClosed(sock) ||
        this.isSocketConnectionError(err)
      ) {
        throw err;
      }

      const healedMeta = await this.healGroupSendState(sock, jid, err);
      if (healedMeta) {
        groupMeta = healedMeta;
      }
      return await runner(toOpts(groupMeta, false, 1));
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearConnectingTimer(): void {
    if (this.connectingTimer) {
      clearTimeout(this.connectingTimer);
      this.connectingTimer = null;
    }
  }

  private clearConnectionStableTimer(): void {
    if (this.connectionStableTimer) {
      clearTimeout(this.connectionStableTimer);
      this.connectionStableTimer = null;
    }
  }

  private clearAuthSyncTimer(): void {
    if (this.authSyncTimer) {
      clearTimeout(this.authSyncTimer);
      this.authSyncTimer = null;
    }
  }

  private scheduleAuthSyncNotification(): void {
    if (this.status !== 'connected') return;
    if (this.authSyncTimer) return;
    const elapsed =
      this.lastAuthSyncEmittedAt > 0
        ? Date.now() - this.lastAuthSyncEmittedAt
        : AUTH_SYNC_THROTTLE_MS;
    const delayMs = elapsed >= AUTH_SYNC_THROTTLE_MS ? 2_500 : AUTH_SYNC_THROTTLE_MS - elapsed;
    this.authSyncTimer = setTimeout(() => {
      this.authSyncTimer = null;
      if (this.status === 'connected' && this.hasRegisteredSession()) {
        this.lastAuthSyncEmittedAt = Date.now();
        this.cachedAuthBundle = null;
        this.authSyncVersion += 1;
        this.emitUpdate();
      }
    }, delayMs);
    this.authSyncTimer.unref?.();
  }

  private queueSaveCreds(expectedGen: number, fn: () => Promise<void>): Promise<void> {
    const next = this.activeSaveCredsQueue
      .then(async () => {
        if (expectedGen !== this.generation) return;
        await fn();
      })
      .catch((err) => {
        console.error('[FigZap] Falha ao salvar credenciais:', err);
      });
    this.activeSaveCredsQueue = next;
    return next;
  }

  private stopHealthWatchdog(): void {
    if (this.healthWatchdogTimer) {
      clearInterval(this.healthWatchdogTimer);
      this.healthWatchdogTimer = null;
    }
    this.consecutiveWatchdogFailures = 0;
  }

  private startHealthWatchdog(sock: WASocket, myGen: number): void {
    this.stopHealthWatchdog();
    const now = Date.now();
    this.lastSocketActivityAt = now;
    this.lastHealthPingOkAt = now;
    this.healthWatchdogTimer = setInterval(() => {
      void this.runHealthCheck(sock, myGen);
    }, WATCHDOG_INTERVAL_MS);
  }

  private async runHealthCheck(sock: WASocket, myGen: number): Promise<void> {
    if (myGen !== this.generation || this.isIntentionalClose || this.sock !== sock) {
      return;
    }
    if (this.status !== 'connected') {
      return;
    }

    if (this.isTransportClosed(sock)) {
      console.warn('[FigZap Watchdog] WebSocket fechado silenciosamente; reconectando...');
      this.recoverDeadSocket(sock, true);
      return;
    }

    const now = Date.now();
    const idleMs = now - this.lastSocketActivityAt;
    const sincePingOkMs = now - this.lastHealthPingOkAt;
    if (idleMs < WATCHDOG_IDLE_PROBE_MS && sincePingOkMs < WATCHDOG_HEARTBEAT_MAX_MS) {
      return;
    }

    try {
      await withTimeout(
        sock.query({
          tag: 'iq',
          attrs: {
            id: sock.generateMessageTag(),
            to: S_WHATSAPP_NET,
            type: 'get',
            xmlns: 'w:p',
          },
          content: [{ tag: 'ping', attrs: {} }],
        }),
        WATCHDOG_PING_TIMEOUT_MS,
        'watchdog ping timeout',
      );
      if (myGen !== this.generation || this.isIntentionalClose || this.sock !== sock) {
        return;
      }
      this.consecutiveWatchdogFailures = 0;
      const ackNow = Date.now();
      this.lastSocketActivityAt = ackNow;
      this.lastHealthPingOkAt = ackNow;
    } catch {
      if (myGen !== this.generation || this.isIntentionalClose || this.sock !== sock) {
        return;
      }
      this.consecutiveWatchdogFailures += 1;
      if (this.consecutiveWatchdogFailures >= 3 || this.isTransportClosed(sock)) {
        console.warn(
          `[FigZap Watchdog] Socket sem resposta após ${this.consecutiveWatchdogFailures} pings; reiniciando sessão...`,
        );
        this.recordDiagnostic(
          'warn',
          'connection',
          'WhatsApp parou de responder aos testes de conexão — reiniciando automaticamente.',
          `${this.consecutiveWatchdogFailures} pings sem resposta`,
        );
        this.recoverDeadSocket(sock, true);
      }
    }
  }

  private async ensurePreKeyIntegrityOnConnect(sock: WASocket, expectedGen: number): Promise<void> {
    if (
      expectedGen !== this.generation ||
      this.sock !== sock ||
      this.isIntentionalClose ||
      this.preKeyIntegrityCheckedForSock.has(sock)
    ) {
      return;
    }
    this.preKeyIntegrityCheckedForSock.add(sock);

    try {
      const nextPreKeyId = Number(sock.authState?.creds?.nextPreKeyId || 0);
      if (!Number.isFinite(nextPreKeyId) || nextPreKeyId <= 100) {
        return;
      }

      const entries = await fs.promises.readdir(AUTH_DIR);
      const localPreKeyCount = entries.filter(
        (name) => name.startsWith('pre-key-') && name.endsWith('.json'),
      ).length;

      // Detect partial backups created before full pre-key retention so peers get valid keys immediately
      if (localPreKeyCount < 60 && typeof sock.uploadPreKeys === 'function') {
        console.info(
          `[FigZap] Detectadas apenas ${localPreKeyCount} pre-keys locais (nextPreKeyId=${nextPreKeyId}); enviando novo lote ao WhatsApp...`,
        );
        await withTimeout(sock.uploadPreKeys(100), 15_000, 'uploadPreKeys integrity timeout');
        if (expectedGen === this.generation && !this.isIntentionalClose) {
          this.scheduleAuthSyncNotification();
        }
      }
    } catch {
      // Non-fatal: Baileys already runs uploadPreKeysToServerIfRequired during connect
    }
  }

  private async flushAndDisposeFastAuth(flush = true): Promise<void> {
    const fastAuth = this.activeFastAuth;
    this.activeFastAuth = null;
    if (!fastAuth) return;
    if (flush) {
      await withTimeout(fastAuth.flush(), 3_000, 'fastAuth flush timeout').catch(() => {});
    }
    fastAuth.dispose();
  }

  private wipeAuthDir(): void {
    if (this.activeFastAuth) {
      this.activeFastAuth.dispose();
      this.activeFastAuth = null;
    }
    this.cachedHasDiskSession = false;
    this.cachedAuthBundle = null;
    this.signalKeyCache.flushAll();
    this.userDevicesCache.flushAll();
    this.groupMetadataCache.clear();
    this.peerSessionHealAt.clear();
    this.peerCorruptHistory.clear();
    this.chatClearAnchors.clear();
    try {
      if (fs.existsSync(AUTH_DIR)) {
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
      }
      fs.mkdirSync(AUTH_DIR, { recursive: true });
    } catch {
      // ignore fs cleanup error
    }
  }

  hasRegisteredSession(forceRefresh = false): boolean {
    if (!forceRefresh && this.cachedHasDiskSession !== null) {
      return this.cachedHasDiskSession;
    }
    try {
      const credsPath = path.join(AUTH_DIR, 'creds.json');
      if (!fs.existsSync(credsPath)) {
        this.cachedHasDiskSession = false;
        return false;
      }
      const creds = JSON.parse(fs.readFileSync(credsPath, 'utf-8')) as {
        registered?: boolean;
        me?: { id?: string };
        account?: unknown;
      };
      const authed = isCredsAuthenticated(creds);
      this.cachedHasDiskSession = authed;
      return authed;
    } catch {
      this.cachedHasDiskSession = false;
      return false;
    }
  }

  private selectAuthBackupEntries(entries: string[]): string[] {
    const coreFiles: string[] = [];
    const preKeys: Array<{ name: string; num: number }> = [];

    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      if (name.startsWith('pre-key-')) {
        const numMatch = /(\d+)\.json$/.exec(name);
        preKeys.push({ name, num: numMatch ? Number(numMatch[1]) : 0 });
      } else {
        coreFiles.push(name);
      }
    }

    if (preKeys.length <= MAX_BACKUP_PREKEYS) {
      return [...coreFiles, ...preKeys.map((p) => p.name)];
    }

    preKeys.sort((a, b) => b.num - a.num);
    return [...coreFiles, ...preKeys.slice(0, MAX_BACKUP_PREKEYS).map((p) => p.name)];
  }

  async exportAuthBundleAsync(): Promise<{
    files: Record<string, string>;
    phone: string | null;
    name: string | null;
  } | null> {
    if (
      this.cachedAuthBundle &&
      Date.now() - this.cachedAuthBundle.createdAt < AUTH_BUNDLE_CACHE_TTL_MS
    ) {
      return this.cachedAuthBundle.data;
    }

    await this.activeSaveCredsQueue.catch(() => {});
    await this.activeFastAuth?.flush().catch(() => {});
    if (!this.hasRegisteredSession()) {
      return null;
    }

    let entries: string[];
    try {
      entries = await fs.promises.readdir(AUTH_DIR);
    } catch {
      return null;
    }

    const selected = this.selectAuthBackupEntries(entries);
    const files: Record<string, string> = {};

    // Read auth files asynchronously in batches so Node's event loop stays responsive
    const BATCH_SIZE = 64;
    for (let i = 0; i < selected.length; i += BATCH_SIZE) {
      const batch = selected.slice(i, i + BATCH_SIZE);
      await Promise.all(
        batch.map(async (name) => {
          const fullPath = path.join(AUTH_DIR, name);
          try {
            const st = await fs.promises.stat(fullPath);
            if (st.isFile()) {
              files[name] = await fs.promises.readFile(fullPath, 'utf-8');
            }
          } catch {
            // ignore file removed concurrently during Signal ratchet
          }
        }),
      );
    }

    if (!files['creds.json']) return null;
    const bundle = {
      files,
      phone: this.connectedPhone,
      name: this.connectedName,
    };
    this.cachedAuthBundle = { data: bundle, createdAt: Date.now() };
    return bundle;
  }

  exportAuthBundle(): { files: Record<string, string>; phone: string | null; name: string | null } | null {
    if (
      this.cachedAuthBundle &&
      Date.now() - this.cachedAuthBundle.createdAt < AUTH_BUNDLE_CACHE_TTL_MS
    ) {
      return this.cachedAuthBundle.data;
    }
    if (!this.hasRegisteredSession() || !fs.existsSync(AUTH_DIR)) {
      return null;
    }
    const files: Record<string, string> = {};
    const selected = this.selectAuthBackupEntries(fs.readdirSync(AUTH_DIR));
    for (const name of selected) {
      const fullPath = path.join(AUTH_DIR, name);
      try {
        if (fs.statSync(fullPath).isFile()) {
          files[name] = fs.readFileSync(fullPath, 'utf-8');
        }
      } catch {
        // ignore missing file
      }
    }
    if (!files['creds.json']) return null;
    const bundle = {
      files,
      phone: this.connectedPhone,
      name: this.connectedName,
    };
    this.cachedAuthBundle = { data: bundle, createdAt: Date.now() };
    return bundle;
  }

  async restoreAuthBundle(files: Record<string, string>): Promise<void> {
    if (!files || typeof files !== 'object' || typeof files['creds.json'] !== 'string') {
      throw new Error('Backup de sessão inválido (creds.json ausente).');
    }
    let parsedCreds: { registered?: boolean; me?: { id?: string }; account?: unknown } | null = null;
    try {
      parsedCreds = JSON.parse(files['creds.json']) as {
        registered?: boolean;
        me?: { id?: string };
        account?: unknown;
      };
    } catch {
      throw new Error('Arquivo creds.json do backup está corrompido.');
    }
    if (!isCredsAuthenticated(parsedCreds)) {
      throw new Error('Sessão salva não estava autenticada.');
    }

    this.pauseAutoRestore = false;
    this.sessionInvalidated = false;
    this.reconnectAttempts = 0;
    this.restartRequiredCount = 0;
    this.badSessionCount = 0;
    this.connectionReplacedCount = 0;
    await this.closeCurrentSocketSilently(true);
    await this.activeSaveCredsQueue.catch(() => {});
    this.wipeAuthDir();

    const writeTasks: Array<Promise<void>> = [];
    for (const [name, content] of Object.entries(files)) {
      if (
        !name ||
        typeof content !== 'string' ||
        !name.endsWith('.json') ||
        name.includes('/') ||
        name.includes('\\') ||
        name.includes('..') ||
        name.includes('\0') ||
        path.basename(name) !== name
      ) {
        continue;
      }
      writeTasks.push(fs.promises.writeFile(path.join(AUTH_DIR, name), content, 'utf-8'));
    }
    await Promise.all(writeTasks);
    this.cachedHasDiskSession = true;
    await this.startSocket({ mode: 'resume' });
  }

  private startSupervisor(): void {
    if (this.supervisorTimer) {
      clearInterval(this.supervisorTimer);
    }
    this.supervisorTimer = setInterval(() => {
      this.runSupervisorCheck();
    }, SUPERVISOR_INTERVAL_MS);
    this.supervisorTimer.unref();
  }

  private runSupervisorCheck(): void {
    if (this.isIntentionalClose || this.pauseAutoRestore || this.sessionInvalidated) {
      return;
    }
    if (!this.hasRegisteredSession()) {
      return;
    }
    if ((this.status === 'disconnected' || this.status === 'error') && !this.reconnectTimer) {
      console.warn(
        `[FigZap Supervisor] Sessão salva encontrada em estado ${this.status}; retomando conexão automaticamente...`,
      );
      void this.startSocket({ mode: 'resume' });
      return;
    }
    if (
      this.status === 'connecting' &&
      !this.reconnectTimer &&
      this.connectingStartedAt > 0 &&
      Date.now() - this.connectingStartedAt > CONNECTING_SUPERVISOR_MAX_MS
    ) {
      console.warn('[FigZap Supervisor] Conexão presa em connecting; reiniciando socket...');
      void this.startSocket({ mode: 'resume' });
      return;
    }
    if (this.status === 'connected' && (!this.sock || this.isTransportClosed(this.sock))) {
      console.warn('[FigZap Supervisor] Sessão conectada com transporte fechado; recuperando...');
      this.recordDiagnostic(
        'warn',
        'connection',
        'Conexão caiu silenciosamente — retomando sessão.',
        'WebSocket fechado enquanto painel indicava conectado',
      );
      if (this.sock) {
        this.recoverDeadSocket(this.sock, true);
      } else {
        void this.startSocket({ mode: 'resume' });
      }
      return;
    }
    const now = Date.now();
    if (
      this.status === 'connected' &&
      this.sock &&
      now - this.lastHealthPingOkAt > 75_000 &&
      now - this.lastSocketActivityAt > 45_000
    ) {
      console.warn('[FigZap Supervisor] Sessão sem atividade/ping há mais de 45s; reiniciando socket...');
      this.recordDiagnostic(
        'warn',
        'connection',
        'Bot travado sem resposta há mais de 45s — reiniciando conexão.',
        `Último ping OK há ${Math.round((now - this.lastHealthPingOkAt) / 1000)}s`,
      );
      this.recoverDeadSocket(this.sock, true);
    }
  }

  async shutdownForExit(): Promise<void> {
    this.autoClearScheduler.stop();
    if (this.supervisorTimer) {
      clearInterval(this.supervisorTimer);
      this.supervisorTimer = null;
    }
    if (this.emitUpdateTimer) {
      clearTimeout(this.emitUpdateTimer);
      this.emitUpdateTimer = null;
    }
    await this.closeCurrentSocketSilently(true, false);
    await this.flushAndDisposeFastAuth(true);
    await withTimeout(this.activeSaveCredsQueue, 2_000, 'saveCreds shutdown timeout').catch(() => {});
    configStore.flushSync();
  }

  async initOnBoot(): Promise<void> {
    this.startSupervisor();
    if (this.hasRegisteredSession()) {
      this.recordDiagnostic(
        'info',
        'system',
        'Servidor iniciado com sessão salva no disco — conectando automaticamente.',
      );
      this.pauseAutoRestore = false;
      this.sessionInvalidated = false;
      this.connectionReplacedCount = 0;
      await this.startSocket({ mode: 'resume' });
    } else {
      this.recordDiagnostic(
        'info',
        'system',
        'Servidor iniciado sem sessão local no disco (novo boot ou reinício na nuvem).',
        'Aguardando pareamento ou restauração automática pelo navegador.',
      );
    }
  }

  async reconnectSavedSession(force = true): Promise<void> {
    if (!this.hasRegisteredSession()) {
      throw new Error('Nenhuma sessão salva encontrada no servidor. Faça o pareamento ou restaure um backup.');
    }
    if (!force && this.status === 'connected' && this.sock && !this.isTransportClosed(this.sock)) {
      this.emitUpdate(true);
      return;
    }
    this.clearReconnectTimer();
    this.clearConnectingTimer();
    this.pauseAutoRestore = false;
    this.sessionInvalidated = false;
    this.reconnectAttempts = 0;
    this.restartRequiredCount = 0;
    this.badSessionCount = 0;
    this.connectionReplacedCount = 0;
    this.consecutiveWatchdogFailures = 0;
    this.consecutiveSendTimeouts = 0;
    this.consecutiveCiphertextErrors = 0;
    this.firstCiphertextErrorAt = 0;
    this.pendingPairingPhone = null;
    this.lastError = null;
    this.recordDiagnostic(
      'info',
      'connection',
      'Reconexão manual solicitada pelo painel — reiniciando conexão com o WhatsApp.',
    );
    await this.startSocket({ mode: 'resume' });
  }

  async connectWithQr(): Promise<void> {
    this.clearReconnectTimer();
    this.clearConnectingTimer();
    this.pauseAutoRestore = false;
    this.sessionInvalidated = false;
    this.reconnectAttempts = 0;
    this.restartRequiredCount = 0;
    this.badSessionCount = 0;
    this.connectionReplacedCount = 0;
    this.pendingPairingPhone = null;
    this.pairingCode = null;
    this.pairingPhone = null;
    await this.startSocket({ mode: 'qr', wipeAuth: 'ifUnregistered' });
  }

  async connectWithPairingCode(rawPhone: string): Promise<string> {
    const digits = rawPhone.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) {
      throw new Error('Informe o número completo com DDI e DDD (ex: 5511999999999).');
    }

    this.clearReconnectTimer();
    this.clearConnectingTimer();
    this.pauseAutoRestore = false;
    this.sessionInvalidated = false;
    this.reconnectAttempts = 0;
    this.restartRequiredCount = 0;
    this.badSessionCount = 0;
    this.connectionReplacedCount = 0;
    this.pendingPairingPhone = digits;
    this.pairingPhone = `+${digits}`;
    this.pairingCode = null;
    this.qrDataUrl = null;
    this.lastError = null;

    // Pairing code requires a fresh unregistered session, wiped after tearing down any old socket
    await this.startSocket({ mode: 'pairing', phoneDigits: digits, wipeAuth: 'always' });

    if (this.pairingCode) {
      return this.pairingCode;
    }
    if (this.status === 'error' && this.lastError) {
      throw new Error(this.lastError);
    }

    // Wait up to 20 seconds for Baileys to return the pairing code
    return new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.off('state', onState);
        reject(
          new Error(
            this.lastError || 'Tempo esgotado ao aguardar o código de pareamento do WhatsApp.',
          ),
        );
      }, 20_000);
      timeout.unref?.();

      const onState = (snapshot: BotStateSnapshot) => {
        if (snapshot.pairingCode) {
          clearTimeout(timeout);
          this.off('state', onState);
          resolve(snapshot.pairingCode);
        } else if (snapshot.status === 'error' && snapshot.lastError) {
          clearTimeout(timeout);
          this.off('state', onState);
          reject(new Error(snapshot.lastError));
        }
      };

      if (this.pairingCode) {
        clearTimeout(timeout);
        resolve(this.pairingCode);
        return;
      }
      if (this.status === 'error' && this.lastError) {
        clearTimeout(timeout);
        reject(new Error(this.lastError));
        return;
      }

      this.on('state', onState);
    });
  }

  async disconnect(logout = false): Promise<void> {
    this.autoClearScheduler.stop();
    this.clearReconnectTimer();
    this.clearConnectingTimer();
    this.clearConnectionStableTimer();
    this.clearAuthSyncTimer();
    this.clearPendingWelcomeBatches();
    this.stopHealthWatchdog();
    this.isIntentionalClose = true;
    this.pauseAutoRestore = true;
    if (logout) {
      this.sessionInvalidated = true;
    }
    this.generation += 1;
    this.reconnectAttempts = 0;
    this.restartRequiredCount = 0;
    this.badSessionCount = 0;
    this.connectionReplacedCount = 0;
    this.pendingPairingPhone = null;
    this.pairingRequestedForSocket = false;
    this.groupSendQueues.clear();
    this.clearQueue();

    const currentSock = this.sock;
    this.sock = null;

    if (currentSock) {
      try {
        if (logout) {
          await withTimeout(currentSock.logout(), 5_000, 'logout timeout');
        } else {
          currentSock.end(undefined);
        }
      } catch {
        try {
          currentSock.end(undefined);
        } catch {
          // ignore
        }
      }
      this.lastSocketClosedAt = Date.now();
    }

    await this.flushAndDisposeFastAuth(!logout);
    await this.activeSaveCredsQueue.catch(() => {});
    if (logout) {
      this.wipeAuthDir();
    }

    this.status = 'disconnected';
    this.qrDataUrl = null;
    this.pairingCode = null;
    this.pairingPhone = null;
    this.connectedPhone = null;
    this.connectedName = null;
    this.lastError = null;
    this.emitUpdate();
  }

  private async closeCurrentSocketSilently(
    bumpGeneration = true,
    preserveQueue = false,
  ): Promise<void> {
    this.autoClearScheduler.stop();
    this.clearReconnectTimer();
    this.clearConnectingTimer();
    this.clearConnectionStableTimer();
    this.clearAuthSyncTimer();
    this.clearPendingWelcomeBatches();
    this.stopHealthWatchdog();
    this.isIntentionalClose = true;
    if (bumpGeneration) {
      this.generation += 1;
    }
    if (preserveQueue) {
      this.requeueInterruptedJobsForResume();
    } else {
      this.clearQueue();
    }
    this.groupMetadataInFlight.clear();
    this.groupSendQueues.clear();
    const currentSock = this.sock;
    this.sock = null;
    if (currentSock) {
      try {
        currentSock.ev.removeAllListeners('creds.update');
        currentSock.ev.removeAllListeners('connection.update');
        currentSock.ev.removeAllListeners('messages.upsert');
        currentSock.ev.removeAllListeners('messages.update');
        currentSock.ev.removeAllListeners('messaging-history.set');
        currentSock.ev.removeAllListeners('chats.upsert');
        currentSock.ev.removeAllListeners('group-participants.update');
        currentSock.ev.removeAllListeners('groups.update');
        currentSock.ev.removeAllListeners('groups.upsert');

        const wsWrapper = currentSock.ws as unknown as {
          isClosed?: boolean;
          socket?: { terminate?: () => void };
          once?: (event: string, fn: () => void) => void;
          off?: (event: string, fn: () => void) => void;
        } | undefined;

        const wsClosedPromise = new Promise<void>((resolve) => {
          if (!wsWrapper || wsWrapper.isClosed) {
            resolve();
            return;
          }
          const onClose = () => {
            wsWrapper.off?.('close', onClose);
            resolve();
          };
          wsWrapper.once?.('close', onClose);
          setTimeout(() => {
            wsWrapper.off?.('close', onClose);
            resolve();
          }, 1_300);
        });

        const endPromise = Promise.resolve(currentSock.end(undefined)).catch(() => {});
        await Promise.race([
          endPromise,
          new Promise<void>((resolve) => {
            setTimeout(() => {
              try {
                if (wsWrapper && !wsWrapper.isClosed) {
                  wsWrapper.socket?.terminate?.();
                }
              } catch {
                // ignore terminate errors
              }
              resolve();
            }, 800);
          }),
        ]);
        await wsClosedPromise;
        this.lastSocketClosedAt = Date.now();
      } catch {
        // ignore
      }
    }
    await this.flushAndDisposeFastAuth(true);
  }

  private readPersistedWaVersion(): { version: [number, number, number]; fetchedAt: number } | null {
    try {
      if (!fs.existsSync(WA_VERSION_CACHE_FILE)) return null;
      const parsed = JSON.parse(fs.readFileSync(WA_VERSION_CACHE_FILE, 'utf-8')) as {
        version?: unknown;
        fetchedAt?: unknown;
      };
      if (
        Array.isArray(parsed?.version) &&
        parsed.version.length === 3 &&
        parsed.version.every((n) => typeof n === 'number' && Number.isFinite(n)) &&
        typeof parsed.fetchedAt === 'number'
      ) {
        return {
          version: [parsed.version[0], parsed.version[1], parsed.version[2]],
          fetchedAt: parsed.fetchedAt,
        };
      }
    } catch {
      // ignore corrupted version cache
    }
    return null;
  }

  private async fetchAndPersistWaVersion(timeoutMs = 2_500): Promise<[number, number, number] | null> {
    try {
      const waWeb = await withTimeout(
        fetchLatestWaWebVersion({ signal: AbortSignal.timeout(timeoutMs) }),
        timeoutMs + 300,
        'wa web version fetch timeout',
      );
      if (waWeb.isLatest && Array.isArray(waWeb.version) && waWeb.version.length === 3) {
        const version: [number, number, number] = [
          waWeb.version[0],
          waWeb.version[1],
          waWeb.version[2],
        ];
        const entry = { version, fetchedAt: Date.now() };
        this.cachedBaileysVersion = entry;
        void fs.promises
          .mkdir(DATA_DIR, { recursive: true })
          .then(() => fs.promises.writeFile(WA_VERSION_CACHE_FILE, JSON.stringify(entry), 'utf-8'))
          .catch(() => {});
        return version;
      }
    } catch {
      // ignore network/timeout errors and fall back to cached/bundled version
    }
    return null;
  }

  private async getBaileysVersion(): Promise<[number, number, number]> {
    const now = Date.now();
    if (!this.cachedBaileysVersion) {
      const diskEntry = this.readPersistedWaVersion();
      if (diskEntry) {
        this.cachedBaileysVersion = diskEntry;
      }
    }

    if (this.cachedBaileysVersion) {
      if (now - this.cachedBaileysVersion.fetchedAt >= VERSION_CACHE_TTL_MS) {
        // Return cached version immediately to avoid blocking socket boot, refresh in background
        void this.fetchAndPersistWaVersion(2_500);
      }
      return this.cachedBaileysVersion.version;
    }

    const fetched = await this.fetchAndPersistWaVersion(2_500);
    return fetched ?? [2, 3000, 1057625226];
  }

  private startSocket(options: {
    mode: 'qr' | 'pairing' | 'resume';
    phoneDigits?: string;
    wipeAuth?: 'always' | 'ifUnregistered';
  }): Promise<void> {
    // Bump generation synchronously so any older pending or in-flight start bails out immediately
    this.generation += 1;
    const requestedGen = this.generation;
    const task = this.socketStartQueue.then(async () => {
      if (requestedGen !== this.generation) return;
      await this.startSocketInternal(options, requestedGen);
    });
    this.socketStartQueue = task.catch(() => {});
    return task;
  }

  private async startSocketInternal(
    options: {
      mode: 'qr' | 'pairing' | 'resume';
      phoneDigits?: string;
      wipeAuth?: 'always' | 'ifUnregistered';
    },
    requestedGen: number,
  ): Promise<void> {
    const preserveQueue =
      options.mode === 'resume' && !options.wipeAuth && this.hasRegisteredSession();
    await this.closeCurrentSocketSilently(false, preserveQueue);
    if (requestedGen !== this.generation) {
      // Another startSocket or disconnect call superseded this start while tearing down
      return;
    }

    const myGen = requestedGen;
    this.isIntentionalClose = false;
    this.pairingRequestedForSocket = false;
    if (options.mode === 'pairing' && options.phoneDigits) {
      this.pendingPairingPhone = options.phoneDigits;
      this.pairingPhone = `+${options.phoneDigits}`;
    } else if (options.mode === 'qr') {
      this.pendingPairingPhone = null;
      this.pairingPhone = null;
    }
    this.status = 'connecting';
    this.connectingStartedAt = Date.now();
    this.lastError = null;
    if (options.mode === 'qr') {
      this.qrDataUrl = null;
      this.pairingCode = null;
    }
    this.emitUpdate();

    if (options.mode === 'resume') {
      this.clearConnectingTimer();
      this.connectingTimer = setTimeout(() => {
        if (
          myGen === this.generation &&
          !this.isIntentionalClose &&
          this.status === 'connecting' &&
          this.hasRegisteredSession()
        ) {
          console.warn('[FigZap] Conexão travada em connecting; reiniciando socket...');
          void this.startSocket({ mode: 'resume' });
        }
      }, CONNECTING_STALL_TIMEOUT_MS);
    }

    try {
      // Brief cooldown after tearing down a prior socket so WhatsApp closes it cleanly before we reconnect
      if (options.mode === 'resume' && this.lastSocketClosedAt > 0) {
        const sinceCloseMs = Date.now() - this.lastSocketClosedAt;
        if (sinceCloseMs < RECONNECT_CLOSE_COOLDOWN_MS) {
          await new Promise((r) => setTimeout(r, RECONNECT_CLOSE_COOLDOWN_MS - sinceCloseMs));
        }
        if (myGen !== this.generation) return;
      }

      await withTimeout(this.activeSaveCredsQueue, 5_000, 'saveCreds timeout').catch(() => {});
      if (myGen !== this.generation) return;

      if (
        options.wipeAuth === 'always' ||
        (options.wipeAuth === 'ifUnregistered' && !this.hasRegisteredSession())
      ) {
        this.wipeAuthDir();
      }

      // Clear per-connection caches so stale Signal ratchets or device lists from a dead socket never persist
      this.signalKeyCache.flushAll();
      this.userDevicesCache.flushAll();
      this.peerCorruptHistory.clear();

      const baseAuth = await useMultiFileAuthState(AUTH_DIR);
      const fastAuth = wrapFastMultiFileAuthState(baseAuth, {
        onMutation: (categories) => {
          if (myGen !== this.generation || this.isIntentionalClose) return;
          this.cachedAuthBundle = null;
          if (
            categories.some(
              (c) =>
                c === 'session' ||
                c === 'pre-key' ||
                c === 'lid-mapping' ||
                c === 'sender-key' ||
                c === 'device-list',
            )
          ) {
            this.scheduleAuthSyncNotification();
          }
        },
      });
      if (myGen !== this.generation) {
        fastAuth.dispose();
        return;
      }
      this.activeFastAuth = fastAuth;
      const { state, saveCreds } = fastAuth;
      const version = await this.getBaileysVersion();

      if (myGen !== this.generation) {
        await this.flushAndDisposeFastAuth(false);
        return;
      }

      const sock = makeWASocket({
        version,
        logger,
        printQRInTerminal: false,
        browser: Browsers.ubuntu('Chrome'),
        agent: WA_WS_HTTPS_AGENT,
        fetchAgent: WA_SOCKET_HTTPS_AGENT,
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, logger, this.signalKeyCache),
        },
        userDevicesCache: this.userDevicesCache,
        markOnlineOnConnect: false,
        connectTimeoutMs: 25_000,
        defaultQueryTimeoutMs: 30_000,
        keepAliveIntervalMs: 20_000,
        retryRequestDelayMs: 250,
        maxMsgRetryCount: 5,
        emitOwnEvents: false,
        transactionOpts: { maxCommitRetries: 3, delayBetweenTriesMs: 250 },
        syncFullHistory: false,
        shouldSyncHistoryMessage: ({ syncType }) => shouldSyncFigZapHistoryMessage(syncType),
        enableAutoSessionRecreation: true,
        enableRecentMessageCache: true,
        generateHighQualityLinkPreview: false,
        shouldIgnoreJid: (jid) =>
          !jid ||
          jid === 'status@broadcast' ||
          jid.endsWith('@newsletter') ||
          jid.endsWith('@broadcast'),
        getMessage: async (key) => {
          if (!key?.id) return undefined;
          const entry = this.sentMessageStore.get(key.id);
          return entry?.message;
        },
        cachedGroupMetadata: async (jid) => {
          return this.getOrFetchGroupMetadata(this.sock, jid);
        },
      });

      this.sock = sock;

      // Track any incoming frame/pong and server ACK errors on the underlying Baileys WebSocket client
      const wsEmitter = (sock as {
        ws?: {
          on?: (event: string, fn: (...args: unknown[]) => void) => void;
          once?: (event: string, fn: () => void) => void;
        };
      }).ws;
      const markAlive = () => {
        if (myGen !== this.generation) return;
        this.lastSocketActivityAt = Date.now();
        this.consecutiveWatchdogFailures = 0;
      };
      const onWsOpen = () => {
        markAlive();
        this.enableTcpKeepAlive(sock);
      };
      const onWsClose = () => {
        const closeTimer = setTimeout(() => {
          if (
            myGen === this.generation &&
            !this.isIntentionalClose &&
            !this.reconnectTimer &&
            this.isTransportClosed(sock) &&
            (this.status === 'connected' ||
              (this.status === 'connecting' && this.hasRegisteredSession()))
          ) {
            console.warn('[FigZap] WebSocket fechado sem evento close; recuperando...');
            this.recordDiagnostic(
              'warn',
              'connection',
              'WebSocket fechou inesperadamente — reconectando.',
            );
            this.recoverDeadSocket(sock, true);
          }
        }, 3_000);
        closeTimer.unref?.();
      };
      const onAckErrorFrame = (nodeUnknown: unknown) => {
        if (myGen !== this.generation || this.isIntentionalClose) return;
        const node = nodeUnknown as { attrs?: Record<string, string> } | undefined;
        const errCode = node?.attrs?.error;
        if (!errCode) return;
        const msgId = node?.attrs?.id || '';
        const target = node?.attrs?.from || node?.attrs?.to || '';
        const targetLabel = target
          ? formatDiagnosticSourceLabel(
              target,
              undefined,
              target.endsWith('@g.us') ? this.groupMetadataCache.get(target)?.meta.subject : undefined,
            )
          : '';
        console.warn(`[FigZap] ACK de erro do WhatsApp (error=${errCode}, msgId=${msgId}, chat=${target}).`);
        this.recordDiagnostic(
          'error',
          'whatsapp',
          `WhatsApp retornou erro de entrega (código ${errCode}).`,
          targetLabel ? `Destino: ${targetLabel}` : `ID: ${msgId}`,
        );
      };
      wsEmitter?.on?.('frame', markAlive);
      wsEmitter?.on?.('pong', markAlive);
      wsEmitter?.on?.('CB:ack,class:message', onAckErrorFrame);
      wsEmitter?.on?.('open', onWsOpen);
      wsEmitter?.once?.('close', onWsClose);

      sock.ev.on('creds.update', () => {
        this.lastSocketActivityAt = Date.now();
        if (isCredsAuthenticated(sock.authState?.creds)) {
          this.cachedHasDiskSession = true;
        }
        void this.queueSaveCreds(myGen, () => saveCreds()).then(() => {
          if (myGen === this.generation && !this.isIntentionalClose) {
            this.hasRegisteredSession(true);
            this.scheduleAuthSyncNotification();
          }
        });
      });

      sock.ev.on('connection.update', async (update) => {
        if (myGen !== this.generation) return;

        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          this.clearConnectingTimer();
          if (this.pendingPairingPhone && !sock.authState.creds.registered) {
            if (!this.pairingRequestedForSocket) {
              this.pairingRequestedForSocket = true;
              try {
                const code = await sock.requestPairingCode(this.pendingPairingPhone);
                if (myGen !== this.generation) return;
                this.pairingCode = formatPairingCode(code);
                this.status = 'pairing_ready';
                this.qrDataUrl = null;
                this.lastError = null;
                this.emitUpdate();
              } catch (err) {
                if (myGen !== this.generation) return;
                this.status = 'error';
                this.lastError =
                  err instanceof Error
                    ? `Falha ao gerar código: ${err.message}`
                    : 'Falha ao solicitar código de pareamento.';
                this.emitUpdate();
              }
            }
          } else {
            try {
              this.qrDataUrl = await QRCode.toDataURL(qr, {
                width: 320,
                margin: 2,
                color: { dark: '#0f172a', light: '#ffffff' },
              });
              this.status = 'qr_ready';
              this.lastError = null;
              this.emitUpdate();
            } catch {
              // ignore QR rendering failure
            }
          }
        }

        if (connection === 'open') {
          this.clearConnectingTimer();
          this.clearConnectionStableTimer();
          this.pendingPairingPhone = null;
          this.pairingRequestedForSocket = false;
          this.pairingCode = null;
          this.qrDataUrl = null;
          this.reconnectAttempts = 0;
          this.restartRequiredCount = 0;
          this.badSessionCount = 0;
          this.pauseAutoRestore = false;
          this.sessionInvalidated = false;
          const nowOpen = Date.now();
          this.lastConnectedAt = nowOpen;
          this.lastSocketActivityAt = nowOpen;
          this.lastHealthPingOkAt = nowOpen;
          this.consecutiveWatchdogFailures = 0;
          this.consecutiveSendTimeouts = 0;
          this.consecutiveCiphertextErrors = 0;
          this.firstCiphertextErrorAt = 0;
          this.enableTcpKeepAlive(sock);
          this.status = 'connected';
          this.connectedPhone = formatPhoneFromJid(sock.user?.id);
          this.connectedName = sock.user?.name || 'WhatsApp Bot';
          this.lastError = null;
          console.log(`[FigZap] Conexão WhatsApp aberta (${this.connectedPhone || 'sessão ativa'}).`);
          this.recordDiagnostic(
            'info',
            'connection',
            `WhatsApp conectado (${this.connectedPhone || 'sessão ativa'}).`,
          );
          this.connectionStableTimer = setTimeout(() => {
            if (myGen === this.generation && this.status === 'connected') {
              this.connectionReplacedCount = 0;
            }
          }, 20_000);
          this.startHealthWatchdog(sock, myGen);
          this.autoClearScheduler.start();
          this.cachedHasDiskSession = true;
          this.emitUpdate();
          this.drainWaitingQueue(sock, myGen);
          // Pre-warm media_conn, verify pre-key pool completeness, and sync participating group PN/LID mappings
          void this.getMediaConnSafe(sock, false).catch(() => undefined);
          void this.ensurePreKeyIntegrityOnConnect(sock, myGen);
          void this.prewarmParticipatingGroups(sock, myGen);
          // Flush latest auth creds to disk before notifying UI backup sync
          void this.queueSaveCreds(myGen, () => saveCreds()).then(() => {
            if (myGen === this.generation && !this.isIntentionalClose && this.status === 'connected') {
              this.lastAuthSyncEmittedAt = Date.now();
              this.cachedAuthBundle = null;
              this.authSyncVersion += 1;
              this.emitUpdate();
            }
          });
        }

        if (connection === 'close') {
          this.clearConnectingTimer();
          this.clearConnectionStableTimer();
          this.stopHealthWatchdog();
          this.lastSocketClosedAt = Date.now();
          const errObj = lastDisconnect?.error as { output?: { statusCode?: number }; message?: string } | undefined;
          const statusCode = errObj?.output?.statusCode;

          if (this.isIntentionalClose) {
            return;
          }

          console.warn(
            `[FigZap] Conexão fechada (statusCode=${statusCode ?? 'desconhecido'}, motivo=${errObj?.message || 'sem detalhe'})`,
          );
          const closeDiagMessage =
            statusCode === DisconnectReason.restartRequired
              ? 'WhatsApp solicitou reinício da conexão (515). Reconectando...'
              : statusCode === DisconnectReason.loggedOut
                ? 'Sessão desvinculada pelo WhatsApp (401): aparelho removido no celular ou inativo por ~14 dias.'
                : statusCode === DisconnectReason.forbidden
                  ? 'Conexão bloqueada temporariamente pelo WhatsApp (403).'
                  : statusCode === DisconnectReason.multideviceMismatch
                    ? 'Incompatibilidade de multidispositivos no WhatsApp (411) — necessário novo pareamento.'
                    : statusCode === DisconnectReason.connectionReplaced
                      ? 'Sessão substituída por outra instância/aba aberta (440).'
                      : statusCode === DisconnectReason.badSession
                        ? 'Oscilação interna nos servidores do WhatsApp (500) — reconectando.'
                        : statusCode === DisconnectReason.timedOut ||
                            statusCode === DisconnectReason.connectionLost
                          ? `Tempo limite / perda de resposta com o WhatsApp (${statusCode}) — reconectando.`
                          : statusCode === DisconnectReason.connectionClosed
                            ? 'Conexão encerrada pelo servidor do WhatsApp (428) — reconectando automaticamente.'
                            : `Conexão WhatsApp fechada (código ${statusCode ?? 'rede'}).`;
          this.recordDiagnostic(
            statusCode === DisconnectReason.restartRequired
              ? 'info'
              : statusCode === DisconnectReason.loggedOut ||
                  statusCode === DisconnectReason.forbidden
                ? 'error'
                : 'warn',
            'connection',
            closeDiagMessage,
            errObj?.message || undefined,
          );

          if (
            statusCode === DisconnectReason.loggedOut ||
            statusCode === DisconnectReason.forbidden ||
            statusCode === DisconnectReason.multideviceMismatch
          ) {
            this.autoClearScheduler.stop();
            this.clearReconnectTimer();
            this.clearConnectingTimer();
            this.clearConnectionStableTimer();
            this.clearAuthSyncTimer();
            this.clearPendingWelcomeBatches();
            this.generation += 1;
            const invalidatedGen = this.generation;
            this.clearQueue();
            this.sock = null;
            this.reconnectAttempts = 0;
            this.restartRequiredCount = 0;
            this.badSessionCount = 0;
            this.connectionReplacedCount = 0;
            this.pauseAutoRestore = true;
            this.sessionInvalidated = statusCode === DisconnectReason.loggedOut;
            this.status = 'disconnected';
            this.qrDataUrl = null;
            this.pairingCode = null;
            this.connectedPhone = null;
            this.connectedName = null;
            this.lastError =
              statusCode === DisconnectReason.forbidden
                ? 'Conexão bloqueada temporariamente pelo WhatsApp (403). Aguarde alguns minutos e faça um novo pareamento.'
                : statusCode === DisconnectReason.multideviceMismatch
                  ? 'Sessão incompatível com os aparelhos conectados. Faça um novo pareamento.'
                  : 'Sessão desconectada no celular. Faça um novo pareamento.';
            await this.activeSaveCredsQueue.catch(() => {});
            await this.flushAndDisposeFastAuth(false);
            if (this.generation !== invalidatedGen) {
              return;
            }
            this.wipeAuthDir();
            this.emitUpdate();
            return;
          }

          if (statusCode === DisconnectReason.connectionReplaced) {
            if (this.hasRegisteredSession()) {
              this.connectionReplacedCount += 1;
              if (this.connectionReplacedCount > 5) {
                this.clearQueue();
                this.clearReconnectTimer();
                this.sock = null;
                this.pauseAutoRestore = true;
                this.status = 'error';
                this.lastError =
                  'Outra instância ou aba assumiu esta sessão do WhatsApp (440). Feche outras sessões abertas e clique em Reconectar agora.';
                this.emitUpdate();
                return;
              }
              const backoffMs =
                [5_000, 10_000, 18_000, 25_000, 35_000][this.connectionReplacedCount - 1] ?? 35_000;
              this.status = 'connecting';
              this.connectingStartedAt = Date.now();
              this.lastError =
                'Outra aba/sessão assumiu o WhatsApp (440). Tentando retomar automaticamente...';
              this.emitUpdate();
              this.clearReconnectTimer();
              this.reconnectTimer = setTimeout(() => {
                this.reconnectTimer = null;
                if (myGen === this.generation && !this.isIntentionalClose) {
                  void this.startSocket({ mode: 'resume' });
                }
              }, backoffMs);
              return;
            }
            this.clearQueue();
            this.sock = null;
            this.status = 'disconnected';
            this.lastError =
              'Sessão substituída durante o pareamento. Gere um novo QR Code ou código.';
            this.emitUpdate();
            return;
          }

          const hasSavedCreds = this.hasRegisteredSession();

          if (statusCode === DisconnectReason.badSession || statusCode === 405) {
            this.cachedBaileysVersion = null;
            void fs.promises.unlink(WA_VERSION_CACHE_FILE).catch(() => {});
          }

          if (statusCode === DisconnectReason.badSession) {
            this.badSessionCount += 1;
            if (!hasSavedCreds) {
              this.clearQueue();
              this.sock = null;
              this.status = 'error';
              this.lastError =
                'Erro ao iniciar sessão do WhatsApp (500). Faça um novo pareamento por QR Code ou código.';
              this.emitUpdate();
              return;
            }
            const delayMs =
              this.badSessionCount <= 6
                ? Math.min(25_000, 3_500 * this.badSessionCount)
                : 45_000;
            this.status = 'connecting';
            this.connectingStartedAt = Date.now();
            this.lastError =
              'Instabilidade temporária nos servidores do WhatsApp (500). Reconectando automaticamente...';
            this.emitUpdate();
            this.clearReconnectTimer();
            this.reconnectTimer = setTimeout(() => {
              this.reconnectTimer = null;
              if (myGen === this.generation && !this.isIntentionalClose) {
                void this.startSocket({ mode: this.pendingPairingPhone ? 'pairing' : 'resume' });
              }
            }, delayMs);
            return;
          }

          if (statusCode === DisconnectReason.restartRequired) {
            this.restartRequiredCount += 1;
            if (!hasSavedCreds && this.restartRequiredCount > MAX_UNREGISTERED_RECONNECT_ATTEMPTS) {
              this.clearQueue();
              this.sock = null;
              this.status = 'error';
              this.lastError =
                'O WhatsApp pediu reinício repetidas vezes antes de concluir o pareamento. Clique para gerar novo QR ou código.';
              this.emitUpdate();
              return;
            }
            const delayMs =
              this.restartRequiredCount <= 4
                ? 600
                : Math.min(15_000, 1500 * (this.restartRequiredCount - 3));
            this.status = 'connecting';
            this.connectingStartedAt = Date.now();
            this.lastError =
              this.restartRequiredCount > 2
                ? 'WhatsApp solicitando reinício da sessão (515). Reconectando...'
                : null;
            this.emitUpdate();
            this.clearReconnectTimer();
            this.reconnectTimer = setTimeout(() => {
              this.reconnectTimer = null;
              if (myGen === this.generation && !this.isIntentionalClose) {
                void this.startSocket({ mode: this.pendingPairingPhone ? 'pairing' : 'resume' });
              }
            }, delayMs);
            return;
          }

          // Transient network / timeout / 428 / 503 disconnect
          this.reconnectAttempts += 1;
          if (!hasSavedCreds && this.reconnectAttempts > MAX_UNREGISTERED_RECONNECT_ATTEMPTS) {
            this.clearQueue();
            this.sock = null;
            this.status = 'error';
            this.lastError =
              'Tempo esgotado ao parear com o WhatsApp. Clique para gerar um novo QR Code ou código.';
            this.emitUpdate();
            return;
          }

          const cappedExponent = Math.min(this.reconnectAttempts - 1, 6);
          const delayMs = Math.min(15_000, Math.round(450 * Math.pow(1.6, cappedExponent)));
          this.status = 'connecting';
          this.connectingStartedAt = Date.now();
          this.lastError = `Conexão interrompida (${statusCode ? `código ${statusCode}` : errObj?.message || 'rede'}). Reconectando automaticamente...`;
          this.emitUpdate();
          this.clearReconnectTimer();
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (myGen === this.generation && !this.isIntentionalClose) {
              void this.startSocket({ mode: this.pendingPairingPhone ? 'pairing' : 'resume' });
            }
          }, delayMs);
        }
      });

      sock.ev.on('messaging-history.set', ({ chats, messages }) => {
        if (myGen !== this.generation) return;
        if (Array.isArray(messages)) {
          for (const msg of messages) {
            this.recordChatClearAnchor(extractChatClearAnchorFromMessage(msg));
          }
        }
        if (Array.isArray(chats)) {
          for (const chat of chats) {
            if (Array.isArray(chat.messages)) {
              for (const hm of chat.messages) {
                if (hm?.message) {
                  this.recordChatClearAnchor(extractChatClearAnchorFromMessage(hm.message));
                }
              }
            }
            const ts = parseTimestampToUnixSeconds(
              chat.conversationTimestamp || chat.lastMessageRecvTimestamp,
            );
            if (ts > 0) {
              this.recordChatTimestampFallback(chat.id, ts);
            }
          }
        }
      });

      sock.ev.on('chats.upsert', (chats) => {
        if (myGen !== this.generation || !Array.isArray(chats)) return;
        for (const chat of chats) {
          const ts = parseTimestampToUnixSeconds(
            chat.conversationTimestamp || chat.lastMessageRecvTimestamp,
          );
          if (ts > 0) {
            this.recordChatTimestampFallback(chat.id, ts);
          }
        }
      });

      sock.ev.on('messages.upsert', ({ messages, type }) => {
        if (myGen !== this.generation) return;

        for (const msg of messages) {
          this.recordChatClearAnchor(extractChatClearAnchorFromMessage(msg));
          if (!msg.message && msg.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT) {
            const nowCipher = Date.now();
            if (this.firstCiphertextErrorAt === 0 || nowCipher - this.firstCiphertextErrorAt > 90_000) {
              this.firstCiphertextErrorAt = nowCipher;
              this.consecutiveCiphertextErrors = 1;
            } else {
              this.consecutiveCiphertextErrors += 1;
            }
            const stubParams = Array.isArray(msg.messageStubParameters)
              ? msg.messageStubParameters.join(' | ')
              : '';
            const lowerStub = stubParams.toLowerCase();
            const isMissingSessionSync =
              lowerStub.includes('sessionnotfound') ||
              lowerStub.includes('no session found') ||
              lowerStub.includes('no session record') ||
              lowerStub.includes('no matching sessions') ||
              lowerStub.includes('no sender key') ||
              lowerStub.includes('key used already or never filled') ||
              lowerStub.includes('message absent from node') ||
              lowerStub.includes('invalid prekey');
            const isCorruptSessionError =
              !isMissingSessionSync &&
              (lowerStub.includes('badmac') ||
                lowerStub.includes('bad mac') ||
                lowerStub.includes('invalidmessage') ||
                lowerStub.includes('invalid message') ||
                lowerStub.includes('invalid signature') ||
                lowerStub.includes('old counter') ||
                lowerStub.includes('over 2000 messages'));

            const senderJid = msg.key?.remoteJid || 'desconhecido';
            const participantJid = msg.key?.participantAlt || msg.key?.participant || msg.participant;
            const cachedSubject = senderJid.endsWith('@g.us')
              ? this.groupMetadataCache.get(senderJid)?.meta.subject
              : undefined;
            if (senderJid.endsWith('@g.us') && !cachedSubject) {
              void this.getOrFetchGroupMetadata(sock, senderJid);
            }
            const sourceLabel = formatDiagnosticSourceLabel(senderJid, participantJid, cachedSubject);

            // Never race Baileys' built-in retry receipt & automatic session recreation on SessionNotFound
            // or transient BadMac; only heal a peer if repeated genuine BadMac corruption persists >= 15s.
            if (isCorruptSessionError) {
              const peerCandidates = (
                senderJid.endsWith('@g.us')
                  ? [msg.key?.participant, msg.key?.participantAlt, msg.participant]
                  : [msg.key?.remoteJidAlt, msg.key?.remoteJid]
              ).filter((candidate): candidate is string => isUserJid(candidate));
              const primaryPeer = peerCandidates.map((c) => normalizeJidSafe(c)).find((c) => isUserJid(c));
              if (primaryPeer) {
                const prev = this.peerCorruptHistory.get(primaryPeer);
                const nextEntry =
                  !prev || nowCipher - prev.firstAt > 90_000
                    ? { count: 1, firstAt: nowCipher }
                    : { count: prev.count + 1, firstAt: prev.firstAt };
                this.peerCorruptHistory.set(primaryPeer, nextEntry);
                if (this.peerCorruptHistory.size > 200) {
                  for (const [k, v] of this.peerCorruptHistory.entries()) {
                    if (nowCipher - v.firstAt > 90_000) {
                      this.peerCorruptHistory.delete(k);
                    }
                  }
                }
                if (nextEntry.count >= 3 && nowCipher - nextEntry.firstAt >= 15_000) {
                  this.peerCorruptHistory.delete(primaryPeer);
                  void this.healCorruptPeerSession(
                    sock,
                    myGen,
                    senderJid,
                    peerCandidates,
                    sourceLabel,
                    lowerStub.includes('sender key'),
                  );
                }
              }
            }

            console.warn(
              `[FigZap] Mensagem recebida sem descriptografia (CIPHERTEXT) de ${senderJid} (${stubParams || 'sem detalhe'}).`,
            );
            this.recordDiagnostic(
              (isMissingSessionSync || isCorruptSessionError) && this.consecutiveCiphertextErrors <= 3
                ? 'info'
                : 'warn',
              'decrypt',
              isMissingSessionSync
                ? `Sincronizando chave de criptografia em ${sourceLabel} (reenvio automático solicitado).`
                : isCorruptSessionError
                  ? `Aguardando reenvio de chave com ${sourceLabel}.`
                  : `Mensagem não pôde ser descriptografada de ${sourceLabel}.`,
              stubParams ? `CIPHERTEXT: ${stubParams}` : 'Chave/sessão Signal dessincronizada',
            );
            continue;
          }

          this.lastSocketActivityAt = Date.now();
          this.consecutiveWatchdogFailures = 0;
          this.consecutiveCiphertextErrors = 0;
          this.firstCiphertextErrorAt = 0;
          const okPeer = normalizeJidSafe(
            msg.key?.participantAlt || msg.key?.participant || msg.participant || msg.key?.remoteJidAlt || msg.key?.remoteJid,
          );
          if (isUserJid(okPeer)) {
            this.peerCorruptHistory.delete(okPeer);
          }
          this.scheduleAuthSyncNotification();

          if (type !== 'notify') {
            // Accept recent 'append' messages sent during a brief offline/reconnect/hibernation window (< 5 min)
            const msgTsMs = parseProtoUint64(msg.messageTimestamp) * 1000;
            const now = Date.now();
            const isRecentReconnectMsg =
              type === 'append' &&
              msgTsMs > 0 &&
              now - msgTsMs <= 5 * 60_000 &&
              msgTsMs >= this.bootedAtMs - 5 * 60_000;
            if (!isRecentReconnectMsg) continue;
          }
          void this.handleIncomingMessage(sock, msg).catch((err) => {
            console.error('[FigZap] Erro inesperado ao processar mensagem:', err);
          });
        }
      });

      sock.ev.on('messages.update', (updates) => {
        if (myGen !== this.generation || !Array.isArray(updates)) return;
        const now = Date.now();
        for (const item of updates) {
          const editedContainer = item?.update?.message;
          if (!editedContainer || !item.key?.remoteJid) continue;
          const tsMs = parseProtoUint64(item.update?.messageTimestamp) * 1000;
          if (tsMs > 0 && now - tsMs > 5 * 60_000) continue;
          const syntheticMsg: WAMessage = {
            key: item.key,
            message: editedContainer,
            messageTimestamp: item.update?.messageTimestamp,
          };
          void this.handleIncomingMessage(sock, syntheticMsg).catch((err) => {
            console.error('[FigZap] Erro inesperado ao processar edição de mensagem:', err);
          });
        }
      });

      sock.ev.on('groups.upsert', (groups) => {
        if (myGen !== this.generation || !Array.isArray(groups)) return;
        this.lastSocketActivityAt = Date.now();
        for (const group of groups) {
          if (group?.id && Array.isArray(group.participants) && group.participants.length > 0) {
            this.syncGroupMetadataAndMappings(sock, group);
          }
        }
      });

      sock.ev.on('groups.update', (updates) => {
        if (myGen !== this.generation) return;
        this.lastSocketActivityAt = Date.now();
        for (const update of updates) {
          if (!update.id) continue;
          const maybeFullMeta = update as GroupMetadata;
          if (Array.isArray(maybeFullMeta.participants) && maybeFullMeta.participants.length > 0) {
            this.syncGroupMetadataAndMappings(sock, maybeFullMeta);
          } else {
            this.groupMetadataCache.delete(update.id);
          }
        }
      });

      sock.ev.on('group-participants.update', (event) => {
        if (myGen !== this.generation) return;
        this.lastSocketActivityAt = Date.now();
        this.groupMetadataCache.delete(event.id);
        if (event.action === 'add') {
          this.enqueueGroupMemberJoin(sock, myGen, event.id, event.participants);
        } else if (event.action === 'remove') {
          this.removePendingWelcomeParticipants(event.id, event.participants);
        }
      });
    } catch (err) {
      if (myGen !== this.generation) return;
      this.clearConnectingTimer();
      this.stopHealthWatchdog();
      const errMsg =
        err instanceof Error ? err.message : 'Erro inesperado ao iniciar conexão com WhatsApp.';
      this.recordDiagnostic('error', 'connection', 'Falha ao iniciar conexão com o WhatsApp.', errMsg);
      if (this.hasRegisteredSession() && !this.isIntentionalClose) {
        this.reconnectAttempts += 1;
        const delayMs = Math.min(30_000, 3000 * Math.min(this.reconnectAttempts, 5));
        this.status = 'connecting';
        this.connectingStartedAt = Date.now();
        this.lastError = `Erro ao reconectar (${errMsg}). Tentando novamente...`;
        this.emitUpdate();
        this.clearReconnectTimer();
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          if (myGen === this.generation && !this.isIntentionalClose) {
            void this.startSocket({ mode: 'resume' });
          }
        }, delayMs);
        return;
      }
      this.status = 'error';
      this.lastError = errMsg;
      this.emitUpdate();
    }
  }

  private hasPendingOrActiveRequests(): boolean {
    return this.activeRequests.length > 0 || this.waitingQueue.length > 0;
  }

  private recordChatClearAnchor(anchor: ChatClearAnchor | null): void {
    if (!anchor || !isEligibleChatJidForClear(anchor.jid)) return;
    const existing = this.chatClearAnchors.get(anchor.jid);
    if (existing) {
      if (existing.kind === 'message' && anchor.kind === 'timestamp') {
        return;
      }
      if (anchor.timestampSec < existing.timestampSec && existing.kind === anchor.kind) {
        return;
      }
      this.chatClearAnchors.delete(anchor.jid);
    }
    this.chatClearAnchors.set(anchor.jid, anchor);
    if (this.chatClearAnchors.size > 400) {
      const oldestJid = this.chatClearAnchors.keys().next().value;
      if (oldestJid) this.chatClearAnchors.delete(oldestJid);
    }
  }

  private recordChatTimestampFallback(rawJid?: string | null, timestampSec?: number): void {
    const jid = normalizeJidForChatClear(rawJid);
    if (!isEligibleChatJidForClear(jid)) return;
    if (!timestampSec || timestampSec <= 0) return;
    if (this.chatClearAnchors.has(jid)) return;
    this.recordChatClearAnchor({
      kind: 'timestamp',
      jid,
      timestampSec,
      updatedAtMs: Date.now(),
    });
  }

  private recordOutgoingChatAnchor(key?: WAMessage['key'] | null): void {
    if (!key?.id || !key?.remoteJid) return;
    const anchor = extractChatClearAnchorFromMessage({
      key: { ...key, fromMe: key.fromMe ?? true },
      messageTimestamp: Math.floor(Date.now() / 1000),
    });
    this.recordChatClearAnchor(anchor);
  }

  private pruneLocalMemoryCaches(): number {
    const now = Date.now();
    let pruned = 0;

    for (const [k, ts] of this.processedMessageIds.entries()) {
      if (now - ts >= MESSAGE_DEDUPE_TTL_MS) {
        this.processedMessageIds.delete(k);
        pruned += 1;
      }
    }
    for (const [k, ts] of this.recentRequestFingerprints.entries()) {
      if (now - ts >= REQUEST_FINGERPRINT_TTL_MS) {
        this.recentRequestFingerprints.delete(k);
        pruned += 1;
      }
    }
    for (const [k, entry] of this.sentMessageStore.entries()) {
      if (now - entry.savedAt >= SENT_MESSAGE_TTL_MS) {
        this.sentMessageStore.delete(k);
        pruned += 1;
      }
    }
    for (const [k, entry] of this.groupMetadataCache.entries()) {
      if (now - entry.fetchedAt >= GROUP_CACHE_TTL_MS) {
        this.groupMetadataCache.delete(k);
        pruned += 1;
      }
    }
    for (const [k, ts] of this.recentDiagnosticKeys.entries()) {
      if (now - ts >= 30_000) {
        this.recentDiagnosticKeys.delete(k);
        pruned += 1;
      }
    }
    for (const [k, ts] of this.peerSessionHealAt.entries()) {
      if (now - ts >= 60_000) {
        this.peerSessionHealAt.delete(k);
        pruned += 1;
      }
    }
    for (const [k, ts] of this.recentWelcomedParticipants.entries()) {
      if (now - ts >= WELCOME_RECENT_DEDUPE_MS) {
        this.recentWelcomedParticipants.delete(k);
        pruned += 1;
      }
    }
    for (const [jid, anchor] of this.chatClearAnchors.entries()) {
      if (now - anchor.updatedAtMs >= 24 * 60 * 60 * 1000) {
        this.chatClearAnchors.delete(jid);
        pruned += 1;
      }
    }
    pruned += this.signalKeyCache.pruneExpired(now);
    pruned += this.userDevicesCache.pruneExpired(now);

    return pruned;
  }

  private async cleanupOldTempAndPreviewFiles(): Promise<number> {
    let removed = 0;
    const now = Date.now();
    const previewCutoff = now - 30 * 60 * 1000;
    try {
      const entries = await fs.promises.readdir(PREVIEWS_DIR);
      for (const name of entries) {
        const fullPath = path.join(PREVIEWS_DIR, name);
        try {
          const st = await fs.promises.stat(fullPath);
          if (st.isFile() && st.mtimeMs < previewCutoff) {
            await fs.promises.unlink(fullPath);
            removed += 1;
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }

    const tmpDir = os.tmpdir();
    const tmpCutoff = now - 15 * 60 * 1000;
    try {
      const tmpEntries = await fs.promises.readdir(tmpDir);
      for (const name of tmpEntries) {
        if (!name.startsWith('figzap_') && !name.startsWith('wa_sticker_')) continue;
        const fullPath = path.join(tmpDir, name);
        try {
          const st = await fs.promises.stat(fullPath);
          if (st.isFile() && st.mtimeMs < tmpCutoff) {
            await fs.promises.unlink(fullPath);
            removed += 1;
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }

    return removed;
  }

  private async executeAutoClearChats(
    reason: 'interval' | 'retry' | 'after_queue' | 'manual',
  ): Promise<AutoClearRunResult> {
    const sock = this.sock;
    const expectedGen = this.generation;
    if (!sock || this.status !== 'connected' || this.isIntentionalClose) {
      return {
        completed: false,
        abortedByOrder: false,
        clearedChats: 0,
        failedChats: 0,
        prunedCacheEntries: 0,
        removedTempFiles: 0,
      };
    }

    if (this.hasPendingOrActiveRequests()) {
      return {
        completed: false,
        abortedByOrder: true,
        clearedChats: 0,
        failedChats: 0,
        prunedCacheEntries: 0,
        removedTempFiles: 0,
      };
    }

    const canSyncClearToWhatsApp = Boolean(sock.authState?.creds?.myAppStateKeyId);
    const activeOrderJids = new Set(
      [...this.activeRequests, ...this.waitingQueue].map((item) =>
        normalizeJidForChatClear(item.jid),
      ),
    );

    const targets = Array.from(this.chatClearAnchors.entries()).filter(
      ([jid]) => !activeOrderJids.has(jid),
    );

    let clearedChats = 0;
    let failedChats = 0;
    let abortedByOrder = false;

    if (canSyncClearToWhatsApp && targets.length > 0) {
      for (const [jid, anchor] of targets) {
        if (
          expectedGen !== this.generation ||
          this.sock !== sock ||
          this.status !== 'connected' ||
          this.isIntentionalClose ||
          this.isTransportClosed(sock)
        ) {
          break;
        }

        if (this.hasPendingOrActiveRequests()) {
          abortedByOrder = true;
          break;
        }

        try {
          const mod = buildClearChatModification(anchor);
          await withTimeout(sock.chatModify(mod, jid), 10_000, 'chat clear timeout');
          clearedChats += 1;

          const latestNow = this.chatClearAnchors.get(jid);
          if (latestNow && latestNow.updatedAtMs === anchor.updatedAtMs) {
            this.chatClearAnchors.delete(jid);
          }
        } catch (err) {
          failedChats += 1;
          const msg = err instanceof Error ? err.message : String(err || '');
          const lower = msg.toLowerCase();
          if (
            this.isTransportClosed(sock) ||
            this.isSocketConnectionError(err) ||
            lower.includes('app state key not present') ||
            lower.includes('connection closed') ||
            lower.includes('timed out')
          ) {
            break;
          }
        }

        if (targets.length > 1) {
          await new Promise((r) => setTimeout(r, 120));
        }
      }
    }

    if (this.hasPendingOrActiveRequests()) {
      abortedByOrder = true;
    }

    const prunedCacheEntries = this.pruneLocalMemoryCaches();
    const removedTempFiles = await this.cleanupOldTempAndPreviewFiles();

    if (clearedChats > 0 || prunedCacheEntries > 0 || removedTempFiles > 0 || reason === 'manual') {
      const reasonLabel =
        reason === 'manual'
          ? 'Limpeza manual'
          : reason === 'after_queue'
            ? 'Limpeza automática pós-fila'
            : 'Limpeza automática';
      this.recordDiagnostic(
        'info',
        'system',
        `${reasonLabel}: ${clearedChats} conversa(s) limpa(s) e ${prunedCacheEntries + removedTempFiles} item(ns) de memória liberado(s).`,
        abortedByOrder
          ? 'Pausada porque chegou um novo pedido durante a execução.'
          : !canSyncClearToWhatsApp && targets.length > 0
            ? 'Aguardando chave de sincronização do WhatsApp para limpar no aparelho.'
            : undefined,
      );
    }

    return {
      completed: !abortedByOrder,
      abortedByOrder,
      clearedChats,
      failedChats,
      prunedCacheEntries,
      removedTempFiles,
      waSyncSkippedNoKey: !canSyncClearToWhatsApp,
    };
  }

  notifyConfigUpdated(): void {
    this.autoClearScheduler.syncWithConfig();
    this.emitUpdate();
  }

  async clearAllChatsNow(): Promise<{ deferred: boolean; result?: AutoClearRunResult }> {
    return this.autoClearScheduler.triggerNow();
  }

  private rememberBotMessage(
    id?: string | null,
    message?: proto.IMessage | null,
    key?: WAMessage['key'] | null,
  ): void {
    if (key) {
      this.recordOutgoingChatAnchor(key);
    }
    if (!id) return;
    this.sentByBotIds.add(id);
    if (this.sentByBotIds.size > 400) {
      const first = this.sentByBotIds.values().next().value;
      if (first) this.sentByBotIds.delete(first);
    }
    if (message) {
      const now = Date.now();
      this.sentMessageStore.set(id, { message, savedAt: now });
      if (this.sentMessageStore.size > 80) {
        for (const [msgId, entry] of this.sentMessageStore.entries()) {
          if (now - entry.savedAt >= SENT_MESSAGE_TTL_MS || this.sentMessageStore.size > 60) {
            this.sentMessageStore.delete(msgId);
          } else {
            break;
          }
        }
      }
    }
  }

  private markAndCheckDuplicateMessage(jid: string, msgId?: string | null): boolean {
    if (!msgId) return false;
    const key = `${jid}:${msgId}`;
    const now = Date.now();
    const seenAt = this.processedMessageIds.get(key);
    if (seenAt !== undefined && now - seenAt < MESSAGE_DEDUPE_TTL_MS) {
      return true;
    }
    this.processedMessageIds.set(key, now);
    if (this.processedMessageIds.size > 1200) {
      for (const [entryKey, ts] of this.processedMessageIds.entries()) {
        if (now - ts >= MESSAGE_DEDUPE_TTL_MS || this.processedMessageIds.size > 800) {
          this.processedMessageIds.delete(entryKey);
        } else {
          break;
        }
      }
    }
    return false;
  }

  private markAndCheckDuplicateFingerprint(fingerprint: string): boolean {
    const now = Date.now();
    const seenAt = this.recentRequestFingerprints.get(fingerprint);
    if (seenAt !== undefined && now - seenAt < REQUEST_FINGERPRINT_TTL_MS) {
      return true;
    }
    this.recentRequestFingerprints.set(fingerprint, now);
    if (this.recentRequestFingerprints.size > 200) {
      for (const [entryKey, ts] of this.recentRequestFingerprints.entries()) {
        if (now - ts >= REQUEST_FINGERPRINT_TTL_MS) {
          this.recentRequestFingerprints.delete(entryKey);
        }
      }
    }
    return false;
  }

  private clearPendingWelcomeBatches(): void {
    for (const batch of this.pendingWelcomeBatches.values()) {
      if (batch.timer) {
        clearTimeout(batch.timer);
        batch.timer = null;
      }
    }
    this.pendingWelcomeBatches.clear();
  }

  private getOwnIdentityKeys(sock: WASocket): Set<string> {
    const keys = new Set<string>();
    const ownId = safeNormalizeJid(sock.user?.id);
    const ownLid = safeNormalizeJid((sock.user as { lid?: string } | undefined)?.lid);
    if (ownId) keys.add(ownId);
    if (ownLid) keys.add(ownLid);
    return keys;
  }

  private pruneRecentWelcomedParticipants(now = Date.now()): void {
    if (this.recentWelcomedParticipants.size === 0) return;
    for (const [key, ts] of this.recentWelcomedParticipants.entries()) {
      if (now - ts >= WELCOME_RECENT_DEDUPE_MS || this.recentWelcomedParticipants.size > 2000) {
        this.recentWelcomedParticipants.delete(key);
      } else {
        break;
      }
    }
  }

  private isParticipantRecentlyWelcomed(
    groupJid: string,
    identityKeys: string[],
    now = Date.now(),
  ): boolean {
    for (const key of identityKeys) {
      const seenAt = this.recentWelcomedParticipants.get(`${groupJid}:${key}`);
      if (seenAt !== undefined && now - seenAt < WELCOME_RECENT_DEDUPE_MS) {
        return true;
      }
    }
    return false;
  }

  private markParticipantsWelcomed(
    groupJid: string,
    participants: NormalizedWelcomeParticipant[],
    now = Date.now(),
  ): void {
    this.pruneRecentWelcomedParticipants(now);
    for (const participant of participants) {
      for (const key of participant.identityKeys) {
        this.recentWelcomedParticipants.set(`${groupJid}:${key}`, now);
      }
    }
  }

  private removePendingWelcomeParticipants(
    groupJid: string,
    rawParticipants: RawGroupParticipant[],
  ): void {
    const batch = this.pendingWelcomeBatches.get(groupJid);
    if (!batch || !Array.isArray(rawParticipants) || rawParticipants.length === 0) return;

    const removedKeys = new Set<string>();
    for (const raw of rawParticipants) {
      const normalized = extractParticipantIdentities(raw);
      if (!normalized) continue;
      for (const key of normalized.identityKeys) {
        removedKeys.add(key);
      }
    }
    if (removedKeys.size === 0) return;

    batch.participants = batch.participants.filter(
      (entry) => !entry.identityKeys.some((key) => removedKeys.has(key)),
    );

    if (batch.participants.length === 0) {
      if (batch.timer) {
        clearTimeout(batch.timer);
        batch.timer = null;
      }
      this.pendingWelcomeBatches.delete(groupJid);
    }
  }

  private enqueueGroupMemberJoin(
    sock: WASocket,
    expectedGen: number,
    groupJid: string,
    rawParticipants: RawGroupParticipant[],
  ): void {
    const config = configStore.getConfig();
    if (!config.welcomeEnabled || config.botPaused) return;
    if (!Array.isArray(rawParticipants) || rawParticipants.length === 0) return;

    const ownKeys = this.getOwnIdentityKeys(sock);
    const now = Date.now();
    this.pruneRecentWelcomedParticipants(now);

    const freshParticipants: NormalizedWelcomeParticipant[] = [];
    for (const raw of rawParticipants) {
      const normalized = extractParticipantIdentities(raw);
      if (!normalized) continue;
      if (normalized.identityKeys.some((key) => ownKeys.has(key))) continue;
      if (this.isParticipantRecentlyWelcomed(groupJid, normalized.identityKeys, now)) continue;
      freshParticipants.push(normalized);
    }

    if (freshParticipants.length === 0) return;

    const existingBatch = this.pendingWelcomeBatches.get(groupJid);
    if (existingBatch && existingBatch.expectedGen === expectedGen && existingBatch.sock === sock) {
      existingBatch.participants = mergeWelcomeBatchParticipants(
        existingBatch.participants,
        freshParticipants,
      );
      if (existingBatch.timer) {
        clearTimeout(existingBatch.timer);
        existingBatch.timer = null;
      }
      const elapsed = now - existingBatch.firstAddedAt;
      const remainingMax = Math.max(0, WELCOME_BATCH_MAX_WAIT_MS - elapsed);
      const delayMs = Math.min(WELCOME_BATCH_DEBOUNCE_MS, remainingMax);
      existingBatch.timer = setTimeout(() => {
        void this.flushGroupWelcomeBatch(groupJid).catch((err) => {
          console.error('[FigZap] Erro inesperado ao enviar boas-vindas:', err);
        });
      }, delayMs);
      existingBatch.timer.unref?.();
      return;
    }

    if (existingBatch?.timer) {
      clearTimeout(existingBatch.timer);
    }

    const dedupedInitial = mergeWelcomeBatchParticipants([], freshParticipants);
    const newBatch: PendingWelcomeBatch = {
      sock,
      expectedGen,
      participants: dedupedInitial,
      firstAddedAt: now,
      timer: setTimeout(() => {
        void this.flushGroupWelcomeBatch(groupJid).catch((err) => {
          console.error('[FigZap] Erro inesperado ao enviar boas-vindas:', err);
        });
      }, WELCOME_BATCH_DEBOUNCE_MS),
    };
    newBatch.timer?.unref?.();
    this.pendingWelcomeBatches.set(groupJid, newBatch);
  }

  private async flushGroupWelcomeBatch(groupJid: string): Promise<void> {
    const batch = this.pendingWelcomeBatches.get(groupJid);
    if (!batch) return;
    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
    this.pendingWelcomeBatches.delete(groupJid);

    const { sock, expectedGen, participants } = batch;
    if (
      expectedGen !== this.generation ||
      this.sock !== sock ||
      this.status !== 'connected' ||
      this.isIntentionalClose ||
      participants.length === 0
    ) {
      return;
    }

    const config = configStore.getConfig();
    if (!config.welcomeEnabled || config.botPaused) return;

    let groupSubject = 'nosso grupo';
    let metaParticipants: GroupMetadata['participants'] | undefined;
    try {
      const meta = await this.getOrFetchGroupMetadata(sock, groupJid);
      if (meta) {
        if (meta.subject) {
          groupSubject = meta.subject;
        }
        metaParticipants = meta.participants;
      }
    } catch {
      // fallback to default group label
    }

    if (
      expectedGen !== this.generation ||
      this.sock !== sock ||
      this.status !== 'connected' ||
      this.isIntentionalClose
    ) {
      return;
    }

    const now = Date.now();
    this.pruneRecentWelcomedParticipants(now);
    const ownKeys = this.getOwnIdentityKeys(sock);
    const mergedParticipants = deduplicateWelcomeParticipants(
      participants,
      metaParticipants,
      ownKeys,
    ).filter((entry) => !this.isParticipantRecentlyWelcomed(groupJid, entry.identityKeys, now));

    if (mergedParticipants.length === 0) return;

    this.markParticipantsWelcomed(groupJid, mergedParticipants, now);

    const mentionJids = mergedParticipants.map((entry) => entry.mentionJid);
    const p = config.prefix || '!';
    const mentionsText = mentionJids
      .map((jid) => `@${jid.split('@')[0].split(':')[0]}`)
      .join(', ');

    const body = config.welcomeMessage
      .replace(/\{membro\}/gi, mentionsText)
      .replace(/\{grupo\}/gi, groupSubject)
      .replace(/\{cmdFig\}/gi, `${p}${config.cmdStickerOnly}`)
      .replace(/\{cmdSom\}/gi, `${p}${config.cmdStickerAudio}`)
      .replace(/\{cmdAudio\}/gi, `${p}${config.cmdAudioOnly}`)
      .replace(/\{cmdMenu\}/gi, `${p}${config.cmdHelp}`);

    try {
      const sent = await this.sendWithGroupRecovery(sock, groupJid, (opts) =>
        this.enqueueGroupSend(groupJid, () =>
          withTimeout(
            sock.sendMessage(
              groupJid,
              {
                text: body,
                mentions: mentionJids,
              },
              {
                ephemeralExpiration: opts.ephemeralExpiration,
                useCachedGroupMetadata: opts.useCachedGroupMetadata,
                ...(opts.userJid ? ({ userJid: opts.userJid } as Record<string, unknown>) : {}),
              },
            ),
            SEND_MESSAGE_TIMEOUT_MS,
            'welcome send timeout',
          ),
        ),
      );
      this.rememberBotMessage(sent?.key.id, sent?.message, sent?.key);

      this.recordLog({
        id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        source: 'whatsapp',
        platform: 'whatsapp',
        sender: groupSubject,
        command:
          mentionJids.length > 1 ? `Boas-vindas (${mentionJids.length})` : 'Boas-vindas',
        mediaType: 'image',
        durationSec: 0,
        hasAudio: false,
        webpSizeKb: 0,
        audioSizeKb: 0,
        status: 'success',
      });
    } catch {
      // ignore welcome send errors if bot cannot post in restricted group
    }
  }

  private async sendTextWithRetry(
    sock: WASocket,
    jid: string,
    text: string,
    quoted?: WAMessage,
  ): Promise<void> {
    const safeQuoted = buildSafeQuotedMessage(quoted);
    let lastErr: unknown = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const sent = await this.sendWithGroupRecovery(sock, jid, (opts) =>
          this.enqueueGroupSend(jid, () =>
            withTimeout(
              sock.sendMessage(jid, { text }, {
                ...(safeQuoted ? { quoted: safeQuoted } : {}),
                ephemeralExpiration: opts.ephemeralExpiration,
                useCachedGroupMetadata: opts.useCachedGroupMetadata,
                ...(opts.userJid ? ({ userJid: opts.userJid } as Record<string, unknown>) : {}),
              }),
              SEND_MESSAGE_TIMEOUT_MS,
              'send text timeout',
            ),
          ),
        );
        this.markSendSuccess();
        this.rememberBotMessage(sent?.key.id, sent?.message, sent?.key);
        return;
      } catch (err) {
        lastErr = err;
        if (this.isTransportClosed(sock) || this.isSocketConnectionError(err)) {
          this.recoverDeadSocket(sock);
          return;
        }
        if (attempt < 1) {
          await new Promise((r) => setTimeout(r, 400));
        }
      }
    }

    if (lastErr) {
      this.recordSendTimeout(sock, lastErr);
      const rawErr = lastErr instanceof Error ? lastErr.message : String(lastErr);
      const cachedMeta = jid.endsWith('@g.us') ? this.groupMetadataCache.get(jid)?.meta : undefined;
      const sourceLabel = formatDiagnosticSourceLabel(
        jid,
        quoted?.key?.participantAlt || quoted?.key?.participant || quoted?.participant,
        cachedMeta?.subject,
      );
      this.recordDiagnostic(
        'error',
        'send',
        `Falha ao responder em ${sourceLabel}.`,
        rawErr.slice(0, 180),
      );
      console.warn('[FigZap] Falha ao enviar resposta de texto:', lastErr);
    }
  }

  private matchCommand(text: string): MatchedBotCommand | null {
    if (!text) return null;
    const config = configStore.getConfig();
    const configuredPrefix = (config.prefix || '!').trim();
    const cleaned = stripLeadingMentions(text, configuredPrefix);
    if (!cleaned) return null;
    const acceptedPrefixes = Array.from(new Set([configuredPrefix, '!', '/', '.'].filter(Boolean)));
    const usedPrefix = acceptedPrefixes.find((p) => cleaned.startsWith(p));
    if (!usedPrefix) return null;

    const rawCmd =
      cleaned
        .slice(usedPrefix.length)
        .trim()
        .split(/[\s:@]+|(?=https?:\/\/)/i)[0]
        ?.toLowerCase() || '';
    if (!rawCmd) return null;

    const cfgAudioSticker = (config.cmdStickerAudio || 'som').trim().toLowerCase();
    const cfgStickerOnly = (config.cmdStickerOnly || 'fig').trim().toLowerCase();
    const cfgAudioOnly = (config.cmdAudioOnly || 'audio').trim().toLowerCase();
    const cfgHelp = (config.cmdHelp || 'menu').trim().toLowerCase();

    if (
      rawCmd === cfgAudioSticker ||
      ['som', 's', 'figaudio', 'figsom', 'fs'].includes(rawCmd)
    ) {
      return 'sticker_audio';
    }
    if (
      rawCmd === cfgStickerOnly ||
      ['fig', 'f', 'sticker', 'figurinha', 'foto', 'gif', 'stiker'].includes(rawCmd)
    ) {
      return 'sticker_only';
    }
    if (
      rawCmd === cfgAudioOnly ||
      ['audio', 'áudio', 'mp3', 'ogg', 'voz'].includes(rawCmd)
    ) {
      return 'audio_only';
    }
    if (rawCmd === cfgHelp || ['menu', 'ajuda', 'help', 'comandos'].includes(rawCmd)) {
      return 'help';
    }
    return null;
  }

  private async handleIncomingMessage(sock: WASocket, msg: WAMessage): Promise<void> {
    const jid = msg.key?.remoteJid;
    if (!jid || jid === 'status@broadcast' || jid.endsWith('@newsletter')) return;
    if (msg.key.id && this.sentByBotIds.has(msg.key.id)) return;

    const config = configStore.getConfig();
    const isGroup = jid.endsWith('@g.us');

    const content = unwrapMessage(msg.message);
    if (!content) return;

    const text = extractTextFromMessage(content);
    const matchedCmd = this.matchCommand(text);
    if (!matchedCmd) return;

    if (config.botPaused) {
      console.log(`[FigZap] Comando "${matchedCmd}" ignorado (bot em descanso).`);
      this.recordDiagnostic(
        'info',
        'system',
        `Comando ignorado em ${isGroup ? 'grupo' : 'privado'}: bot está em modo descanso.`,
      );
      return;
    }

    if (isGroup && !config.respondInGroups) {
      console.log(`[FigZap] Comando "${matchedCmd}" ignorado (respondInGroups=false).`);
      this.recordDiagnostic(
        'info',
        'system',
        'Comando recebido em grupo ignorado: opção "Responder em grupos" está desativada.',
      );
      return;
    }
    if (!isGroup && !config.respondInPrivate) {
      console.log(`[FigZap] Comando "${matchedCmd}" ignorado (respondInPrivate=false).`);
      this.recordDiagnostic(
        'info',
        'system',
        'Comando recebido no privado ignorado: opção "Responder no privado" está desativada.',
      );
      return;
    }
    if (msg.key.fromMe && !config.respondOwnMessages) {
      console.log(`[FigZap] Comando "${matchedCmd}" ignorado (respondOwnMessages=false).`);
      this.recordDiagnostic(
        'info',
        'system',
        `Comando enviado pelo próprio número em ${isGroup ? 'grupo' : 'privado'} foi ignorado ("Responder às próprias mensagens" desativada).`,
      );
      return;
    }

    console.log(
      `[FigZap] Comando recebido: "${matchedCmd}" (${isGroup ? 'grupo' : 'privado'}, fromMe=${Boolean(msg.key.fromMe)})`,
    );

    if (isGroup) {
      void this.getOrFetchGroupMetadata(sock, jid);
    }

    // Check if the command message also includes a TikTok, Instagram or Twitter/X link
    const directUrl = extractUrlFromText(text);
    const directSocialPlatform = directUrl ? detectSocialPlatform(directUrl) : null;

    // Deduplicate identical WhatsApp message IDs synchronously before any async work or queuing
    if (this.markAndCheckDuplicateMessage(jid, msg.key.id)) {
      return;
    }

    const senderJidForLabel = isGroup
      ? msg.key.participantAlt || msg.key.participant || msg.participant
      : msg.key.fromMe
        ? sock.user?.id || jid
        : msg.key.remoteJidAlt || jid;
    const senderLabel =
      msg.pushName || formatPhoneFromJid(senderJidForLabel) || senderJidForLabel || jid;

    if (matchedCmd === 'help') {
      const p = config.prefix || '!';
      const helpText = [
        `*${config.packName} — Comandos do Bot*`,
        `Autor: ${config.authorName}`,
        '',
        `• *${p}${config.cmdStickerOnly}* - Foto ou GIF para figurinha sem áudio.`,
        `• *${p}${config.cmdStickerAudio}* - Vídeo ou link do TikTok, Instagram ou Twitter/X para figurinha com áudio.`,
        `• *${p}${config.cmdAudioOnly}* - Extrai o áudio de um vídeo ou link.`,
      ].join('\n');

      await this.sendTextWithRetry(sock, jid, helpText, msg);
      return;
    }

    // Locate media on current message OR quoted message (e.g. group reply) OR social URL (TikTok / Instagram / Twitter/X)
    let mediaMessageContainer: proto.IMessage | null = null;
    let mediaDownloadKey: WAMessage['key'] = msg.key;
    let mediaType: 'video' | 'image' | 'sticker' | null = null;
    let socialUrlToDownload: string | null = directSocialPlatform ? directUrl : null;
    let detectedPlatform: SocialPlatform | 'whatsapp' = directSocialPlatform || 'whatsapp';

    const directDocKind = detectDocumentMediaKind(content.documentMessage);
    if (content.videoMessage || content.ptvMessage) {
      mediaMessageContainer = content;
      mediaType = 'video';
      socialUrlToDownload = null;
      detectedPlatform = 'whatsapp';
    } else if (content.imageMessage) {
      mediaMessageContainer = content;
      mediaType = 'image';
      socialUrlToDownload = null;
      detectedPlatform = 'whatsapp';
    } else if (directDocKind) {
      mediaMessageContainer = content;
      mediaType = directDocKind;
      socialUrlToDownload = null;
      detectedPlatform = 'whatsapp';
    } else if (content.stickerMessage) {
      mediaMessageContainer = content;
      mediaType = 'sticker';
      socialUrlToDownload = null;
      detectedPlatform = 'whatsapp';
    } else if (!socialUrlToDownload) {
      const quotedContext =
        content.extendedTextMessage?.contextInfo ||
        content.documentMessage?.contextInfo ||
        content.buttonsResponseMessage?.contextInfo ||
        content.templateButtonReplyMessage?.contextInfo ||
        content.listResponseMessage?.contextInfo ||
        content.interactiveResponseMessage?.contextInfo ||
        null;
      const quotedRaw = quotedContext?.quotedMessage;
      const quotedUnwrapped = unwrapMessage(quotedRaw);
      const quotedParticipantNorm = normalizeJidSafe(quotedContext?.participant);
      const ownNormIds = [sock.user?.id, sock.user?.lid]
        .map((id) => normalizeJidSafe(id))
        .filter(Boolean);
      const quotedFromMe = Boolean(
        quotedParticipantNorm && ownNormIds.includes(quotedParticipantNorm),
      );
      const quotedKey: WAMessage['key'] = {
        remoteJid: quotedContext?.remoteJid || jid,
        id: quotedContext?.stanzaId || msg.key.id,
        participant: quotedContext?.participant || msg.key.participant,
        fromMe: quotedFromMe,
      };

      const quotedDocKind = detectDocumentMediaKind(quotedUnwrapped?.documentMessage);
      if (quotedUnwrapped?.videoMessage || quotedUnwrapped?.ptvMessage) {
        mediaMessageContainer = quotedUnwrapped;
        mediaDownloadKey = quotedKey;
        mediaType = 'video';
      } else if (quotedUnwrapped?.imageMessage) {
        mediaMessageContainer = quotedUnwrapped;
        mediaDownloadKey = quotedKey;
        mediaType = 'image';
      } else if (quotedDocKind) {
        mediaMessageContainer = quotedUnwrapped;
        mediaDownloadKey = quotedKey;
        mediaType = quotedDocKind;
      } else if (quotedUnwrapped?.stickerMessage) {
        mediaMessageContainer = quotedUnwrapped;
        mediaDownloadKey = quotedKey;
        mediaType = 'sticker';
      } else if (quotedUnwrapped) {
        const quotedText = [
          extractTextFromMessage(quotedUnwrapped),
          quotedUnwrapped.extendedTextMessage?.matchedText || '',
        ]
          .filter(Boolean)
          .join(' ');
        const quotedUrl = extractUrlFromText(quotedText);
        const quotedPlatform = quotedUrl ? detectSocialPlatform(quotedUrl) : null;
        if (quotedUrl && quotedPlatform) {
          socialUrlToDownload = quotedUrl;
          detectedPlatform = quotedPlatform;
        }
      }
    }

    if (!mediaMessageContainer && !socialUrlToDownload) {
      const p = config.prefix || '!';
      const missingMediaMsg =
        matchedCmd === 'sticker_audio'
          ? `Para fazer figurinha com som, envie ou mencione um vídeo, ou mande ${p}${config.cmdStickerAudio} com um link do Instagram, X (Twitter) ou TikTok.`
          : matchedCmd === 'audio_only'
            ? `Para extrair o áudio, envie ou mencione um vídeo, ou mande ${p}${config.cmdAudioOnly} com um link do Instagram, X (Twitter) ou TikTok.`
            : `Para fazer figurinha, envie ou mencione uma foto, GIF ou vídeo com ${p}${config.cmdStickerOnly}.`;
      void this.queueMessageReaction(sock, jid, msg.key, '❌');
      await this.sendTextWithRetry(sock, jid, missingMediaMsg, msg);
      return;
    }

    const normalizedCmdText = stripLeadingMentions(text, config.prefix);
    const defaultCmdName =
      matchedCmd === 'sticker_only'
        ? config.cmdStickerOnly
        : matchedCmd === 'audio_only'
          ? config.cmdAudioOnly
          : config.cmdStickerAudio;
    const commandLabel =
      normalizedCmdText.startsWith('/') ||
      normalizedCmdText.startsWith('!') ||
      normalizedCmdText.startsWith('.') ||
      normalizedCmdText.startsWith(config.prefix)
        ? normalizedCmdText.split(/\s+/)[0] || `${config.prefix}${defaultCmdName}`
        : detectedPlatform === 'tiktok'
          ? 'Link TikTok'
          : detectedPlatform === 'instagram'
            ? 'Link Instagram'
            : detectedPlatform === 'twitter'
              ? 'Link Twitter/X'
              : `${config.prefix}${defaultCmdName}`;

    // Synchronous queue validation & admission (allow multiple requests per user with zero warning spam)
    const requesterAliases = getRequesterAliases(sock, msg, jid);
    const requesterId = requesterAliases[0] || getRequesterId(sock, msg, jid);
    const matchesRequester = (item: QueuedStickerRequest) =>
      item.requesterAliases.some((alias) => requesterAliases.includes(alias));

    // Prevent rapid double-sends or WhatsApp client retries of identical media/URL within 4 seconds
    const mediaShaBytes =
      mediaMessageContainer?.videoMessage?.fileSha256 ||
      mediaMessageContainer?.ptvMessage?.fileSha256 ||
      mediaMessageContainer?.imageMessage?.fileSha256 ||
      mediaMessageContainer?.documentMessage?.fileSha256;
    const mediaDigest = mediaShaBytes
      ? Buffer.from(mediaShaBytes).toString('base64')
      : socialUrlToDownload || mediaDownloadKey.id || text;
    const fingerprintKey = `${jid}:${requesterId}:${matchedCmd}:${mediaDigest}`;
    if (this.markAndCheckDuplicateFingerprint(fingerprintKey)) {
      return;
    }

    const userQueuedCount =
      this.activeRequests.filter(matchesRequester).length +
      this.waitingQueue.filter(matchesRequester).length;
    const currentTotal = this.activeRequests.length + this.waitingQueue.length;
    if (userQueuedCount >= MAX_PER_USER_QUEUE || currentTotal >= MAX_QUEUE_SIZE) {
      this.recentRequestFingerprints.delete(fingerprintKey);
      void this.queueMessageReaction(sock, jid, msg.key, '❌');
      await this.sendTextWithRetry(sock, jid, 'Não foi possível.', msg);
      return;
    }

    const job: QueuedStickerRequest = {
      id: crypto.randomUUID(),
      requesterId,
      requesterAliases,
      senderLabel,
      sock,
      msg,
      jid,
      text,
      matchedCmd,
      mediaMessageContainer,
      mediaDownloadKey,
      mediaType,
      socialUrlToDownload,
      detectedPlatform,
      commandLabel,
      retryCount: 0,
      fingerprintKey,
    };

    this.autoClearScheduler.onNewOrderArrived();

    if (this.activeRequests.length < MAX_CONCURRENT_WORKERS) {
      this.activeRequests.push(job);
      this.emitUpdate();
      void this.runWorkerJob(job);
    } else {
      this.waitingQueue.push(job);
      this.emitUpdate();

      void this.queueMessageReaction(sock, jid, msg.key, '🕒', job, true);
    }
  }

  private async runWorkerJob(job: QueuedStickerRequest): Promise<void> {
    const controller = new AbortController();
    this.activeControllers.set(job.id, controller);
    let timedOut = false;

    try {
      if (this.isIntentionalClose) {
        return;
      }
      if (this.sock !== job.sock) {
        if (this.sock && this.status === 'connected') {
          job.sock = this.sock;
        } else {
          if ((job.retryCount ?? 0) < 4 && this.hasRegisteredSession()) {
            const existsInQueue = this.waitingQueue.some((q) => q.id === job.id);
            if (!existsInQueue) {
              this.waitingQueue.unshift({
                ...job,
                retryCount: (job.retryCount ?? 0) + 1,
                reactFinished: false,
              });
            }
          }
          return;
        }
      }
      let timer: NodeJS.Timeout | null = null;
      await Promise.race([
        this.executeRequestJob(job, controller.signal),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
            reject(
              new Error('O processamento deste pedido demorou demais e foi cancelado para liberar a fila.'),
            );
          }, WORKER_JOB_TIMEOUT_MS);
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    } catch (err) {
      // Outer timeout hit (executeRequestJob handles its own internal errors)
      if (job.fingerprintKey) {
        this.recentRequestFingerprints.delete(job.fingerprintKey);
      }
      const errMsg = err instanceof Error ? err.message : '';
      if ((timedOut || errMsg.includes('liberar a fila')) && this.sock === job.sock && !this.isIntentionalClose) {
        try {
          job.reactFinished = true;
          void this.queueMessageReaction(job.sock, job.jid, job.msg.key, '❌', job, false);
          await this.sendTextWithRetry(job.sock, job.jid, 'Não foi possível.', job.msg);
        } catch {
          // handled inside sendTextWithRetry
        }
        if (this.isTransportClosed(job.sock)) {
          this.recoverDeadSocket(job.sock);
        }
      }
    } finally {
      controller.abort();
      this.activeControllers.delete(job.id);
      this.activeRequests = this.activeRequests.filter((item) => item.id !== job.id);

      if (
        !this.isIntentionalClose &&
        this.status === 'connected' &&
        this.sock &&
        !this.recoveryTriggeredForSock.has(this.sock)
      ) {
        while (
          this.activeRequests.length < MAX_CONCURRENT_WORKERS &&
          this.waitingQueue.length > 0
        ) {
          const nextJob = this.waitingQueue.shift();
          if (!nextJob) break;
          nextJob.sock = this.sock;
          this.activeRequests.push(nextJob);
          void this.runWorkerJob(nextJob);
        }
      }
      if (!this.hasPendingOrActiveRequests()) {
        this.autoClearScheduler.onQueueEmpty();
      }
      this.emitUpdate();
    }
  }

  private async executeRequestJob(job: QueuedStickerRequest, signal: AbortSignal): Promise<void> {
    const {
      sock,
      msg,
      jid,
      text,
      matchedCmd,
      mediaMessageContainer,
      mediaDownloadKey,
      socialUrlToDownload,
      senderLabel,
      commandLabel,
    } = job;
    let { mediaType, detectedPlatform } = job;
    const config = configStore.getConfig();

    // Defer ⏳ reaction slightly so fast commands skip reaction relayMessage contention
    // while slower video/social jobs still give immediate feedback
    const isGroupChat = jid.endsWith('@g.us');
    const progressDelayMs = isGroupChat
      ? mediaType === 'image' || mediaType === 'sticker'
        ? 950
        : 500
      : mediaType === 'image' || mediaType === 'sticker'
        ? 700
        : 350;
    let pendingProgressTimer: NodeJS.Timeout | null = setTimeout(() => {
      pendingProgressTimer = null;
      if (job.reactFinished || signal.aborted || this.isIntentionalClose || this.sock !== sock) {
        return;
      }
      void this.queueMessageReaction(sock, jid, msg.key, '⏳', job, true);
    }, progressDelayMs);
    pendingProgressTimer.unref?.();
    const cancelPendingProgress = () => {
      if (pendingProgressTimer) {
        clearTimeout(pendingProgressTimer);
        pendingProgressTimer = null;
      }
    };

    if (jid.endsWith('@g.us')) {
      void this.getOrFetchGroupMetadata(sock, jid);
    }

    const logId = crypto.randomUUID();
    try {
      let mediaBuffer: Buffer | null = null;
      let ext = 'mp4';

      if (socialUrlToDownload) {
        const downloaded = await downloadFromSocialUrl(socialUrlToDownload, signal);
        mediaBuffer = downloaded.buffer;
        mediaType = downloaded.mediaType;
        ext = downloaded.ext;
        detectedPlatform = downloaded.platform;
      } else if (mediaType === 'sticker') {
        const stickerMsg = mediaMessageContainer?.stickerMessage;
        const embeddedAudio = getEmbeddedStickerAudio(stickerMsg);
        if (matchedCmd === 'audio_only') {
          if (!embeddedAudio) {
            throw new Error('Esta figurinha não possui áudio embutido.');
          }
          const audioOnlyMsg: WAMessage = {
            key: mediaDownloadKey,
            message: { audioMessage: embeddedAudio },
          };
          const audioBuf = await this.downloadWhatsappMediaWithRetry(sock, audioOnlyMsg, signal);
          if (signal.aborted || this.isIntentionalClose || this.sock !== sock) return;
          const safeQuoted = buildSafeQuotedMessage(msg);
          const sentAudio = await this.sendWithGroupRecovery(sock, jid, (opts) =>
            this.enqueueGroupSend(jid, () =>
              withTimeout(
                sock.sendMessage(
                  jid,
                  { audio: audioBuf, mimetype: 'audio/ogg; codecs=opus', ptt: false },
                  {
                    ...(safeQuoted ? { quoted: safeQuoted } : {}),
                    ephemeralExpiration: opts.ephemeralExpiration,
                    useCachedGroupMetadata: opts.useCachedGroupMetadata,
                    ...(opts.userJid ? ({ userJid: opts.userJid } as Record<string, unknown>) : {}),
                  },
                ),
                SEND_MESSAGE_TIMEOUT_MS,
                'Tempo esgotado ao enviar áudio pelo WhatsApp.',
              ),
            ),
          );
          this.markSendSuccess();
          this.rememberBotMessage(sentAudio?.key.id, sentAudio?.message, sentAudio?.key);
          job.reactFinished = true;
          cancelPendingProgress();
          void this.queueMessageReaction(sock, jid, msg.key, '✅', job, false);
          this.recordLog({
            id: logId,
            timestamp: new Date().toISOString(),
            source: 'whatsapp',
            platform: detectedPlatform,
            sender: senderLabel,
            command: commandLabel,
            mediaType: 'video',
            durationSec: embeddedAudio.seconds || 0,
            hasAudio: true,
            webpSizeKb: 0,
            audioSizeKb: Math.max(1, Math.round(audioBuf.length / 1024)),
            status: 'success',
          });
          return;
        }

        const stickerDownloadMsg: WAMessage = {
          key: mediaDownloadKey,
          message: mediaMessageContainer!,
        };
        let stickerRawBuf: Buffer | null = await this.downloadWhatsappMediaWithRetry(
          sock,
          stickerDownloadMsg,
          signal,
        );
        const retagged = await imageToWebpSticker(stickerRawBuf, 'webp', {
          packName: config.packName,
          authorName: config.authorName,
          cropSquare: config.cropSquare,
          signal,
        });
        stickerRawBuf = null;
        if (signal.aborted || this.isIntentionalClose || this.sock !== sock) return;

        if (matchedCmd === 'sticker_audio') {
          if (!embeddedAudio) {
            throw new Error(
              `Esta figurinha não possui áudio embutido. Use ${config.prefix}${config.cmdStickerOnly} para copiá-la ou envie um vídeo com ${config.prefix}${config.cmdStickerAudio}.`,
            );
          }
          const audioOnlyMsg: WAMessage = {
            key: mediaDownloadKey,
            message: { audioMessage: embeddedAudio },
          };
          const audioBuf = await this.downloadWhatsappMediaWithRetry(sock, audioOnlyMsg, signal);
          if (signal.aborted || this.isIntentionalClose || this.sock !== sock) return;
          await this.sendNativeSoundSticker(
            sock,
            jid,
            retagged.webpBuffer,
            audioBuf,
            embeddedAudio.seconds || 5,
            msg,
            job,
          );
          job.reactFinished = true;
          cancelPendingProgress();
          void this.queueMessageReaction(sock, jid, msg.key, '✅', job, false);
          this.recordLog({
            id: logId,
            timestamp: new Date().toISOString(),
            source: 'whatsapp',
            platform: detectedPlatform,
            sender: senderLabel,
            command: commandLabel,
            mediaType: 'video',
            durationSec: embeddedAudio.seconds || 5,
            hasAudio: true,
            webpSizeKb: retagged.webpSizeKb,
            audioSizeKb: Math.max(1, Math.round(audioBuf.length / 1024)),
            status: 'success',
          });
        } else {
          const isAnimSticker = Boolean(retagged.isAnimated || stickerMsg?.isAnimated);
          await this.sendPlainSticker(
            sock,
            jid,
            retagged.webpBuffer,
            isAnimSticker,
            msg,
            job,
          );
          job.reactFinished = true;
          cancelPendingProgress();
          void this.queueMessageReaction(sock, jid, msg.key, '✅', job, false);
          this.recordLog({
            id: logId,
            timestamp: new Date().toISOString(),
            source: 'whatsapp',
            platform: detectedPlatform,
            sender: senderLabel,
            command: commandLabel,
            mediaType: isAnimSticker ? 'video' : 'image',
            durationSec: 0,
            hasAudio: false,
            webpSizeKb: retagged.webpSizeKb,
            audioSizeKb: 0,
            status: 'success',
          });
        }
        return;
      } else {
        const reportedBytes = parseProtoUint64(
          mediaMessageContainer?.videoMessage?.fileLength ||
            mediaMessageContainer?.ptvMessage?.fileLength ||
            mediaMessageContainer?.documentMessage?.fileLength ||
            mediaMessageContainer?.imageMessage?.fileLength,
        );
        if (reportedBytes > MAX_WA_MEDIA_BYTES) {
          const maxMb = Math.round(MAX_WA_MEDIA_BYTES / (1024 * 1024));
          throw new Error(
            `Esse vídeo é muito grande (máx. ${maxMb} MB). Envie um vídeo menor ou corte um trecho de até 10 segundos.`,
          );
        }

        ext = getWhatsappMediaExtension(
          mediaMessageContainer,
          mediaType === 'image' ? 'image' : 'video',
        );
        const targetDownloadMsg: WAMessage = {
          key: mediaDownloadKey,
          message: mediaMessageContainer!,
        };
        mediaBuffer = await this.downloadWhatsappMediaWithRetry(
          sock,
          targetDownloadMsg,
          signal,
          reportedBytes,
        );
      }

      if (signal.aborted || this.isIntentionalClose || this.sock !== sock) {
        mediaBuffer = null;
        return;
      }

      const consumeMediaBuffer = (): Buffer => {
        const buf = mediaBuffer!;
        mediaBuffer = null;
        return buf;
      };

      if (matchedCmd === 'audio_only') {
        if (mediaType === 'image') {
          mediaBuffer = null;
          throw new Error('Imagens não possuem faixa de áudio. Envie um vídeo ou link para extrair o som.');
        }
        const audRes = await extractAudioOnly(consumeMediaBuffer(), ext, 60, signal);
        if (signal.aborted || this.isIntentionalClose || this.sock !== sock) return;
        const safeQuoted = buildSafeQuotedMessage(msg);
        const sentAudio = await this.sendWithGroupRecovery(sock, jid, (opts) =>
          this.enqueueGroupSend(jid, () =>
            withTimeout(
              sock.sendMessage(
                jid,
                { audio: audRes.oggBuffer, mimetype: 'audio/ogg; codecs=opus', ptt: false },
                {
                  ...(safeQuoted ? { quoted: safeQuoted } : {}),
                  ephemeralExpiration: opts.ephemeralExpiration,
                  useCachedGroupMetadata: opts.useCachedGroupMetadata,
                  ...(opts.userJid ? ({ userJid: opts.userJid } as Record<string, unknown>) : {}),
                },
              ),
              SEND_MESSAGE_TIMEOUT_MS,
              'Tempo esgotado ao enviar o áudio pelo WhatsApp.',
            ),
          ),
        );
        this.markSendSuccess();
        this.rememberBotMessage(sentAudio?.key.id, sentAudio?.message, sentAudio?.key);
        job.reactFinished = true;
        cancelPendingProgress();
        void this.queueMessageReaction(sock, jid, msg.key, '✅', job, false);
        this.recordLog({
          id: logId,
          timestamp: new Date().toISOString(),
          source: 'whatsapp',
          platform: detectedPlatform,
          sender: senderLabel,
          command: commandLabel,
          mediaType: 'video',
          durationSec: audRes.durationSec,
          hasAudio: true,
          webpSizeKb: 0,
          audioSizeKb: audRes.audioSizeKb,
          status: 'success',
        });
      } else if (mediaType === 'image') {
        if (matchedCmd === 'sticker_audio' && config.strictAudioProtection) {
          mediaBuffer = null;
          throw new Error(
            `Para fazer figurinha com som, mencione um vídeo ou envie um link do Instagram, X (Twitter) ou TikTok. Para foto ou GIF sem áudio, use ${config.prefix}${config.cmdStickerOnly}.`,
          );
        }

        const imgRes = await imageToWebpSticker(consumeMediaBuffer(), ext === 'mp4' ? 'jpg' : ext, {
          packName: config.packName,
          authorName: config.authorName,
          cropSquare: config.cropSquare,
          signal,
        });

        if (signal.aborted || this.isIntentionalClose || this.sock !== sock) return;

        await this.sendPlainSticker(sock, jid, imgRes.webpBuffer, imgRes.isAnimated, msg, job);
        job.reactFinished = true;
        cancelPendingProgress();
        void this.queueMessageReaction(sock, jid, msg.key, '✅', job, false);

        this.recordLog({
          id: logId,
          timestamp: new Date().toISOString(),
          source: 'whatsapp',
          platform: detectedPlatform,
          sender: senderLabel,
          command: commandLabel,
          mediaType: imgRes.isAnimated ? 'video' : 'image',
          durationSec: 0,
          hasAudio: false,
          webpSizeKb: imgRes.webpSizeKb,
          audioSizeKb: 0,
          status: 'success',
        });
      } else {
        const shouldSendAudio =
          matchedCmd === 'sticker_audio' &&
          (config.alwaysSendAudioWithVideoSticker || config.strictAudioProtection);
        const strictAudio = matchedCmd === 'sticker_audio' && config.strictAudioProtection;

        const vidRes = await videoToStickerAndAudio(consumeMediaBuffer(), ext, {
          packName: config.packName,
          authorName: config.authorName,
          maxDurationSec: config.maxDurationSec,
          cropSquare: config.cropSquare,
          extractAudio: shouldSendAudio,
          strictAudioProtection: strictAudio,
          generateMp3Preview: false,
          stickerOnlyCommand: `${config.prefix || '!'}${config.cmdStickerOnly}`,
          signal,
        });

        if (signal.aborted || this.isIntentionalClose || this.sock !== sock) return;

        if (strictAudio && (!vidRes.oggBuffer || !vidRes.audioVerified)) {
          throw new Error(
            `Camada de proteção: não foi possível validar o áudio deste vídeo. Envie um vídeo com áudio ou use ${config.prefix}${config.cmdStickerOnly}.`,
          );
        }

        let audioEmbedded = false;
        if (shouldSendAudio && vidRes.oggBuffer) {
          // Send ONE native WhatsApp Sound Sticker (WebP + embedded AudioMessage via field 134 / 26)
          await this.sendNativeSoundSticker(
            sock,
            jid,
            vidRes.webpBuffer,
            vidRes.oggBuffer,
            vidRes.durationSec,
            msg,
            job,
            vidRes.waveform,
          );
          audioEmbedded = true;
        } else {
          // Normal animated WebP sticker without audio (!fig on GIF/video)
          await this.sendPlainSticker(sock, jid, vidRes.webpBuffer, true, msg, job);
        }
        job.reactFinished = true;
        cancelPendingProgress();
        void this.queueMessageReaction(sock, jid, msg.key, '✅', job, false);

        this.recordLog({
          id: logId,
          timestamp: new Date().toISOString(),
          source: 'whatsapp',
          platform: detectedPlatform,
          sender: senderLabel,
          command: commandLabel,
          mediaType: 'video',
          durationSec: vidRes.durationSec,
          hasAudio: audioEmbedded,
          webpSizeKb: vidRes.webpSizeKb,
          audioSizeKb: audioEmbedded ? vidRes.audioSizeKb : 0,
          status: 'success',
        });
      }
    } catch (err) {
      if (signal.aborted) {
        return;
      }

      if (job.stickerDelivered) {
        job.reactFinished = true;
        cancelPendingProgress();
        void this.queueMessageReaction(sock, jid, msg.key, '✅', job, false);
        return;
      }

      const triggeredRecoveryByTimeout = this.recordSendTimeout(sock, err);
      if (
        (triggeredRecoveryByTimeout ||
          this.isTransportClosed(sock) ||
          this.isSocketConnectionError(err)) &&
        !this.isIntentionalClose &&
        this.hasRegisteredSession()
      ) {
        if ((job.retryCount ?? 0) < 4) {
          const existsInQueue = this.waitingQueue.some((q) => q.id === job.id);
          if (!existsInQueue) {
            this.waitingQueue.unshift({
              ...job,
              retryCount: (job.retryCount ?? 0) + 1,
              reactFinished: false,
            });
          }
        }
        this.recoverDeadSocket(sock, triggeredRecoveryByTimeout);
        return;
      }

      if (job.fingerprintKey) {
        this.recentRequestFingerprints.delete(job.fingerprintKey);
      }

      const rawError =
        err instanceof Error ? err.message : 'Erro ao processar a mídia enviada.';
      const lower = rawError.toLowerCase();
      const looksTechnical =
        rawError.length > 240 ||
        rawError.includes('\n') ||
        lower.includes('command failed') ||
        lower.includes('ffmpeg') ||
        lower.includes('ffprobe') ||
        lower.includes('libav') ||
        lower.includes('--enable-') ||
        lower.includes('/tmp/') ||
        lower.includes('/app/') ||
        lower.includes('<!doctype') ||
        lower.includes('<html') ||
        lower.includes('syntaxerror') ||
        lower.includes('typeerror') ||
        lower.includes('referenceerror') ||
        lower.includes('enoent') ||
        lower.includes('econn') ||
        lower.includes('enotfound') ||
        lower.includes('etimedout') ||
        lower.includes('und_err') ||
        lower.includes('fetch failed') ||
        lower.includes('media upload failed') ||
        lower.includes('upload timeout') ||
        lower.includes('upload failed') ||
        lower.includes('tempo esgotado ao entregar') ||
        lower.includes('tempo esgotado ao enviar') ||
        lower.includes('recusou a entrega') ||
        rawError.includes('{') ||
        /\n\s+at\s+/.test(rawError);

      let friendlyMsg = rawError.trim();
      if (looksTechnical) {
        if (
          lower.includes('media upload failed') ||
          lower.includes('upload timeout') ||
          lower.includes('upload failed') ||
          lower.includes('tempo esgotado ao entregar') ||
          lower.includes('tempo esgotado ao enviar') ||
          lower.includes('recusou a entrega')
        ) {
          friendlyMsg =
            'Falha temporária ao entregar a figurinha no WhatsApp. Tente enviar novamente.';
        } else if (
          lower.includes('timed out') ||
          lower.includes('etimedout') ||
          lower.includes('aborterror') ||
          lower.includes('timeouterror') ||
          lower.includes('tempo esgotado')
        ) {
          friendlyMsg =
            'O download ou conversão demorou demais. Tente enviar um vídeo menor ou tentar novamente.';
        } else if (
          lower.includes('fetch failed') ||
          lower.includes('econn') ||
          lower.includes('enotfound') ||
          lower.includes('und_err') ||
          lower.includes('network')
        ) {
          friendlyMsg =
            'Não foi possível obter a mídia no momento. Tente enviar novamente ou usar outro link.';
        } else if (
          lower.includes('invalid data') ||
          lower.includes('moov atom') ||
          lower.includes('no stream') ||
          lower.includes('decrypt') ||
          lower.includes('bad mac') ||
          lower.includes('media')
        ) {
          friendlyMsg =
            'Não foi possível ler ou baixar esta mídia. Tente enviar o arquivo novamente.';
        } else {
          friendlyMsg =
            'Ocorreu um erro interno ao processar essa mídia. Tente novamente ou envie outro vídeo/imagem.';
        }
      }

      try {
        job.reactFinished = true;
        cancelPendingProgress();
        void this.queueMessageReaction(sock, jid, msg.key, '❌', job, false);
        await this.sendTextWithRetry(sock, jid, friendlyMsg || 'Não foi possível.', msg);
      } catch {
        // handled inside sendTextWithRetry
      }

      const logErrorSummary = rawError.split('\n')[0].trim().slice(0, 180) || friendlyMsg;
      const isSendError =
        lower.includes('entregar') ||
        lower.includes('upload') ||
        lower.includes('whatsapp') ||
        lower.includes('recusou');
      this.recordDiagnostic(
        'error',
        isSendError ? 'send' : 'system',
        `${senderLabel} (${commandLabel}): ${looksTechnical ? friendlyMsg : logErrorSummary}`,
        logErrorSummary,
      );
      this.recordLog({
        id: logId,
        timestamp: new Date().toISOString(),
        source: 'whatsapp',
        platform: detectedPlatform,
        sender: senderLabel,
        command: commandLabel,
        mediaType: mediaType === 'image' ? 'image' : 'video',
        durationSec: 0,
        hasAudio: false,
        webpSizeKb: 0,
        audioSizeKb: 0,
        status: 'error',
        errorMessage: looksTechnical ? friendlyMsg : logErrorSummary,
      });
    } finally {
      cancelPendingProgress();
    }
  }

  private async downloadWhatsappMediaWithRetry(
    sock: WASocket,
    targetDownloadMsg: WAMessage,
    signal?: AbortSignal,
    expectedBytes = 0,
  ): Promise<Buffer> {
    // Normalize PTV (circular video notes) into videoMessage so Baileys updateMediaMessage/assertMediaContent succeeds
    let currentMsg: WAMessage = targetDownloadMsg.message?.ptvMessage && !targetDownloadMsg.message?.videoMessage
      ? {
          ...targetDownloadMsg,
          message: {
            ...targetDownloadMsg.message,
            videoMessage: targetDownloadMsg.message.ptvMessage,
          },
        }
      : targetDownloadMsg;
    let refreshedOnce = false;
    let lastErr: unknown;
    let lastStatus = 0;

    const baseTimeoutMs =
      expectedBytes > 12 * 1024 * 1024
        ? 20_000
        : expectedBytes > 3 * 1024 * 1024
          ? 11_000
          : 7_500;
    const preferMmg = Date.now() < this.preferMmgDownloadUntil;

    for (let attempt = 0; attempt < 3; attempt++) {
      if (signal?.aborted) {
        throw new Error('O processamento deste pedido demorou demais e foi cancelado para liberar a fila.');
      }
      let timeoutHandle: NodeJS.Timeout | null = null;
      let onAbort: (() => void) | null = null;
      const attemptController = new AbortController();
      const useMmgHost = preferMmg ? attempt === 0 || attempt >= 2 : attempt >= 1;
      try {
        // Fail over fast between regional CDN host and mmg.whatsapp.net; propagate abort signal into fetch
        const downloadOpts = {
          ...(useMmgHost ? { host: 'mmg.whatsapp.net' } : {}),
          options: { signal: attemptController.signal },
        };
        const attemptTimeoutMs = baseTimeoutMs + attempt * 5_000;
        const buf = (await Promise.race([
          downloadMediaMessage(currentMsg, 'buffer', downloadOpts, {
            logger,
            reuploadRequest: sock.updateMediaMessage,
          }) as Promise<Buffer>,
          new Promise<never>((_resolve, reject) => {
            onAbort = () => {
              attemptController.abort();
              reject(new Error('O processamento deste pedido demorou demais e foi cancelado para liberar a fila.'));
            };
            if (signal) {
              signal.addEventListener('abort', onAbort, { once: true });
            }
            timeoutHandle = setTimeout(() => {
              attemptController.abort();
              reject(new Error('Tempo esgotado ao baixar a mídia do WhatsApp.'));
            }, attemptTimeoutMs);
          }),
        ])) as Buffer;

        if (buf && buf.length > 0) {
          if (!preferMmg && attempt >= 1 && useMmgHost) {
            this.preferMmgDownloadUntil = Date.now() + 5 * 60_000;
          }
          return buf;
        }
        throw new Error('Mídia recebida vazia.');
      } catch (err) {
        if (signal?.aborted) {
          throw err;
        }
        lastErr = err;
        const errWithStatus = err as { output?: { statusCode?: number }; status?: number };
        const statusCode = Number(errWithStatus?.output?.statusCode ?? errWithStatus?.status ?? 0);
        if (statusCode > 0) lastStatus = statusCode;

        if (!refreshedOnce && ([401, 403, 404, 410].includes(statusCode) || attempt === 1)) {
          refreshedOnce = true;
          let reuploadTimer: NodeJS.Timeout | null = null;
          try {
            currentMsg = await Promise.race([
              sock.updateMediaMessage(currentMsg),
              new Promise<never>((_resolve, reject) => {
                reuploadTimer = setTimeout(() => reject(new Error('reupload timeout')), 5_000);
              }),
            ]);
          } catch {
            // Continue retry even if reupload request is unavailable for this message
          } finally {
            if (reuploadTimer) clearTimeout(reuploadTimer);
          }
        }

        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)));
        }
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      }
    }

    const msgText = (lastErr instanceof Error ? lastErr.message : String(lastErr || '')).toLowerCase();
    if (
      [401, 403, 404, 410].includes(lastStatus) ||
      msgText.includes('no valid media url') ||
      msgText.includes('bad mac') ||
      msgText.includes('decrypt')
    ) {
      throw new Error(
        'Essa mídia expirou ou ainda não foi liberada pelo WhatsApp. Envie ou encaminhe novamente.',
      );
    }

    throw new Error(
      'Não foi possível obter esse vídeo/imagem do WhatsApp após várias tentativas. Tente enviar novamente.',
    );
  }

  private async queryFreshMediaConn(sock: WASocket): Promise<MediaConnInfo> {
    const result = await withTimeout(
      sock.query({
        tag: 'iq',
        attrs: {
          type: 'set',
          xmlns: 'w:m',
          to: S_WHATSAPP_NET,
        },
        content: [{ tag: 'media_conn', attrs: {} }],
      }),
      12_000,
      'Tempo esgotado ao atualizar conexão de mídia do WhatsApp.',
    );
    const mediaConnNode = getBinaryNodeChild(result, 'media_conn');
    if (!mediaConnNode) {
      throw new Error('Resposta inválida ao consultar servidores de mídia do WhatsApp.');
    }
    const hosts = getBinaryNodeChildren(mediaConnNode, 'host')
      .map(({ attrs }) => ({
        hostname: attrs.hostname,
        maxContentLengthBytes: Number(attrs.maxContentLengthBytes || 0),
      }))
      .filter((h) => Boolean(h.hostname));

    return {
      hosts,
      auth: mediaConnNode.attrs.auth || '',
      ttl: Number(mediaConnNode.attrs.ttl || 60),
      fetchDate: new Date(),
    };
  }

  private async getMediaConnSafe(sock: WASocket, force = false): Promise<MediaConnInfo> {
    const targetMap = force ? this.mediaConnForceRefreshInFlight : this.mediaConnRefreshInFlight;
    const existing = targetMap.get(sock);
    if (existing) return existing;

    const promise = (async () => {
      if (!force) {
        try {
          const info = await withTimeout(
            sock.refreshMediaConn(false),
            10_000,
            'media_conn timeout',
          );
          if (info?.auth && info.hosts?.length > 0) {
            return info;
          }
        } catch {
          // Fall through to fresh IQ query (recovers from poisoned Baileys mediaConn promise)
        }
      }
      try {
        const refreshed = await withTimeout(
          sock.refreshMediaConn(true),
          10_000,
          'media_conn force timeout',
        );
        if (refreshed?.auth && refreshed.hosts?.length > 0) {
          return refreshed;
        }
      } catch {
        // Fall through to direct IQ query
      }
      return this.queryFreshMediaConn(sock);
    })().finally(() => {
      targetMap.delete(sock);
    });

    targetMap.set(sock, promise);
    return promise;
  }

  private async uploadEncryptedFileToHost(
    hostname: string,
    mediaType: MediaType,
    encodedShaB64: string,
    auth: string,
    filePath: string,
    timeoutMs: number,
  ): Promise<{
    result: Awaited<ReturnType<WAMediaUploadFunction>> | null;
    status: number;
  }> {
    const mediaPath = MEDIA_PATH_MAP[mediaType];
    const encodedAuth = encodeURIComponent(auth);
    const initialUrl = `https://${hostname}${mediaPath}/${encodedShaB64}?auth=${encodedAuth}&token=${encodedShaB64}`;
    const fileStats = await fs.promises.stat(filePath);
    const fileSize = fileStats.size;

    const postOnce = async (
      targetUrl: string,
      redirectHop = 0,
    ): Promise<{
      result: Awaited<ReturnType<WAMediaUploadFunction>> | null;
      status: number;
    }> => {
      if (redirectHop > 3) return { result: null, status: 0 };
      const parsed = new URL(targetUrl);
      return new Promise((resolve, reject) => {
        const req = https.request(
          {
            hostname: parsed.hostname,
            port: parsed.port ? Number(parsed.port) : 443,
            path: `${parsed.pathname}${parsed.search}`,
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              Origin: DEFAULT_ORIGIN,
              'Content-Length': fileSize,
            },
              family: 4,
              agent: WA_UPLOAD_HTTPS_AGENT,
              timeout: timeoutMs,
            },
            (res) => {
              const status = res.statusCode || 500;
              if (status >= 300 && status < 400 && res.headers.location) {
                res.resume();
                const nextUrl = new URL(res.headers.location, targetUrl).toString();
                void postOnce(nextUrl, redirectHop + 1).then(resolve, reject);
                return;
              }
              let body = '';
              res.on('error', reject);
              res.on('data', (chunk) => {
                body += chunk;
              });
              res.on('end', () => {
                try {
                  const json = JSON.parse(body) as {
                    url?: string;
                    direct_path?: string;
                    meta_hmac?: string;
                    fbid?: number;
                    ts?: number;
                  };
                  if (json?.url || json?.direct_path) {
                    resolve({
                      status,
                      result: {
                        mediaUrl: json.url || '',
                        directPath: json.direct_path || '',
                        meta_hmac: json.meta_hmac,
                        fbid: json.fbid,
                        ts: json.ts,
                      },
                    });
                  } else {
                    resolve({ status, result: null });
                  }
                } catch {
                  resolve({ status, result: null });
                }
              });
            },
          );

          const stream = fs.createReadStream(filePath);
          let settled = false;
          const hardTimer = setTimeout(() => {
            if (!settled) {
              settled = true;
              req.destroy(new Error('Upload timeout'));
            }
          }, timeoutMs + 500);
          const cleanupTimer = () => {
            settled = true;
            clearTimeout(hardTimer);
          };

          req.on('close', () => {
            cleanupTimer();
            if (!stream.destroyed) stream.destroy();
          });
          req.on('error', (err) => {
            cleanupTimer();
            if (!stream.destroyed) stream.destroy();
            reject(err);
          });
          req.setTimeout(timeoutMs, () => {
            cleanupTimer();
            req.destroy(new Error('Upload timeout'));
          });

          stream.on('error', (err) => {
            cleanupTimer();
            req.destroy(err);
            reject(err);
          });
          stream.pipe(req);
        });
      };

      return postOnce(initialUrl);
    }

  private async uploadMediaWithRetry(
    sock: WASocket,
    filePath: string,
    opts: Parameters<WAMediaUploadFunction>[1],
  ): Promise<Awaited<ReturnType<WAMediaUploadFunction>>> {
    const encodedSha = encodeBase64EncodedStringForUpload(opts.fileEncSha256B64);
    let lastError: unknown = null;

    for (let round = 0; round < 2; round++) {
      const perHostTimeoutMs = round === 0 ? 5_500 : 11_000;
      const wsOpen = (sock as { ws?: { isOpen?: boolean } }).ws?.isOpen;
      if (wsOpen === false) {
        throw new Error('Conexão do WhatsApp foi fechada durante o envio.');
      }
      try {
        let mediaConn = await this.getMediaConnSafe(sock, round > 0);
        const preferredHost = round === 0 ? this.preferredUploadHost : null;
        const hostnames = Array.from(
          new Set([
            ...(preferredHost ? [preferredHost] : []),
            ...mediaConn.hosts.slice(0, 3).map((h) => h.hostname),
            'mms.whatsapp.net',
          ].filter(Boolean)),
        ).slice(0, 3);

        let authRefreshedInRound = round > 0;
        for (let idx = 0; idx < hostnames.length; idx++) {
          const hostname = hostnames[idx];
          try {
            const { result, status } = await this.uploadEncryptedFileToHost(
              hostname,
              opts.mediaType,
              encodedSha,
              mediaConn.auth,
              filePath,
              perHostTimeoutMs,
            );
            if (result) {
              this.preferredUploadHost = hostname;
              return result;
            }
            if (this.preferredUploadHost === hostname) {
              this.preferredUploadHost = null;
            }
            if ((status === 401 || status === 403) && !authRefreshedInRound) {
              authRefreshedInRound = true;
              mediaConn = await this.getMediaConnSafe(sock, true);
              idx = -1; // Retry from first host with fresh auth token
            }
          } catch (hostErr) {
            if (this.preferredUploadHost === hostname) {
              this.preferredUploadHost = null;
            }
            lastError = hostErr;
          }
        }
      } catch (connErr) {
        lastError = connErr;
      }

      if (round === 0) {
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
    }

    // Final fallback via Baileys built-in uploader with bounded timeout
    try {
      return await sock.waUploadToServer(filePath, {
        ...opts,
        timeoutMs: 18_000,
      });
    } catch (fallbackErr) {
      throw (fallbackErr instanceof Error ? fallbackErr : lastError instanceof Error ? lastError : new Error('Falha temporária ao enviar a figurinha para os servidores do WhatsApp.'));
    }
  }

  private async sendPlainSticker(
    sock: WASocket,
    jid: string,
    webpBuffer: Buffer,
    isAnimated: boolean,
    quotedMsg?: WAMessage,
    job?: QueuedStickerRequest,
  ): Promise<void> {
    if (!sock.user?.id) {
      throw new Error('WhatsApp não autenticado para enviar figurinha.');
    }

    const prepared = await withTimeout(
      prepareWAMessageMedia(
        {
          sticker: webpBuffer,
          isAnimated,
          width: 512,
          height: 512,
        },
        {
          upload: (fp, o) => this.uploadMediaWithRetry(sock, fp, o),
          mediaUploadTimeoutMs: 55_000,
          logger,
        },
      ),
      MEDIA_PREPARE_TIMEOUT_MS,
      'Tempo esgotado ao enviar a figurinha para o servidor do WhatsApp.',
    );

    if (!prepared.stickerMessage) {
      throw new Error('Falha ao preparar a imagem WebP da figurinha.');
    }

    const safeQuoted = buildSafeQuotedMessage(quotedMsg);
    const selfId = sock.user.id;
    const sentKey = await this.sendWithGroupRecovery(sock, jid, async (opts) => {
      const waMsg = generateWAMessageFromContent(jid, prepared, {
        userJid: opts.userJid || selfId,
        quoted: safeQuoted,
        ephemeralExpiration: opts.ephemeralExpiration,
        messageId: generateMessageIDV2(selfId),
      });
      if (!waMsg.message?.stickerMessage || !waMsg.key?.id) {
        throw new Error('Falha ao montar a mensagem da figurinha.');
      }

      waMsg.message.stickerMessage.isAnimated = isAnimated;
      waMsg.message.stickerMessage.width = 512;
      waMsg.message.stickerMessage.height = 512;
      waMsg.message.stickerMessage.stickerSentTs = Date.now();
      waMsg.message.stickerMessage.isAvatar = false;
      waMsg.message.stickerMessage.isAiSticker = false;
      waMsg.message.stickerMessage.isLottie = false;

      this.rememberBotMessage(waMsg.key.id, waMsg.message);
      await this.enqueueGroupSend(jid, () =>
        relayWithAckAndTimeout(
          sock,
          jid,
          waMsg.message!,
          waMsg.key.id!,
          SEND_MESSAGE_TIMEOUT_MS,
          'Tempo esgotado ao enviar a figurinha pelo WhatsApp.',
          () => {
            this.recordDiagnostic(
              'warn',
              'send',
              'Figurinha entregue ao WhatsApp com lentidão ao salvar chaves locais.',
            );
          },
          opts.useCachedGroupMetadata,
        ),
      );
      return waMsg.key;
    });

    if (job) {
      job.stickerDelivered = true;
    }
    this.recordOutgoingChatAnchor(sentKey);
    this.markSendSuccess();
  }

  private async sendNativeSoundSticker(
    sock: WASocket,
    jid: string,
    webpBuffer: Buffer,
    oggBuffer: Buffer,
    durationSec: number,
    quotedMsg?: WAMessage,
    job?: QueuedStickerRequest,
    precomputedWaveform?: Uint8Array,
  ): Promise<void> {
    if (!sock.user?.id) {
      throw new Error('WhatsApp não autenticado para enviar figurinha com som.');
    }
    installSoundStickerProtoPatch();

    const seconds = Math.max(1, Math.round(durationSec || 3));

    // 1) Upload Sticker WebP (512x512 animated) and OGG Opus audio (ptt unset!) in parallel, reusing waveform when already computed
    const [visual, preparedAudio, waveform] = await withTimeout(
      Promise.all([
        prepareWAMessageMedia(
          {
            sticker: webpBuffer,
            isAnimated: true,
            width: 512,
            height: 512,
          },
          {
            upload: (fp, o) => this.uploadMediaWithRetry(sock, fp, o),
            mediaUploadTimeoutMs: 55_000,
            logger,
          },
        ),
        prepareWAMessageMedia(
          {
            audio: oggBuffer,
            mimetype: 'audio/ogg; codecs=opus',
            seconds,
          },
          {
            upload: (fp, o) => this.uploadMediaWithRetry(sock, fp, o),
            mediaUploadTimeoutMs: 55_000,
            logger,
          },
        ),
        precomputedWaveform && precomputedWaveform.length === 64
          ? Promise.resolve(precomputedWaveform)
          : computeOggWaveform(oggBuffer),
      ]),
      MEDIA_PREPARE_TIMEOUT_MS,
      'Tempo esgotado ao enviar os arquivos da figurinha para o servidor do WhatsApp.',
    );

    const audioMessage = preparedAudio.audioMessage;
    if (!audioMessage || !audioMessage.url || !audioMessage.directPath || !audioMessage.mediaKey || !audioMessage.fileEncSha256) {
      throw new Error('Falha ao enviar a faixa de áudio da figurinha para o WhatsApp.');
    }
    audioMessage.mimetype = 'audio/ogg; codecs=opus';
    audioMessage.seconds = seconds;
    delete audioMessage.ptt;
    audioMessage.streamingSidecar = await createStreamingSidecar(
      oggBuffer,
      audioMessage.mediaKey,
      audioMessage.fileEncSha256,
    );
    if (waveform && waveform.length === 64) {
      audioMessage.waveform = waveform;
    }

    if (!visual.stickerMessage) {
      throw new Error('Falha ao preparar a imagem WebP da figurinha.');
    }

    // 2) Assemble full WAMessage (preserving quoted contextInfo) and mark with field 134 sound wrapper
    const safeQuoted = buildSafeQuotedMessage(quotedMsg);
    const selfId = sock.user.id;
    const unregister = registerPendingSoundSticker(webpBuffer, audioMessage);
    try {
      const sentKey = await this.sendWithGroupRecovery(sock, jid, async (opts) => {
        const waMsg = generateWAMessageFromContent(jid, visual, {
          userJid: opts.userJid || selfId,
          quoted: safeQuoted,
          ephemeralExpiration: opts.ephemeralExpiration,
          messageId: generateMessageIDV2(selfId),
        });
        const content = waMsg.message as MarkedSoundMessage | null | undefined;
        if (!content?.stickerMessage || !waMsg.key?.id) {
          throw new Error('Falha ao montar a mensagem da figurinha com som.');
        }

        content.stickerMessage.isAnimated = true;
        content.stickerMessage.width = 512;
        content.stickerMessage.height = 512;
        content.stickerMessage.stickerSentTs = Date.now();
        content.stickerMessage.isAvatar = false;
        content.stickerMessage.isAiSticker = false;
        content.stickerMessage.isLottie = false;

        content[SOUND_STICKER_WRAPPER] = buildSoundStickerWrapper(
          content.stickerMessage,
          audioMessage,
        );

        this.rememberBotMessage(waMsg.key.id, content);
        await this.enqueueGroupSend(jid, () =>
          relayWithAckAndTimeout(
            sock,
            jid,
            content,
            waMsg.key.id!,
            SEND_MESSAGE_TIMEOUT_MS,
            'Tempo esgotado ao entregar a figurinha com som no WhatsApp.',
            () => {
              this.recordDiagnostic(
                'warn',
                'send',
                'Figurinha com som confirmada pelo WhatsApp com lentidão ao salvar chaves locais.',
              );
            },
            opts.useCachedGroupMetadata,
          ),
        );
        return waMsg.key;
      });
      if (job) {
        job.stickerDelivered = true;
      }
      this.recordOutgoingChatAnchor(sentKey);
      this.markSendSuccess();
    } finally {
      unregister();
    }
  }

  async sendStudioStickerToPhone(
    rawPhone: string,
    webpBuffer: Buffer,
    oggBuffer: Buffer | null,
    durationSec?: number,
  ): Promise<void> {
    if (!this.sock || this.status !== 'connected') {
      throw new Error('Conecte o WhatsApp do bot antes de enviar para um número.');
    }
    const digits = rawPhone.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) {
      throw new Error('Informe um número válido com DDI e DDD (ex: 5511999999999).');
    }
    const jid = `${digits}@s.whatsapp.net`;

    if (oggBuffer) {
      const safeDuration =
        typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0
          ? durationSec
          : 5;
      await this.sendNativeSoundSticker(this.sock, jid, webpBuffer, oggBuffer, safeDuration);
    } else {
      const isAnimated = webpBuffer.includes(Buffer.from('ANIM'));
      await this.sendPlainSticker(this.sock, jid, webpBuffer, isAnimated);
    }
  }

  recordLog(entry: ConversionLogItem): void {
    configStore.addLog(entry);
    this.emitUpdate();
  }
}

export const whatsappManager = new WhatsAppBotManager();
