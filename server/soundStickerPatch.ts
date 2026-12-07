import crypto from 'crypto';
import $protobuf from 'protobufjs/minimal.js';
import { getMediaKeys, proto } from '@whiskeysockets/baileys';

const PATCHED_FLAG = Symbol.for('figzap.soundStickerProtoPatched');
export const SOUND_STICKER_WRAPPER = Symbol.for('figzap.soundStickerWrapper');

const FIELD_FUTURE_PROOF_MESSAGE = 1;
const FIELD_STICKER = 26;
const FIELD_STICKER_AUDIO = 26;
const FIELD_SOUND_WRAPPER = 134;
const SIDECAR_CHUNK = 64 * 1024;
const SOUND_TAG = Buffer.from([0xb2, 0x08]); // (134 << 3) | 2 as varint

export type MarkedSoundMessage = proto.IMessage & {
  [SOUND_STICKER_WRAPPER]?: Uint8Array;
};

export interface PendingSoundSticker {
  audioMessage: proto.Message.IAudioMessage;
  expiresAt: number;
}

const pendingSoundStickers = new Map<string, PendingSoundSticker>();
const decodedStickerAudioMap = new WeakMap<object, proto.Message.IAudioMessage>();

export function getWebpSha256Base64(webpBuffer: Buffer): string {
  return crypto.createHash('sha256').update(webpBuffer).digest('base64');
}

function varint(value: number): Buffer {
  const bytes: number[] = [];
  let v = value;
  do {
    let byte = v % 128;
    v = Math.floor(v / 128);
    if (v > 0) byte |= 0x80;
    bytes.push(byte);
  } while (v > 0);
  return Buffer.from(bytes);
}

function lengthField(field: number, payload: Uint8Array): Buffer {
  return Buffer.concat([varint((field << 3) | 2), varint(payload.length), payload]);
}

/**
 * Builds the inner FutureProofMessage bytes for field 134:
 *   1 (Message) -> 26 (StickerMessage + 26: AudioMessage)
 */
export function buildSoundStickerWrapper(
  sticker: proto.Message.IStickerMessage,
  audio: proto.Message.IAudioMessage,
): Buffer {
  const stickerBytes = Buffer.concat([
    proto.Message.StickerMessage.encode(sticker).finish(),
    lengthField(FIELD_STICKER_AUDIO, proto.Message.AudioMessage.encode(audio).finish()),
  ]);
  const innerMessage = lengthField(FIELD_STICKER, stickerBytes);
  return lengthField(FIELD_FUTURE_PROOF_MESSAGE, innerMessage);
}

/**
 * Computes WhatsApp streamingSidecar for AudioMessage:
 * chained 10-byte HMAC-SHA256 per 64 KiB encrypted AES-CBC chunk.
 */
export async function createStreamingSidecar(
  audio: Buffer,
  mediaKey: Uint8Array,
  fileEncSha256: Uint8Array,
): Promise<Buffer> {
  const { iv, cipherKey, macKey } = await getMediaKeys(Buffer.from(mediaKey), 'audio');
  if (!iv || !cipherKey || !macKey) {
    throw new Error('Não foi possível derivar as chaves do áudio da figurinha.');
  }

  const cipher = crypto.createCipheriv('aes-256-cbc', cipherKey, iv);
  const encrypted = Buffer.concat([cipher.update(audio), cipher.final()]);
  const mac = crypto.createHmac('sha256', macKey).update(iv).update(encrypted).digest().subarray(0, 10);
  const encHash = crypto.createHash('sha256').update(encrypted).update(mac).digest();

  if (
    encHash.length !== fileEncSha256.length ||
    !crypto.timingSafeEqual(encHash, Buffer.from(fileEncSha256))
  ) {
    throw new Error('Hash do áudio criptografado não confere com o upload.');
  }

  const parts: Buffer[] = [];
  for (let start = 0; start < encrypted.length; start += SIDECAR_CHUNK) {
    const previous = start === 0 ? iv : encrypted.subarray(start - 16, start);
    const chunk = encrypted.subarray(start, start + SIDECAR_CHUNK);
    parts.push(
      crypto.createHmac('sha256', macKey).update(previous).update(chunk).digest().subarray(0, 10),
    );
  }
  return Buffer.concat(parts);
}

export function registerPendingSoundSticker(
  webpBuffer: Buffer,
  audioMessage: proto.Message.IAudioMessage,
): () => void {
  const key = getWebpSha256Base64(webpBuffer);
  const now = Date.now();
  for (const [existingKey, val] of pendingSoundStickers.entries()) {
    if (val.expiresAt < now) {
      pendingSoundStickers.delete(existingKey);
    }
  }
  pendingSoundStickers.set(key, {
    audioMessage,
    expiresAt: now + 90_000,
  });
  return () => {
    pendingSoundStickers.delete(key);
  };
}

export function getEmbeddedStickerAudio(
  stickerMsg?: proto.Message.IStickerMessage | null,
): proto.Message.IAudioMessage | null {
  if (!stickerMsg || typeof stickerMsg !== 'object') return null;
  return decodedStickerAudioMap.get(stickerMsg) || null;
}

function decodeStickerWithAudio(
  bytes: Uint8Array,
): { stickerMessage: proto.Message.StickerMessage; audioMessage: proto.Message.IAudioMessage | null } {
  const stickerMessage = proto.Message.StickerMessage.decode(bytes);
  let audioMessage: proto.Message.IAudioMessage | null = null;

  const reader = $protobuf.Reader.create(bytes);
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    const fieldNo = tag >>> 3;
    const wireType = tag & 7;
    if (fieldNo === FIELD_STICKER_AUDIO && wireType === 2) {
      const len = reader.uint32();
      const subBytes = reader.buf.subarray(reader.pos, reader.pos + len);
      reader.pos += len;
      audioMessage = proto.Message.AudioMessage.decode(subBytes);
    } else {
      reader.skipType(wireType);
    }
  }

  return { stickerMessage, audioMessage };
}

