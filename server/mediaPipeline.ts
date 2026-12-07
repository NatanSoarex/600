import { execFile, spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import webp from 'node-webpmux';

const execFileAsync = promisify(execFile);

const MAX_STICKER_BYTES = 480 * 1024; // 480 KB safe limit for WhatsApp animated WebP stickers
const MAX_AUDIO_BYTES = 920 * 1024; // Safely below WhatsApp's ~950 KB sound sticker audio cap
const FFPROBE_TIMEOUT_MS = 15_000;
const FFMPEG_TIMEOUT_MS = 45_000;

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error('O processamento deste pedido demorou demais e foi cancelado para liberar a fila.');
  }
}

function formatFfmpegError(err: unknown, fallback: string, signal?: AbortSignal): Error {
  if (signal?.aborted || (err as { name?: string })?.name === 'AbortError') {
    return new Error('O processamento deste pedido demorou demais e foi cancelado para liberar a fila.');
  }
  const raw = err instanceof Error ? err.message : String(err || '');
  const lower = raw.toLowerCase();
  if ((err as { killed?: boolean })?.killed || lower.includes('etimedout') || lower.includes('timed out')) {
    return new Error('O vídeo demorou demais para ser processado. Tente um trecho menor (até 10s).');
  }
  if (
    lower.includes('invalid data found') ||
    lower.includes('moov atom not found') ||
    lower.includes('does not contain any stream') ||
    lower.includes('error opening input')
  ) {
    return new Error('O arquivo de mídia parece estar corrompido ou em um formato incompatível.');
  }
  return new Error(fallback);
}

async function runFfprobe(
  args: string[],
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  throwIfAborted(signal);
  try {
    return await execFileAsync('ffprobe', args, {
      timeout: FFPROBE_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      signal,
    });
  } catch (err) {
    throw formatFfmpegError(err, 'Não foi possível ler os dados do arquivo de mídia.', signal);
  }
}

async function runFfmpeg(
  args: string[],
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  throwIfAborted(signal);
  try {
    const finalArgs = args[0] === '-nostdin' ? args : ['-nostdin', ...args];
    return await execFileAsync('ffmpeg', finalArgs, {
      timeout: FFMPEG_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      signal,
    });
  } catch (err) {
    throw formatFfmpegError(err, 'Não foi possível converter esta mídia para figurinha.', signal);
  }
}

export interface StickerMetadataOptions {
  packName: string;
  authorName: string;
  emojis?: string[];
}

export interface VideoPipelineOptions extends StickerMetadataOptions {
  maxDurationSec: number;
  cropSquare: boolean;
  extractAudio: boolean;
  strictAudioProtection?: boolean;
  generateMp3Preview?: boolean;
  stickerOnlyCommand?: string;
  signal?: AbortSignal;
}

export interface MediaProbeResult {
  durationSec: number;
  hasAudio: boolean;
  hasVideo: boolean;
  width: number;
  height: number;
}

export interface VideoPipelineResult {
  webpBuffer: Buffer;
  oggBuffer: Buffer | null;
  mp3Buffer: Buffer | null;
  waveform?: Uint8Array;
  durationSec: number;
  hasAudio: boolean;
  audioVerified: boolean;
  webpSizeKb: number;
  audioSizeKb: number;
}

function createWhatsAppExif(options: StickerMetadataOptions): Buffer {
  const json = {
    'sticker-pack-id': crypto.randomUUID(),
    'sticker-pack-name': options.packName || 'Criado por Neitan',
    'sticker-pack-publisher': options.authorName || 'natansoarex',
    emojis: options.emojis && options.emojis.length > 0 ? options.emojis : ['🔊', '🎬'],
  };

  const exifAttr = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ]);
  const jsonBuffer = Buffer.from(JSON.stringify(json), 'utf-8');
  const exif = Buffer.concat([exifAttr, jsonBuffer]);
  exif.writeUIntLE(jsonBuffer.length, 14, 4);
  return exif;
}

async function injectExifIntoWebp(webpBuffer: Buffer, options: StickerMetadataOptions): Promise<Buffer> {
  try {
    const img = new webp.Image();
    await img.load(webpBuffer);
    img.exif = createWhatsAppExif(options);
    const saved = await img.save(null);
    return Buffer.isBuffer(saved) ? saved : Buffer.from(saved);
  } catch {
    return webpBuffer;
  }
}

export async function verifyWebpExif(webpBuffer: Buffer): Promise<boolean> {
  try {
    const img = new webp.Image();
    await img.load(webpBuffer);
    return Boolean(img.exif && img.exif.length > 22);
  } catch {
    return false;
  }
}

export async function probeMedia(
  filePath: string,
  signal?: AbortSignal,
): Promise<MediaProbeResult> {
  const { stdout } = await runFfprobe(
    [
      '-v',
      'quiet',
      '-analyzeduration',
      '800000',
      '-probesize',
      '800000',
      '-print_format',
      'json',
      '-show_entries',
      'format=duration:stream=codec_type,width,height,duration',
      '-show_format',
      '-show_streams',
      filePath,
    ],
    signal,
  );

  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<{ codec_type?: string; width?: number; height?: number; duration?: string }>;
  };

  const streams = parsed.streams || [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');

  const rawDuration = Number(parsed.format?.duration || videoStream?.duration || 0);
  const durationSec = Number.isFinite(rawDuration) && rawDuration > 0 ? Number(rawDuration.toFixed(1)) : 0;

  return {
    durationSec,
    hasAudio: Boolean(audioStream),
    hasVideo: Boolean(videoStream),
    width: videoStream?.width || 512,
    height: videoStream?.height || 512,
  };
}

