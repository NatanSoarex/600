import { execFile } from 'child_process';
import crypto from 'crypto';
import dns from 'dns';
import dotenv from 'dotenv';
import express from 'express';
import fs from 'fs';
import multer from 'multer';
import net from 'net';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

dns.setDefaultResultOrder('ipv4first');
net.setDefaultAutoSelectFamily?.(false);
import { createServer as createViteServer } from 'vite';
import type {
  BotConfig,
  BotStateSnapshot,
  MediaPlatform,
  SelfTestResponse,
  StudioConvertResponse,
} from './src/types/bot.ts';
import { configStore, PREVIEWS_DIR } from './server/configStore.ts';
import {
  imageToWebpSticker,
  verifyWebpExif,
  videoToStickerAndAudio,
} from './server/mediaPipeline.ts';
import { downloadFromSocialUrl } from './server/socialDownloader.ts';
import { whatsappManager } from './server/whatsappManager.ts';

const execFileAsync = promisify(execFile);

dotenv.config();

const PORT = Number(process.env.PORT) || 3000;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 40 * 1024 * 1024, // 40 MB max upload
  },
});

function sanitizeExt(filename: string, mimetype: string): string {
  const extFromName = path.extname(filename || '').replace('.', '').toLowerCase();
  if (extFromName && /^[a-z0-9]{2,5}$/.test(extFromName)) {
    return extFromName;
  }
  if (mimetype.includes('webm')) return 'webm';
  if (mimetype.includes('quicktime')) return 'mov';
  if (mimetype.includes('png')) return 'png';
  if (mimetype.includes('webp')) return 'webp';
  if (mimetype.includes('jpeg') || mimetype.includes('jpg')) return 'jpg';
  return 'mp4';
}

async function cleanupOldPreviews(): Promise<void> {
  try {
    const entries = await fs.promises.readdir(PREVIEWS_DIR);
    const cutoff = Date.now() - 45 * 60 * 1000;
    await Promise.all(
      entries.map(async (name) => {
        const fullPath = path.join(PREVIEWS_DIR, name);
        try {
          const st = await fs.promises.stat(fullPath);
          if (st.isFile() && st.mtimeMs < cutoff) {
            await fs.promises.unlink(fullPath);
          }
        } catch {
          // ignore individual file cleanup errors
        }
      }),
    );
  } catch {
    // ignore cleanup errors
  }
}