function tryDecodeField134SoundSticker(
  rawBuf: Uint8Array,
  startPos: number,
  endPos: number,
): { innerMessage: proto.Message; audioMessage: proto.Message.IAudioMessage | null } | null {
  const slice = rawBuf.subarray(startPos, endPos);
  if (Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).indexOf(SOUND_TAG) < 0) {
    return null;
  }

  const reader = $protobuf.Reader.create(slice);
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    const fieldNo = tag >>> 3;
    const wireType = tag & 7;
    if (fieldNo === FIELD_SOUND_WRAPPER && wireType === 2) {
      const outerLen = reader.uint32();
      const outerEnd = reader.pos + outerLen;
      while (reader.pos < outerEnd) {
        const innerTag = reader.uint32();
        const innerField = innerTag >>> 3;
        const innerWire = innerTag & 7;
        if (innerField === FIELD_FUTURE_PROOF_MESSAGE && innerWire === 2) {
          const msgLen = reader.uint32();
          const msgEnd = reader.pos + msgLen;
          const msgBytes = reader.buf.subarray(reader.pos, msgEnd);
          reader.pos = msgEnd;

          const innerMessage = proto.Message.decode(msgBytes);
          let audioMessage: proto.Message.IAudioMessage | null = null;

          const msgReader = $protobuf.Reader.create(msgBytes);
          while (msgReader.pos < msgReader.len) {
            const mTag = msgReader.uint32();
            const mField = mTag >>> 3;
            const mWire = mTag & 7;
            if (mField === FIELD_STICKER && mWire === 2) {
              const sLen = msgReader.uint32();
              const sBytes = msgReader.buf.subarray(msgReader.pos, msgReader.pos + sLen);
              msgReader.pos += sLen;
              const decoded = decodeStickerWithAudio(sBytes);
              innerMessage.stickerMessage = decoded.stickerMessage;
              audioMessage = decoded.audioMessage;
            } else {
              msgReader.skipType(mWire);
            }
          }

          return { innerMessage, audioMessage };
        } else {
          reader.skipType(innerWire);
        }
      }
    } else {
      reader.skipType(wireType);
    }
  }
  return null;
}

export function installSoundStickerProtoPatch(): void {
  const MessageClass = proto.Message as unknown as {
    encode: (m: proto.IMessage, w?: $protobuf.Writer) => $protobuf.Writer;
    decode: (r: $protobuf.Reader | Uint8Array, l?: number, e?: number) => proto.Message;
    [PATCHED_FLAG]?: boolean;
  };

  if (MessageClass[PATCHED_FLAG]) {
    return;
  }
  MessageClass[PATCHED_FLAG] = true;

  const originalEncode = MessageClass.encode;
  const originalDecode = MessageClass.decode;

  MessageClass.encode = function patchedMessageEncode(
    m: proto.IMessage,
    w?: $protobuf.Writer,
  ): $protobuf.Writer {
    const marked = m as MarkedSoundMessage | null | undefined;
    const prebuiltWrapper = marked?.[SOUND_STICKER_WRAPPER];

    if (prebuiltWrapper) {
      const { stickerMessage: _visibleOnlyToBaileys, ...rest } = m as Record<string, unknown>;
      const out = originalEncode.call(proto.Message, rest as proto.IMessage, w);
      out.uint32((FIELD_SOUND_WRAPPER << 3) | 2).bytes(prebuiltWrapper);
      return out;
    }

    const stickerMsg = m?.stickerMessage;
    if (stickerMsg?.fileSha256 && pendingSoundStickers.size > 0) {
      const shaKey = Buffer.from(stickerMsg.fileSha256).toString('base64');
      const soundData = pendingSoundStickers.get(shaKey);
      if (soundData && soundData.expiresAt >= Date.now()) {
        const wrapper = buildSoundStickerWrapper(stickerMsg, soundData.audioMessage);
        const { stickerMessage: _visibleOnlyToBaileys, ...rest } = m as Record<string, unknown>;
        const out = originalEncode.call(proto.Message, rest as proto.IMessage, w);
        out.uint32((FIELD_SOUND_WRAPPER << 3) | 2).bytes(wrapper);
        return out;
      }
    }

    return originalEncode.call(proto.Message, m, w);
  };

  MessageClass.decode = function patchedMessageDecode(
    r: $protobuf.Reader | Uint8Array,
    l?: number,
    e?: number,
  ): proto.Message {
    const reader = r instanceof $protobuf.Reader ? r : $protobuf.Reader.create(r);
    const startPos = reader.pos;
    const msg = originalDecode.call(proto.Message, reader, l, e);
    const endPos = reader.pos;

    if (!msg.stickerMessage && reader.buf && endPos > startPos) {
      try {
        const extracted = tryDecodeField134SoundSticker(reader.buf, startPos, endPos);
        if (extracted?.innerMessage?.stickerMessage) {
          msg.stickerMessage = extracted.innerMessage.stickerMessage;
          if (extracted.audioMessage) {
            decodedStickerAudioMap.set(msg.stickerMessage, extracted.audioMessage);
          }
        }
      } catch {
        // fallback cleanly to original decoded message
      }
    }

    return msg;
  };
}