const IS_LOW_HARDWARE =
  os.totalmem() <= 1536 * 1024 * 1024 ||
  os.cpus().length <= 1;
const IS_LOW_RESOURCE =
  Boolean(process.env.RENDER) ||
  IS_LOW_HARDWARE;
const MAX_FFMPEG_CONCURRENCY = IS_LOW_HARDWARE ? 1 : 2;
const MAX_AUDIO_ONLY_CONCURRENCY = IS_LOW_HARDWARE ? 2 : 4;
let activeFfmpegCount = 0;
const ffmpegWaiters: Array<() => void> = [];
let activeAudioCount = 0;
const audioWaiters: Array<() => void> = [];

function getFfmpegThreadArgs(): string[] {
  const cpuCount = os.cpus().length;
  if (IS_LOW_RESOURCE || cpuCount <= 1 || activeFfmpegCount > 1) {
    return ['-threads', '1'];
  }
  return ['-threads', String(Math.min(2, cpuCount))];
}

async function withSemaphore<T>(
  getCount: () => number,
  setCount: (n: number) => void,
  max: number,
  waiters: Array<() => void>,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  throwIfAborted(signal);
  if (getCount() >= max) {
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        const idx = waiters.indexOf(wake);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error('O processamento deste pedido demorou demais e foi cancelado para liberar a fila.'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      waiters.push(wake);
    });
  }
  throwIfAborted(signal);
  setCount(getCount() + 1);
  try {
    return await fn();
  } finally {
    setCount(getCount() - 1);
    const next = waiters.shift();
    if (next) next();
  }
}

async function withFfmpegSlot<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return withSemaphore(
    () => activeFfmpegCount,
    (n) => {
      activeFfmpegCount = n;
    },
    MAX_FFMPEG_CONCURRENCY,
    ffmpegWaiters,
    fn,
    signal,
  );
}

async function withAudioSlot<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return withSemaphore(
    () => activeAudioCount,
    (n) => {
      activeAudioCount = n;
    },
    MAX_AUDIO_ONLY_CONCURRENCY,
    audioWaiters,
    fn,
    signal,
  );
}

interface WebpPass {
  fps: number;
  size: number;
  q: number;
  level: number;
}

function selectWebpPasses(durationSec: number): WebpPass[] {
  if (IS_LOW_RESOURCE) {
    // On Render / 1-vCPU instances, start at an efficient size/quality so most stickers pass on the 1st encode
    if (durationSec <= 4.5) {
      return [
        { fps: 10, size: 320, q: 24, level: 0 },
        { fps: 8, size: 280, q: 17, level: 0 },
        { fps: 6, size: 240, q: 11, level: 0 },
      ];
    }
    if (durationSec <= 7.5) {
      return [
        { fps: 8, size: 296, q: 18, level: 0 },
        { fps: 6, size: 256, q: 13, level: 0 },
        { fps: 5, size: 224, q: 8, level: 1 },
      ];
    }
    return [
      { fps: 7, size: 272, q: 14, level: 0 },
      { fps: 6, size: 240, q: 10, level: 0 },
      { fps: 5, size: 212, q: 7, level: 1 },
    ];
  }

  if (durationSec <= 4.5) {
    return [
      { fps: 11, size: 368, q: 28, level: 0 },
      { fps: 9, size: 312, q: 19, level: 0 },
      { fps: 7, size: 264, q: 13, level: 0 },
      { fps: 6, size: 232, q: 9, level: 1 },
    ];
  }
  if (durationSec <= 7.5) {
    return [
      { fps: 9, size: 336, q: 21, level: 0 },
      { fps: 7, size: 288, q: 15, level: 0 },
      { fps: 6, size: 248, q: 10, level: 0 },
      { fps: 5, size: 220, q: 7, level: 1 },
    ];
  }
  return [
    { fps: 8, size: 304, q: 16, level: 0 },
    { fps: 7, size: 272, q: 12, level: 0 },
    { fps: 6, size: 240, q: 9, level: 0 },
    { fps: 5, size: 216, q: 6, level: 1 },
  ];
}

function buildVideoFilter(fps: number, size: number, cropSquare: boolean): string {
  if (cropSquare) {
    // Opaque square crop does not need an alpha plane, saving memory bandwidth and WebP encode time
    return `fps=${fps},scale=${size}:${size}:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=${size}:${size},setsar=1,format=yuv420p`;
  }
  return `fps=${fps},scale=${size}:${size}:force_original_aspect_ratio=decrease:flags=fast_bilinear,setsar=1,format=yuva420p,pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=black@0`;
}

function isWebpBuffer(buf: Buffer): boolean {
  return (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  );
}

interface WebpImageWithAnim extends InstanceType<typeof webp.Image> {
  hasAnim?: boolean;
  frames?: Array<{ delay?: number }>;
  demux?: (opts: { path?: string; prefix?: string }) => Promise<void>;
}