async function startServer(): Promise<void> {
  const app = express();
  const restoreJsonParser = express.json({ limit: '50mb' });
  const standardJsonParser = express.json({ limit: '1mb' });
  app.use((req, res, next) => {
    if (req.path === '/api/whatsapp/session-restore' || req.path === '/api/bot/metrics-restore') {
      restoreJsonParser(req, res, next);
      return;
    }
    standardJsonParser(req, res, next);
  });

  app.get('/api/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      status: whatsappManager.getSnapshot().status,
      uptimeSec: Math.round(process.uptime()),
    });
  });

  app.get('/api/whatsapp/state', (_req, res) => {
    res.json(whatsappManager.getSnapshot());
  });

  app.get('/api/whatsapp/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    let lastSentJson = '';
    const sendSnapshot = (snapshot: BotStateSnapshot) => {
      const serialized = JSON.stringify(snapshot);
      if (serialized === lastSentJson) return;
      lastSentJson = serialized;
      res.write(`data: ${serialized}\n\n`);
    };

    sendSnapshot(whatsappManager.getSnapshot());

    const onState = (snapshot: BotStateSnapshot) => {
      sendSnapshot(snapshot);
    };

    whatsappManager.on('state', onState);

    const heartbeat = setInterval(() => {
      res.write('event: ping\ndata: 1\n\n');
    }, 12000);

    req.on('close', () => {
      clearInterval(heartbeat);
      whatsappManager.off('state', onState);
    });
  });

  app.post('/api/whatsapp/connect/qr', async (_req, res) => {
    try {
      await whatsappManager.connectWithQr();
      res.json({ ok: true, state: whatsappManager.getSnapshot() });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Falha ao iniciar conexão por QR Code.',
      });
    }
  });

  app.post('/api/whatsapp/connect/pairing', async (req, res) => {
    try {
      const { phoneNumber } = req.body as { phoneNumber?: string };
      if (!phoneNumber || typeof phoneNumber !== 'string') {
        res.status(400).json({ error: 'Informe o número de telefone com DDI e DDD.' });
        return;
      }
      const code = await whatsappManager.connectWithPairingCode(phoneNumber);
      res.json({ ok: true, pairingCode: code, state: whatsappManager.getSnapshot() });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Falha ao gerar código de pareamento.',
      });
    }
  });

  app.post('/api/whatsapp/disconnect', async (req, res) => {
    try {
      const { logout } = (req.body || {}) as { logout?: boolean };
      await whatsappManager.disconnect(Boolean(logout));
      res.json({ ok: true, state: whatsappManager.getSnapshot() });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Erro ao desconectar sessão.',
      });
    }
  });

  app.post('/api/whatsapp/reconnect', async (req, res) => {
    try {
      const body = (req.body || {}) as { force?: boolean };
      const force = body.force !== false;
      await whatsappManager.reconnectSavedSession(force);
      res.json({ ok: true, state: whatsappManager.getSnapshot() });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Falha ao reconectar sessão salva.',
      });
    }
  });

  app.get('/api/whatsapp/session-backup', async (_req, res) => {
    const bundle = await whatsappManager.exportAuthBundleAsync();
    if (!bundle) {
      res.status(404).json({ error: 'Nenhuma sessão autenticada disponível para backup.' });
      return;
    }
    res.json({
      ...bundle,
      config: configStore.getConfig(),
      stats: configStore.getStats(),
      logs: configStore.getLogs(),
      savedAt: new Date().toISOString(),
    });
  });

  app.post('/api/whatsapp/session-restore', async (req, res) => {
    try {
      const {
        files,
        config: savedConfig,
        stats: savedStats,
        logs: savedLogs,
        savedAt,
        force,
      } = (req.body || {}) as {
        files?: Record<string, string>;
        config?: Partial<BotConfig>;
        stats?: Partial<BotStateSnapshot['stats']>;
        logs?: BotStateSnapshot['logs'];
        savedAt?: string;
        force?: boolean;
      };
      if (!files || typeof files !== 'object') {
        res.status(400).json({ error: 'Dados de sessão inválidos.' });
        return;
      }
      const current = whatsappManager.getSnapshot();
      if (savedStats || savedLogs) {
        configStore.restoreMetricsBackup({ stats: savedStats, logs: savedLogs, savedAt });
      }
      if (
        !force &&
        (current.status === 'connected' ||
          current.status === 'connecting' ||
          current.status === 'qr_ready' ||
          current.status === 'pairing_ready' ||
          current.hasDiskSession ||
          current.pauseAutoRestore)
      ) {
        res.json({ ok: true, skipped: true, state: whatsappManager.getSnapshot() });
        return;
      }
      if (savedConfig && typeof savedConfig === 'object' && !current.hasDiskSession) {
        configStore.updateConfig({
          ...savedConfig,
          respondInGroups: true,
        });
      }
      await whatsappManager.restoreAuthBundle(files);
      res.json({ ok: true, state: whatsappManager.getSnapshot() });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Falha ao restaurar sessão salva.',
      });
    }
  });

  app.post('/api/bot/metrics-restore', (req, res) => {
    try {
      const { stats, logs, config: savedConfig, savedAt } = (req.body || {}) as {
        stats?: Partial<BotStateSnapshot['stats']>;
        logs?: BotStateSnapshot['logs'];
        config?: Partial<BotConfig>;
        savedAt?: string;
      };
      const hadMetricsBefore = configStore.hasAnyMetrics();
      const result = configStore.restoreMetricsBackup({ stats, logs, savedAt });
      let configRestored = false;
      if (
        !hadMetricsBefore &&
        result.restored &&
        savedConfig &&
        typeof savedConfig === 'object' &&
        !whatsappManager.hasRegisteredSession()
      ) {
        configStore.updateConfig({
          ...savedConfig,
          respondInGroups: true,
        });
        configRestored = true;
      }
      if (result.restored || configRestored) {
        whatsappManager.emitUpdate();
      }
      res.json({
        ok: true,
        restored: result.restored,
        cleared: Boolean(result.cleared),
        state: whatsappManager.getSnapshot(),
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Falha ao restaurar métricas salvas.',
      });
    }
  });

  app.put('/api/bot/config', (req, res) => {
    try {
      const partial = (req.body || {}) as Partial<BotConfig>;
      const updated = configStore.updateConfig(partial);
      whatsappManager.notifyConfigUpdated();
      res.json({ ok: true, config: updated });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Não foi possível salvar as configurações.',
      });
    }
  });

  app.post('/api/whatsapp/clear-chats', async (_req, res) => {
    try {
      const outcome = await whatsappManager.clearAllChatsNow();
      res.json({
        ok: true,
        ...outcome,
        state: whatsappManager.getSnapshot(),
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Não foi possível limpar as conversas agora.',
      });
    }
  });

  app.delete('/api/logs', (_req, res) => {
    configStore.clearLogs();
    whatsappManager.emitUpdate();
    res.json({ ok: true });
  });

  async function runConversionPipeline(params: {
    buffer: Buffer;
    ext: string;
    isImage: boolean;
    platform: MediaPlatform;
    commandLabel: string;
    packName: string;
    authorName: string;
    maxDurationSec: number;
    cropSquare: boolean;
    extractAudio: boolean;
    strictAudioProtection?: boolean;
    sourceTitle?: string;
  }): Promise<StudioConvertResponse> {
    const previewId = crypto.randomBytes(8).toString('hex');
    let pendingBuffer: Buffer | null = params.buffer;
    (params as { buffer: Buffer | null }).buffer = null;
    const takeBuffer = (): Buffer => {
      const b = pendingBuffer!;
      pendingBuffer = null;
      return b;
    };

    if (params.isImage) {
      const imgRes = await imageToWebpSticker(takeBuffer(), params.ext, {
        packName: params.packName,
        authorName: params.authorName,
        cropSquare: params.cropSquare,
      });

      const webpFile = `${previewId}.webp`;
      await fs.promises.writeFile(path.join(PREVIEWS_DIR, webpFile), imgRes.webpBuffer);
      const effectiveType = imgRes.isAnimated ? 'video' : 'image';

      whatsappManager.recordLog({
        id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        source: 'studio',
        platform: params.platform,
        sender: 'Estúdio Web',
        command: params.commandLabel,
        mediaType: effectiveType,
        durationSec: 0,
        hasAudio: false,
        webpSizeKb: imgRes.webpSizeKb,
        audioSizeKb: 0,
        status: 'success',
        previewId,
      });

      return {
        previewId,
        webpUrl: `/api/previews/${webpFile}`,
        oggUrl: null,
        mp3Url: null,
        mediaType: effectiveType,
        platform: params.platform,
        packName: params.packName,
        authorName: params.authorName,
        durationSec: 0,
        hasAudio: false,
        webpSizeKb: imgRes.webpSizeKb,
        audioSizeKb: 0,
        sourceTitle: params.sourceTitle,
      };
    }

    const vidRes = await videoToStickerAndAudio(takeBuffer(), params.ext, {
      packName: params.packName,
      authorName: params.authorName,
      maxDurationSec: params.maxDurationSec,
      cropSquare: params.cropSquare,
      extractAudio: params.extractAudio,
      strictAudioProtection: Boolean(params.strictAudioProtection && params.ext !== 'gif'),
      generateMp3Preview: true,
    });

    const webpFile = `${previewId}.webp`;
    const previewWrites: Array<Promise<void>> = [
      fs.promises.writeFile(path.join(PREVIEWS_DIR, webpFile), vidRes.webpBuffer),
    ];

    let oggUrl: string | null = null;
    let mp3Url: string | null = null;

    if (vidRes.oggBuffer) {
      const oggFile = `${previewId}.ogg`;
      previewWrites.push(fs.promises.writeFile(path.join(PREVIEWS_DIR, oggFile), vidRes.oggBuffer));
      oggUrl = `/api/previews/${oggFile}`;
    }
    if (vidRes.mp3Buffer) {
      const mp3File = `${previewId}.mp3`;
      previewWrites.push(fs.promises.writeFile(path.join(PREVIEWS_DIR, mp3File), vidRes.mp3Buffer));
      mp3Url = `/api/previews/${mp3File}`;
    }
    await Promise.all(previewWrites);

    whatsappManager.recordLog({
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      source: 'studio',
      platform: params.platform,
      sender: 'Estúdio Web',
      command: params.commandLabel,
      mediaType: 'video',
      durationSec: vidRes.durationSec,
      hasAudio: vidRes.hasAudio,
      webpSizeKb: vidRes.webpSizeKb,
      audioSizeKb: vidRes.audioSizeKb,
      status: 'success',
      previewId,
    });

    return {
      previewId,
      webpUrl: `/api/previews/${webpFile}`,
      oggUrl,
      mp3Url,
      mediaType: 'video',
      platform: params.platform,
      packName: params.packName,
      authorName: params.authorName,
      durationSec: vidRes.durationSec,
      hasAudio: vidRes.hasAudio,
      audioVerified: vidRes.audioVerified,
      webpSizeKb: vidRes.webpSizeKb,
      audioSizeKb: vidRes.audioSizeKb,
      sourceTitle: params.sourceTitle,
    };
  }

  app.post('/api/studio/convert', upload.single('file'), async (req, res) => {
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: 'Envie um arquivo de vídeo ou imagem.' });
      return;
    }

    const config = configStore.getConfig();
    const body = req.body as {
      maxDurationSec?: string;
      cropSquare?: string;
      extractAudio?: string;
      packName?: string;
      authorName?: string;
    };

    const maxDurationSec = body.maxDurationSec
      ? Math.min(10, Math.max(2, Number(body.maxDurationSec)))
      : config.maxDurationSec;
    const cropSquare =
      body.cropSquare !== undefined ? body.cropSquare === 'true' : config.cropSquare;
    const extractAudio =
      body.extractAudio !== undefined
        ? body.extractAudio === 'true'
        : config.alwaysSendAudioWithVideoSticker;
    const packName = (body.packName || '').trim() || config.packName;
    const authorName = (body.authorName || '').trim() || config.authorName;

    const isImage = file.mimetype.startsWith('image/') && !file.mimetype.includes('gif');
    const ext = sanitizeExt(file.originalname, file.mimetype);

    try {
      const payload = await runConversionPipeline({
        buffer: file.buffer,
        ext,
        isImage,
        platform: 'studio',
        commandLabel: isImage ? 'Imagem Estúdio' : 'Vídeo Estúdio',
        packName,
        authorName,
        maxDurationSec,
        cropSquare,
        extractAudio,
        strictAudioProtection: extractAudio && config.strictAudioProtection,
      });
      res.json(payload);
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Falha ao converter arquivo.';
      whatsappManager.recordLog({
        id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        source: 'studio',
        platform: 'studio',
        sender: 'Estúdio Web',
        command: 'Conversão Direta',
        mediaType: isImage ? 'image' : 'video',
        durationSec: 0,
        hasAudio: false,
        webpSizeKb: 0,
        audioSizeKb: 0,
        status: 'error',
        errorMessage: errorMsg,
      });
      res.status(500).json({ error: errorMsg });
    }
  });

  app.post('/api/studio/convert-url', async (req, res) => {
    const config = configStore.getConfig();
    const body = (req.body || {}) as {
      url?: string;
      maxDurationSec?: number;
      cropSquare?: boolean;
      extractAudio?: boolean;
      packName?: string;
      authorName?: string;
    };

    const rawUrl = (body.url || '').trim();
    if (!rawUrl) {
      res.status(400).json({ error: 'Cole um link válido do TikTok, Instagram ou Twitter/X.' });
      return;
    }

    const maxDurationSec =
      typeof body.maxDurationSec === 'number'
        ? Math.min(10, Math.max(2, body.maxDurationSec))
        : config.maxDurationSec;
    const cropSquare =
      typeof body.cropSquare === 'boolean' ? body.cropSquare : config.cropSquare;
    const extractAudio =
      typeof body.extractAudio === 'boolean'
        ? body.extractAudio
        : config.alwaysSendAudioWithVideoSticker;
    const packName = (body.packName || '').trim() || config.packName;
    const authorName = (body.authorName || '').trim() || config.authorName;

    try {
      const downloaded = await downloadFromSocialUrl(rawUrl);
      const commandLabel =
        downloaded.platform === 'tiktok'
          ? 'Link TikTok'
          : downloaded.platform === 'instagram'
            ? 'Link Instagram'
            : 'Link Twitter/X';

      const payload = await runConversionPipeline({
        buffer: downloaded.buffer,
        ext: downloaded.ext,
        isImage: downloaded.mediaType === 'image',
        platform: downloaded.platform,
        commandLabel,
        packName,
        authorName,
        maxDurationSec,
        cropSquare,
        extractAudio,
        strictAudioProtection: extractAudio && config.strictAudioProtection,
        sourceTitle: downloaded.title || downloaded.author,
      });
      res.json(payload);
    } catch (err) {
      const errorMsg =
        err instanceof Error ? err.message : 'Falha ao baixar e converter o link.';
      whatsappManager.recordLog({
        id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        source: 'studio',
        platform: 'studio',
        sender: 'Estúdio Web',
        command: 'Link Social',
        mediaType: 'video',
        durationSec: 0,
        hasAudio: false,
        webpSizeKb: 0,
        audioSizeKb: 0,
        status: 'error',
        errorMessage: errorMsg,
      });
      res.status(400).json({ error: errorMsg });
    }
  });

  app.post('/api/studio/selftest', async (_req, res) => {
    const started = Date.now();
    const config = configStore.getConfig();
    const tempVideo = path.join(os.tmpdir(), `figzap_selftest_${Date.now()}.mp4`);

    try {
      // Generate a real 10-second synthetic video with animated test pattern + 440Hz audio tone
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-f',
          'lavfi',
          '-i',
          'testsrc=duration=10:size=480x480:rate=24',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=440:duration=10',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-shortest',
          tempVideo,
        ],
        { timeout: 25_000 },
      );

      const buffer = await fs.promises.readFile(tempVideo);
      const vidRes = await videoToStickerAndAudio(buffer, 'mp4', {
        packName: config.packName,
        authorName: config.authorName,
        maxDurationSec: config.maxDurationSec,
        cropSquare: config.cropSquare,
        extractAudio: true,
        strictAudioProtection: true,
        generateMp3Preview: true,
      });

      const exifVerified = await verifyWebpExif(vidRes.webpBuffer);
      const previewId = crypto.randomBytes(8).toString('hex');
      const webpFile = `${previewId}.webp`;
      const selftestWrites: Array<Promise<void>> = [
        fs.promises.writeFile(path.join(PREVIEWS_DIR, webpFile), vidRes.webpBuffer),
      ];

      let oggUrl: string | null = null;
      let mp3Url: string | null = null;
      if (vidRes.oggBuffer) {
        const oggFile = `${previewId}.ogg`;
        selftestWrites.push(fs.promises.writeFile(path.join(PREVIEWS_DIR, oggFile), vidRes.oggBuffer));
        oggUrl = `/api/previews/${oggFile}`;
      }
      if (vidRes.mp3Buffer) {
        const mp3File = `${previewId}.mp3`;
        selftestWrites.push(fs.promises.writeFile(path.join(PREVIEWS_DIR, mp3File), vidRes.mp3Buffer));
        mp3Url = `/api/previews/${mp3File}`;
      }
      await Promise.all(selftestWrites);

      const payload: SelfTestResponse = {
        ok: vidRes.webpSizeKb <= 480 && vidRes.hasAudio && exifVerified,
        elapsedMs: Date.now() - started,
        durationSec: vidRes.durationSec,
        webpSizeKb: vidRes.webpSizeKb,
        audioSizeKb: vidRes.audioSizeKb,
        hasAudio: vidRes.hasAudio,
        exifVerified,
        packName: config.packName,
        authorName: config.authorName,
        webpUrl: `/api/previews/${webpFile}`,
        oggUrl,
        mp3Url,
        previewId,
      };
      res.json(payload);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Falha no autoteste do motor FFmpeg.',
      });
    } finally {
      fs.promises.unlink(tempVideo).catch(() => {});
    }
  });

  app.post('/api/studio/send-test', async (req, res) => {
    try {
      const { previewId, phoneNumber, durationSec } = req.body as {
        previewId?: string;
        phoneNumber?: string;
        durationSec?: number;
      };
      if (!previewId || !/^[a-f0-9]{16}$/.test(previewId)) {
        res.status(400).json({ error: 'Figurinha de preview inválida.' });
        return;
      }
      if (!phoneNumber) {
        res.status(400).json({ error: 'Informe o número de destino com DDI e DDD.' });
        return;
      }

      const webpPath = path.join(PREVIEWS_DIR, `${previewId}.webp`);
      const oggPath = path.join(PREVIEWS_DIR, `${previewId}.ogg`);
      const [webpBuffer, oggBuffer] = await Promise.all([
        fs.promises.readFile(webpPath).catch(() => null),
        fs.promises.readFile(oggPath).catch(() => null),
      ]);
      if (!webpBuffer) {
        res.status(404).json({ error: 'Arquivo de figurinha não encontrado. Gere novamente.' });
        return;
      }

      await whatsappManager.sendStudioStickerToPhone(
        phoneNumber,
        webpBuffer,
        oggBuffer,
        typeof durationSec === 'number' ? durationSec : undefined,
      );
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Erro ao enviar figurinha pelo WhatsApp.',
      });
    }
  });

  app.get('/api/previews/:filename', async (req, res) => {
    const filename = req.params.filename;
    if (!/^[a-f0-9]{16}\.(webp|ogg|mp3)$/.test(filename)) {
      res.status(400).send('Invalid preview filename');
      return;
    }
    const filePath = path.join(PREVIEWS_DIR, filename);
    try {
      const st = await fs.promises.stat(filePath);
      if (!st.isFile()) {
        res.status(404).send('Preview not found');
        return;
      }
    } catch {
      res.status(404).send('Preview not found');
      return;
    }
    if (filename.endsWith('.webp')) res.type('image/webp');
    if (filename.endsWith('.ogg')) res.type('audio/ogg; codecs=opus');
    if (filename.endsWith('.mp3')) res.type('audio/mpeg');
    res.sendFile(filePath);
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(
      express.static(distDir, {
        maxAge: '7d',
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      }),
    );
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`FigZap Studio server running on http://localhost:${PORT}`);
    void cleanupOldPreviews();
    setInterval(() => {
      void cleanupOldPreviews();
    }, 15 * 60 * 1000).unref();
    void whatsappManager.initOnBoot();
  });
}

process.on('unhandledRejection', (reason) => {
  console.error('[FigZap] Unhandled promise rejection prevented crash:', reason);
});

process.on('uncaughtException', (err, origin) => {
  console.error(`[FigZap] Uncaught exception prevented crash (${origin}):`, err);
});

let shuttingDown = false;
async function handleGracefulShutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[FigZap] Encerrando socket WhatsApp com segurança (${signal})...`);
  try {
    await whatsappManager.shutdownForExit();
  } catch {
    // ignore shutdown errors
  }
  process.exit(0);
}

process.once('SIGTERM', () => {
  void handleGracefulShutdown('SIGTERM');
});
process.once('SIGINT', () => {
  void handleGracefulShutdown('SIGINT');
});

void startServer();