async function reencodeOversizedAnimatedWebp(
  img: WebpImageWithAnim,
  options: StickerMetadataOptions & { cropSquare?: boolean; signal?: AbortSignal },
): Promise<{ webpBuffer: Buffer; webpSizeKb: number; isAnimated: boolean } | null> {
  if (!img.hasAnim || !Array.isArray(img.frames) || img.frames.length === 0 || typeof img.demux !== 'function') {
    return null;
  }

  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'figzap_webp_demux_'));
  const concatFile = path.join(tempDir, 'frames.txt');
  const mp4Path = path.join(tempDir, 'anim.mp4');

  try {
    await img.demux({ path: tempDir, prefix: 'frame' });
    const entries = await fs.promises.readdir(tempDir);
    const frameFiles = entries
      .filter((name) => /^frame_\d+\.webp$/i.test(name))
      .sort((a, b) => {
        const na = Number(a.match(/\d+/)?.[0] || 0);
        const nb = Number(b.match(/\d+/)?.[0] || 0);
        return na - nb;
      });

    if (frameFiles.length === 0) {
      return null;
    }

    const lines: string[] = [];
    for (let i = 0; i < frameFiles.length; i++) {
      const framePath = path.join(tempDir, frameFiles[i]).replace(/'/g, "'\\''");
      const rawDelayMs = Number(img.frames[i]?.delay ?? 100);
      const delaySec = Math.max(0.03, Math.min(2.0, (rawDelayMs > 0 ? rawDelayMs : 100) / 1000));
      lines.push(`file '${framePath}'`);
      lines.push(`duration ${delaySec.toFixed(3)}`);
    }
    const lastFramePath = path.join(tempDir, frameFiles[frameFiles.length - 1]).replace(/'/g, "'\\''");
    lines.push(`file '${lastFramePath}'`);
    await fs.promises.writeFile(concatFile, lines.join('\n'), 'utf-8');

    await runFfmpeg(
      [
        '-y',
        ...getFfmpegThreadArgs(),
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        concatFile,
        '-t',
        '10',
        '-vf',
        'fps=12,scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1,format=yuv420p',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-crf',
        '23',
        '-pix_fmt',
        'yuv420p',
        mp4Path,
      ],
      options.signal,
    );

    const mp4Buf = await fs.promises.readFile(mp4Path);
    const vidRes = await videoToStickerAndAudio(mp4Buf, 'mp4', {
      packName: options.packName,
      authorName: options.authorName,
      emojis: options.emojis,
      maxDurationSec: 10,
      cropSquare: options.cropSquare !== false,
      extractAudio: false,
      strictAudioProtection: false,
      generateMp3Preview: false,
      signal: options.signal,
    });
    return {
      webpBuffer: vidRes.webpBuffer,
      webpSizeKb: vidRes.webpSizeKb,
      isAnimated: true,
    };
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function imageToWebpSticker(
  inputBuffer: Buffer,
  ext: string,
  options: StickerMetadataOptions & { cropSquare?: boolean; signal?: AbortSignal },
): Promise<{ webpBuffer: Buffer; webpSizeKb: number; isAnimated: boolean }> {
  const isWebpInput = ext.toLowerCase() === 'webp' || isWebpBuffer(inputBuffer);
  if (isWebpInput) {
    try {
      const img = new webp.Image() as WebpImageWithAnim;
      await img.load(inputBuffer);
      const isAnim = Boolean(img.hasAnim);

      // Animated WebP cannot be decoded directly by FFmpeg; preserve valid stickers or demux-reencode oversized ones
      if (isAnim) {
        if (inputBuffer.length <= MAX_STICKER_BYTES) {
          img.exif = createWhatsAppExif(options);
          const saved = await img.save(null);
          const webpBuffer = Buffer.isBuffer(saved) ? saved : Buffer.from(saved);
          if (webpBuffer.length <= MAX_STICKER_BYTES + 24 * 1024) {
            return {
              webpBuffer,
              webpSizeKb: Math.max(1, Math.round(webpBuffer.length / 1024)),
              isAnimated: true,
            };
          }
        }
        const reencoded = await reencodeOversizedAnimatedWebp(img, options);
        if (reencoded) {
          return reencoded;
        }
      }

      // Fast path for already-512x512 static WebP stickers under WhatsApp cap
      if (!isAnim && img.width === 512 && img.height === 512 && inputBuffer.length <= MAX_STICKER_BYTES) {
        img.exif = createWhatsAppExif(options);
        const saved = await img.save(null);
        const webpBuffer = Buffer.isBuffer(saved) ? saved : Buffer.from(saved);
        if (webpBuffer.length <= MAX_STICKER_BYTES) {
          return {
            webpBuffer,
            webpSizeKb: Math.max(1, Math.round(webpBuffer.length / 1024)),
            isAnimated: false,
          };
        }
      }
    } catch (err) {
      throwIfAborted(options.signal);
      // Fall through to FFmpeg for static images or corrupt/unknown containers
    }
  }

  const tempId = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const safeExt = (ext || 'png').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'png';
  const inputPath = path.join(os.tmpdir(), `figzap_img_in_${tempId}.${safeExt}`);
  const outputPath = path.join(os.tmpdir(), `figzap_img_out_${tempId}.webp`);

  try {
    await fs.promises.writeFile(inputPath, inputBuffer);
    const shouldZoomCrop = options.cropSquare !== false;
    const normalizedExt = (ext || 'png').toLowerCase();
    const isOpaqueFormat = normalizedExt === 'jpg' || normalizedExt === 'jpeg' || normalizedExt === 'bmp';
    const vf = shouldZoomCrop
      ? `scale=512:512:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=512:512,setsar=1,format=${isOpaqueFormat ? 'yuv420p' : 'rgba'}`
      : 'scale=512:512:force_original_aspect_ratio=decrease:flags=fast_bilinear,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,setsar=1';

    await runFfmpeg(
      [
        '-y',
        ...getFfmpegThreadArgs(),
        '-i',
        inputPath,
        '-frames:v',
        '1',
        '-vcodec',
        'libwebp',
        '-vf',
        vf,
        '-lossless',
        '0',
        '-compression_level',
        '0',
        '-q:v',
        '75',
        '-preset',
        'picture',
        outputPath,
      ],
      options.signal,
    );

    const rawWebp = await fs.promises.readFile(outputPath);
    const webpBuffer = await injectExifIntoWebp(rawWebp, options);
    return {
      webpBuffer,
      webpSizeKb: Math.max(1, Math.round(webpBuffer.length / 1024)),
      isAnimated: false,
    };
  } finally {
    for (const file of [inputPath, outputPath]) {
      fs.promises.unlink(file).catch(() => {});
    }
  }
}

async function normalizeVideoClipToLimit(
  sourcePath: string,
  normalizedPath: string,
  maxSec: number,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await runFfmpeg(
      [
        '-y',
        ...getFfmpegThreadArgs(),
        '-fflags',
        '+genpts+igndts',
        '-err_detect',
        'ignore_err',
        '-i',
        sourcePath,
        '-t',
        String(maxSec),
        '-map',
        '0:v:0',
        '-map',
        '0:a:0?',
        '-vf',
        "fps=15,scale='min(512,iw)':'min(512,ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1,format=yuv420p",
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-crf',
        '23',
        '-c:a',
        'aac',
        '-ac',
        '1',
        '-ar',
        '48000',
        '-b:a',
        '96k',
        '-avoid_negative_ts',
        'make_zero',
        '-movflags',
        '+faststart',
        normalizedPath,
      ],
      signal,
    );
  } catch (err) {
    throwIfAborted(signal);
    if (err instanceof Error && err.message.includes('liberar a fila')) throw err;
    // Fallback without audio stream if source audio codec is unreadable
    await runFfmpeg(
      [
        '-y',
        ...getFfmpegThreadArgs(),
        '-fflags',
        '+genpts+igndts',
        '-err_detect',
        'ignore_err',
        '-i',
        sourcePath,
        '-t',
        String(maxSec),
        '-map',
        '0:v:0',
        '-an',
        '-vf',
        "fps=15,scale='min(512,iw)':'min(512,ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1,format=yuv420p",
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-crf',
        '23',
        '-avoid_negative_ts',
        'make_zero',
        '-movflags',
        '+faststart',
        normalizedPath,
      ],
      signal,
    );
  }
}

export function videoToStickerAndAudio(
  inputBuffer: Buffer,
  ext: string,
  options: VideoPipelineOptions,
): Promise<VideoPipelineResult> {
  const inputByteLength = inputBuffer.length;
  let pendingInput: Buffer | null = inputBuffer;
  const takeInputBuffer = (): Buffer => {
    const buf = pendingInput;
    pendingInput = null;
    if (!buf) {
      throw new Error('Buffer de mídia já consumido.');
    }
    return buf;
  };
  return runVideoPipeline(takeInputBuffer, inputByteLength, ext, options);
}

async function runVideoPipeline(
  takeInputBuffer: () => Buffer,
  inputByteLength: number,
  ext: string,
  options: VideoPipelineOptions,
): Promise<VideoPipelineResult> {
  const { signal } = options;
  return withFfmpegSlot(async () => {
    const tempId = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const safeExt = (ext || 'mp4').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'mp4';
    const rawInputPath = path.join(os.tmpdir(), `figzap_vid_in_${tempId}.${safeExt}`);
    const normalizedPath = path.join(os.tmpdir(), `figzap_vid_norm_${tempId}.mp4`);
    const outputWebpPath = path.join(os.tmpdir(), `figzap_vid_out_${tempId}.webp`);
    const outputOggPath = path.join(os.tmpdir(), `figzap_vid_out_${tempId}.ogg`);
    const outputMp3Path = path.join(os.tmpdir(), `figzap_vid_out_${tempId}.mp3`);
    const outputPcmPath = path.join(os.tmpdir(), `figzap_vid_wf_${tempId}.s16`);

    try {
      await fs.promises.writeFile(rawInputPath, takeInputBuffer());
      const maxSec = Math.min(10, Math.max(2, options.maxDurationSec || 10));

      let workingInputPath = rawInputPath;
      let normalizedCreated = false;
      const ensureNormalizedWorkingInput = async (): Promise<MediaProbeResult> => {
        if (!normalizedCreated) {
          await normalizeVideoClipToLimit(rawInputPath, normalizedPath, maxSec, signal);
          normalizedCreated = true;
          workingInputPath = normalizedPath;
        }
        const normProbe = await probeMedia(workingInputPath, signal);
        if (!normProbe.hasVideo) {
          throw new Error('O arquivo enviado não contém vídeo válido para gerar figurinha.');
        }
        return normProbe;
      };

      let probe: MediaProbeResult;
      try {
        probe = await probeMedia(rawInputPath, signal);
      } catch (err) {
        throwIfAborted(signal);
        // Recovery layer: salvage quirky containers/headers by trimming & normalizing first
        probe = await ensureNormalizedWorkingInput();
      }

      if (!probe.hasVideo) {
        throw new Error('O arquivo enviado não contém vídeo válido para gerar figurinha.');
      }

      // Only pre-normalize upfront for huge >50 MB or >4K inputs; normal clips run directly in 1 pass via -t
      if (
        !normalizedCreated &&
        (inputByteLength > 50 * 1024 * 1024 || Math.max(probe.width, probe.height) > 2160)
      ) {
        try {
          probe = await ensureNormalizedWorkingInput();
        } catch (err) {
          throwIfAborted(signal);
          // Proceed with original input if optional pre-trim is unnecessary
        }
      }

      const effectiveDuration =
        probe.durationSec > 0 ? Number(Math.min(probe.durationSec, maxSec).toFixed(1)) : maxSec;

      const wantAudio = options.extractAudio && probe.hasAudio;
      if (options.extractAudio && options.strictAudioProtection && !probe.hasAudio) {
        throw new Error(
          `Este vídeo ou GIF não possui faixa de áudio. Envie um vídeo com som ou use o comando ${options.stickerOnlyCommand || '!fig'} para figurinha sem áudio.`,
        );
      }

      const passes = selectWebpPasses(effectiveDuration);
      const fadeOut = Math.max(0, effectiveDuration - 0.12).toFixed(3);
      const wantMp3 = Boolean(options.generateMp3Preview && wantAudio);

      const buildWebpOutputArgs = (pass: WebpPass): string[] => [
        '-map',
        '0:v:0',
        '-vcodec',
        'libwebp',
        '-vf',
        buildVideoFilter(pass.fps, pass.size, options.cropSquare),
        '-loop',
        '0',
        '-lossless',
        '0',
        '-compression_level',
        String(pass.level),
        '-q:v',
        String(pass.q),
        '-preset',
        'default',
        '-an',
        '-vsync',
        'cfr',
        outputWebpPath,
      ];

      let chosenWebpBuffer: Buffer | null = null;
      let oggBuffer: Buffer | null = null;
      let mp3Buffer: Buffer | null = null;
      let precomputedWaveform: Uint8Array | undefined;
      let audioVerified = false;
      let detectedMaxDb: number | null = null;
      let audioExtractedInCombinedPass = false;

      // Pass 1: Single FFmpeg invocation decoding the input once to emit WebP + OGG + tiny PCM waveform (+ optional MP3)
      const firstPass = passes[0];
      if (wantAudio) {
        try {
          const combinedArgs = [
            '-y',
            ...getFfmpegThreadArgs(),
            '-fflags',
            '+genpts+igndts',
            '-err_detect',
            'ignore_err',
            '-i',
            workingInputPath,
            '-t',
            String(effectiveDuration),
            ...buildWebpOutputArgs(firstPass),
            '-map',
            '0:a:0',
            '-vn',
            '-sn',
            '-dn',
            '-ac',
            '1',
            '-ar',
            '48000',
            '-af',
            `aresample=async=1:first_pts=0,afade=t=in:d=0.02,afade=t=out:st=${fadeOut}:d=0.12,volumedetect`,
            '-c:a',
            'libopus',
            '-b:a',
            '48k',
            '-application',
            'audio',
            '-map_metadata',
            '-1',
            '-f',
            'ogg',
            outputOggPath,
            '-map',
            '0:a:0',
            '-vn',
            '-sn',
            '-dn',
            '-t',
            String(Math.min(effectiveDuration, 4)),
            '-ac',
            '1',
            '-ar',
            '500',
            '-f',
            's16le',
            outputPcmPath,
          ];
          if (wantMp3) {
            combinedArgs.push(
              '-map',
              '0:a:0',
              '-vn',
              '-sn',
              '-dn',
              '-c:a',
              'libmp3lame',
              '-b:a',
              '96k',
              outputMp3Path,
            );
          }
          const { stderr } = await runFfmpeg(combinedArgs, signal);
          const volMatch = /max_volume:\s*(-?[\d.]+|-inf)\s*dB/.exec(stderr || '');
          if (volMatch?.[1]) {
            detectedMaxDb = volMatch[1] === '-inf' ? -Infinity : Number(volMatch[1]);
          }
          const readOptional = async (p: string): Promise<Buffer | null> => {
            try {
              return await fs.promises.readFile(p);
            } catch {
              return null;
            }
          };
          const [webpCand, oggCand, mp3Cand, pcmCand] = await Promise.all([
            readOptional(outputWebpPath),
            readOptional(outputOggPath),
            wantMp3 ? readOptional(outputMp3Path) : Promise.resolve(null),
            readOptional(outputPcmPath),
          ]);
          if (webpCand && webpCand.length > 256) {
            chosenWebpBuffer = webpCand;
          }
          if (oggCand && oggCand.length > 256) {
            audioExtractedInCombinedPass = true;
          }
          if (mp3Cand) {
            mp3Buffer = mp3Cand;
          }
          if (pcmCand) {
            precomputedWaveform = computeWaveformFromS16le(pcmCand);
          }
        } catch {
          throwIfAborted(signal);
          // Combined pass failed (e.g. unusual stream/VFR/filter); fall through to separate + recovery passes
          chosenWebpBuffer = null;
          audioExtractedInCombinedPass = false;
          precomputedWaveform = undefined;
          await fs.promises.unlink(outputOggPath).catch(() => {});
        }
      }

      // If audio was not extracted in combined pass, run dedicated audio extraction with safe stereo fallback
      if (wantAudio && !audioExtractedInCombinedPass) {
        try {
          const { stderr } = await runFfmpeg(
            [
              '-y',
              ...getFfmpegThreadArgs(),
              '-fflags',
              '+genpts+igndts',
              '-i',
              workingInputPath,
              '-t',
              String(effectiveDuration),
              '-map',
              '0:a:0',
              '-vn',
              '-sn',
              '-dn',
              '-ac',
              '1',
              '-ar',
              '48000',
              '-af',
              `aresample=async=1:first_pts=0,afade=t=in:d=0.02,afade=t=out:st=${fadeOut}:d=0.12,volumedetect`,
              '-c:a',
              'libopus',
              '-b:a',
              '48k',
              '-application',
              'audio',
              '-map_metadata',
              '-1',
              '-f',
              'ogg',
              outputOggPath,
            ],
            signal,
          );
          const volMatch = /max_volume:\s*(-?[\d.]+|-inf)\s*dB/.exec(stderr || '');
          if (volMatch?.[1]) {
            detectedMaxDb = volMatch[1] === '-inf' ? -Infinity : Number(volMatch[1]);
          }
        } catch {
          throwIfAborted(signal);
          try {
            await runFfmpeg(
              [
                '-y',
                ...getFfmpegThreadArgs(),
                '-fflags',
                '+genpts+igndts',
                '-i',
                workingInputPath,
                '-t',
                String(effectiveDuration),
                '-map',
                '0:a:0',
                '-vn',
                '-sn',
                '-dn',
                '-c:a',
                'libopus',
                '-b:a',
                '48k',
                '-ar',
                '48000',
                '-ac',
                '2',
                '-map_metadata',
                '-1',
                '-f',
                'ogg',
                outputOggPath,
              ],
              signal,
            );
          } catch {
            throwIfAborted(signal);
            if (!normalizedCreated) {
              const normProbe = await ensureNormalizedWorkingInput();
              if (normProbe.hasAudio) {
                await runFfmpeg(
                  [
                    '-y',
                    ...getFfmpegThreadArgs(),
                    '-i',
                    workingInputPath,
                    '-t',
                    String(effectiveDuration),
                    '-map',
                    '0:a:0',
                    '-vn',
                    '-sn',
                    '-dn',
                    '-c:a',
                    'libopus',
                    '-b:a',
                    '48k',
                    '-ar',
                    '48000',
                    '-ac',
                    '1',
                    '-map_metadata',
                    '-1',
                    '-f',
                    'ogg',
                    outputOggPath,
                  ],
                  signal,
                );
              }
            }
          }
        }
      }

      if (wantAudio) {
        if (
          options.strictAudioProtection &&
          detectedMaxDb !== null &&
          (!Number.isFinite(detectedMaxDb) || detectedMaxDb <= -85)
        ) {
          // Verify against filterless raw extraction in case aresample/afade clipped or offset audio PTS
          try {
            const rawVol = await runFfmpeg(
              [
                '-y',
                ...getFfmpegThreadArgs(),
                '-fflags',
                '+genpts+igndts',
                '-i',
                workingInputPath,
                '-t',
                String(effectiveDuration),
                '-map',
                '0:a:0',
                '-vn',
                '-sn',
                '-dn',
                '-ac',
                '1',
                '-ar',
                '48000',
                '-af',
                'volumedetect',
                '-c:a',
                'libopus',
                '-b:a',
                '48k',
                '-application',
                'audio',
                '-map_metadata',
                '-1',
                '-f',
                'ogg',
                outputOggPath,
              ],
              signal,
            );
            const rawMatch = /max_volume:\s*(-?[\d.]+|-inf)\s*dB/.exec(rawVol.stderr || '');
            if (rawMatch?.[1]) {
              detectedMaxDb = rawMatch[1] === '-inf' ? -Infinity : Number(rawMatch[1]);
            }
          } catch {
            throwIfAborted(signal);
          }

          if (
            detectedMaxDb !== null &&
            (!Number.isFinite(detectedMaxDb) || detectedMaxDb <= -85)
          ) {
            throw new Error(
              `Camada de proteção de áudio: a faixa de áudio deste vídeo está muda/silenciosa. Envie um vídeo com som audível ou use ${options.stickerOnlyCommand || '!fig'}.`,
            );
          }
        }

        let candidateOgg: Buffer | null = null;
        try {
          candidateOgg = await fs.promises.readFile(outputOggPath);
        } catch {
          candidateOgg = null;
        }
        if (candidateOgg) {
          if (candidateOgg.length > MAX_AUDIO_BYTES) {
            await runFfmpeg(
              [
                '-y',
                ...getFfmpegThreadArgs(),
                '-i',
                workingInputPath,
                '-t',
                String(effectiveDuration),
                '-map',
                '0:a:0',
                '-vn',
                '-sn',
                '-dn',
                '-ac',
                '1',
                '-ar',
                '48000',
                '-af',
                'aresample=async=1:first_pts=0',
                '-c:a',
                'libopus',
                '-b:a',
                '24k',
                '-application',
                'audio',
                '-map_metadata',
                '-1',
                '-f',
                'ogg',
                outputOggPath,
              ],
              signal,
            );
            candidateOgg = await fs.promises.readFile(outputOggPath);
          }
          if (candidateOgg.length > 256 && candidateOgg.length <= MAX_AUDIO_BYTES) {
            if (detectedMaxDb !== null && Number.isFinite(detectedMaxDb)) {
              oggBuffer = candidateOgg;
              audioVerified = true;
            } else {
              const oggProbe = await probeMedia(outputOggPath, signal);
              if (oggProbe.hasAudio && oggProbe.durationSec > 0) {
                oggBuffer = candidateOgg;
                audioVerified = true;
              }
            }
          }
        }

        if (options.strictAudioProtection && (!oggBuffer || !audioVerified)) {
          throw new Error(
            'Camada de proteção de áudio: não foi possível extrair e validar o áudio deste vídeo.',
          );
        }

        if (wantMp3 && !mp3Buffer && oggBuffer) {
          try {
            await runFfmpeg(
              [
                '-y',
                ...getFfmpegThreadArgs(),
                '-i',
                workingInputPath,
                '-t',
                String(effectiveDuration),
                '-vn',
                '-c:a',
                'libmp3lame',
                '-b:a',
                '96k',
                outputMp3Path,
              ],
              signal,
            );
            mp3Buffer = await fs.promises.readFile(outputMp3Path);
          } catch {
            throwIfAborted(signal);
          }
        }
      }

      // Run WebP passes with adaptive pass jumping so oversized videos compress in fewer passes
      let finalDuration = effectiveDuration;
      let startPassIndex = 0;
      if (chosenWebpBuffer) {
        if (chosenWebpBuffer.length <= MAX_STICKER_BYTES) {
          startPassIndex = passes.length;
        } else if (chosenWebpBuffer.length > MAX_STICKER_BYTES * 1.85 && passes.length > 3) {
          startPassIndex = 3;
        } else if (chosenWebpBuffer.length > MAX_STICKER_BYTES * 1.32 && passes.length > 2) {
          startPassIndex = 2;
        } else {
          startPassIndex = 1;
        }
      }

      if (!chosenWebpBuffer || chosenWebpBuffer.length > MAX_STICKER_BYTES) {
        let lastPassError: unknown = null;
        for (let i = startPassIndex; i < passes.length; i++) {
          throwIfAborted(signal);
          try {
            await runFfmpeg(
              [
                '-y',
                ...getFfmpegThreadArgs(),
                '-i',
                workingInputPath,
                '-t',
                String(effectiveDuration),
                ...buildWebpOutputArgs(passes[i]),
              ],
              signal,
            );
            const candidate = await fs.promises.readFile(outputWebpPath);
            if (candidate.length > 256) {
              chosenWebpBuffer = candidate;
              if (candidate.length <= MAX_STICKER_BYTES) {
                break;
              }
              if (candidate.length > MAX_STICKER_BYTES * 1.5 && i + 2 < passes.length) {
                i += 1; // skip next pass when still substantially over 480 KB
              }
            }
          } catch (passErr) {
            throwIfAborted(signal);
            lastPassError = passErr;
            if (!normalizedCreated) {
              try {
                await ensureNormalizedWorkingInput();
                i -= 1; // retry current pass against clean normalized 10s clip
                continue;
              } catch {
                throwIfAborted(signal);
              }
            }
          }
        }

        if (!chosenWebpBuffer && lastPassError) {
          throw lastPassError;
        }
      }

      // Emergency fallback: if an ultra-noisy video still exceeds 480 KB, trim duration slightly so WhatsApp never rejects it
      if (chosenWebpBuffer && chosenWebpBuffer.length > MAX_STICKER_BYTES) {
        const emergencyPasses: Array<{ duration: number; pass: WebpPass }> = [
          { duration: Math.min(effectiveDuration, 6.5), pass: { fps: 5, size: 240, q: 7, level: 2 } },
          { duration: Math.min(effectiveDuration, 4.5), pass: { fps: 5, size: 224, q: 6, level: 2 } },
          { duration: Math.min(effectiveDuration, 3.0), pass: { fps: 5, size: 192, q: 5, level: 2 } },
        ];
        for (const ep of emergencyPasses) {
          throwIfAborted(signal);
          try {
            await runFfmpeg(
              [
                '-y',
                ...getFfmpegThreadArgs(),
                '-i',
                workingInputPath,
                '-t',
                String(ep.duration),
                ...buildWebpOutputArgs(ep.pass),
              ],
              signal,
            );
            const candidate = await fs.promises.readFile(outputWebpPath);
            if (candidate.length > 256 && candidate.length < chosenWebpBuffer.length) {
              chosenWebpBuffer = candidate;
              finalDuration = ep.duration;
            }
            if (chosenWebpBuffer.length <= MAX_STICKER_BYTES) {
              break;
            }
          } catch {
            throwIfAborted(signal);
            if (!normalizedCreated) {
              try {
                await ensureNormalizedWorkingInput();
              } catch {
                throwIfAborted(signal);
              }
            }
          }
        }
        if (finalDuration < effectiveDuration && wantAudio && oggBuffer) {
          try {
            const trimmedFadeOut = Math.max(0, finalDuration - 0.12).toFixed(3);
            await runFfmpeg(
              [
                '-y',
                ...getFfmpegThreadArgs(),
                '-i',
                workingInputPath,
                '-t',
                String(finalDuration),
                '-map',
                '0:a:0',
                '-vn',
                '-sn',
                '-dn',
                '-ac',
                '1',
                '-ar',
                '48000',
                '-af',
                `aresample=async=1:first_pts=0,afade=t=in:d=0.02,afade=t=out:st=${trimmedFadeOut}:d=0.12`,
                '-c:a',
                'libopus',
                '-b:a',
                '48k',
                '-application',
                'audio',
                '-map_metadata',
                '-1',
                '-f',
                'ogg',
                outputOggPath,
              ],
              signal,
            );
            try {
              const trimmedOgg = await fs.promises.readFile(outputOggPath);
              if (trimmedOgg.length > 256 && trimmedOgg.length <= MAX_AUDIO_BYTES) {
                oggBuffer = trimmedOgg;
              }
            } catch {
              // ignore missing trimmed audio
            }
          } catch {
            throwIfAborted(signal);
          }
        }
      }

      if (!chosenWebpBuffer) {
        throw new Error('Falha ao gerar o arquivo WebP animado.');
      }

      const webpWithExif = await injectExifIntoWebp(chosenWebpBuffer, options);

      return {
        webpBuffer: webpWithExif,
        oggBuffer,
        mp3Buffer,
        waveform: precomputedWaveform,
        durationSec: finalDuration,
        hasAudio: Boolean(oggBuffer),
        audioVerified,
        webpSizeKb: Math.max(1, Math.round(webpWithExif.length / 1024)),
        audioSizeKb: oggBuffer ? Math.max(1, Math.round(oggBuffer.length / 1024)) : 0,
      };
    } finally {
      for (const file of [
        rawInputPath,
        normalizedPath,
        outputWebpPath,
        outputOggPath,
        outputMp3Path,
        outputPcmPath,
      ]) {
        fs.promises.unlink(file).catch(() => {});
      }
    }
  }, signal);
}

export async function extractAudioOnly(
  inputBuffer: Buffer,
  ext: string,
  maxDurationSec: number,
  signal?: AbortSignal,
): Promise<{ oggBuffer: Buffer; durationSec: number; audioSizeKb: number }> {
  return withAudioSlot(async () => {
    const tempId = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const safeExt = (ext || 'mp4').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'mp4';
    const inputPath = path.join(os.tmpdir(), `figzap_aud_in_${tempId}.${safeExt}`);
    const outputOggPath = path.join(os.tmpdir(), `figzap_aud_out_${tempId}.ogg`);

    try {
      await fs.promises.writeFile(inputPath, inputBuffer);
      const probe = await probeMedia(inputPath, signal);
      if (!probe.hasAudio) {
        throw new Error('Este vídeo não possui faixa de áudio.');
      }

      const maxSec = Math.min(60, Math.max(2, maxDurationSec || 30));
      const effectiveDuration =
        probe.durationSec > 0 ? Number(Math.min(probe.durationSec, maxSec).toFixed(1)) : maxSec;

      await runFfmpeg(
        [
          '-y',
          ...getFfmpegThreadArgs(),
          '-i',
          inputPath,
          '-t',
          String(effectiveDuration),
          '-vn',
          '-sn',
          '-dn',
          '-af',
          'aresample=async=1:first_pts=0',
          '-c:a',
          'libopus',
          '-b:a',
          '48k',
          '-ar',
          '48000',
          '-ac',
          '1',
          '-application',
          'audio',
          '-map_metadata',
          '-1',
          '-f',
          'ogg',
          outputOggPath,
        ],
        signal,
      );

      const oggBuffer = await fs.promises.readFile(outputOggPath);
      return {
        oggBuffer,
        durationSec: effectiveDuration,
        audioSizeKb: Math.max(1, Math.round(oggBuffer.length / 1024)),
      };
    } finally {
      for (const file of [inputPath, outputOggPath]) {
        fs.promises.unlink(file).catch(() => {});
      }
    }
  }, signal);
}

function computeWaveformFromS16le(pcmBuffer: Buffer): Uint8Array | undefined {
  const totalSamples = Math.floor(pcmBuffer.length / 2);
  if (totalSamples < 64) return undefined;

  const bars = 64;
  const blockSize = Math.floor(totalSamples / bars);
  const filtered: number[] = [];
  for (let i = 0; i < bars; i++) {
    const start = i * blockSize;
    let sum = 0;
    for (let j = 0; j < blockSize; j++) {
      sum += Math.abs(pcmBuffer.readInt16LE((start + j) * 2));
    }
    filtered.push(sum / blockSize);
  }
  const maxAmp = Math.max(...filtered);
  if (!Number.isFinite(maxAmp) || maxAmp <= 0) return undefined;

  const waveform = new Uint8Array(bars);
  for (let i = 0; i < bars; i++) {
    waveform[i] = Math.min(100, Math.max(0, Math.floor((filtered[i] / maxAmp) * 100)));
  }
  return waveform;
}

export async function computeOggWaveform(oggBuffer: Buffer): Promise<Uint8Array | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: Uint8Array | undefined) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    const proc = spawn(
      'ffmpeg',
      ['-nostdin', '-v', 'quiet', '-y', '-threads', '1', '-f', 'ogg', '-t', '4', '-i', 'pipe:0', '-ac', '1', '-ar', '500', '-f', 's16le', 'pipe:1'],
      { stdio: ['pipe', 'pipe', 'ignore'] },
    );

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore kill errors
      }
      finish(undefined);
    }, 4_000);
    timer.unref?.();

    proc.stdout.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes <= 512 * 1024) {
        chunks.push(chunk);
      }
    });
    proc.on('error', () => {
      clearTimeout(timer);
      finish(undefined);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || chunks.length === 0) {
        finish(undefined);
        return;
      }
      finish(computeWaveformFromS16le(Buffer.concat(chunks)));
    });

    proc.stdin.on('error', () => {});
    proc.stdin.end(oggBuffer);
  });
}
