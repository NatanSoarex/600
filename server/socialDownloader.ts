import dns from 'dns';
import http from 'http';
import https from 'https';
import { instagramGetUrl } from 'instagram-url-direct';

dns.setDefaultResultOrder('ipv4first');

export type SocialPlatform = 'instagram' | 'twitter' | 'tiktok';

export interface DownloadedSocialMedia {
  platform: SocialPlatform;
  buffer: Buffer;
  mediaType: 'video' | 'image';
  ext: string;
  title?: string;
  author?: string;
  originalUrl: string;
}

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BOT_USER_AGENT = 'TelegramBot (like TwitterBot)';
const MAX_SOCIAL_DOWNLOAD_BYTES = 60 * 1024 * 1024;
const KEEP_ALIVE_HTTP_AGENT = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxSockets: 16,
  maxFreeSockets: 6,
  family: 4,
});
const KEEP_ALIVE_HTTPS_AGENT = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxSockets: 16,
  maxFreeSockets: 6,
  family: 4,
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isNetworkFailure(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  const name = (err instanceof Error ? err.name : '').toLowerCase();
  const code = String((err as { cause?: { code?: string }; code?: string })?.cause?.code || (err as { code?: string })?.code || '').toLowerCase();
  return (
    name === 'timeouterror' ||
    msg.includes('fetch failed') ||
    msg.includes('network') ||
    msg.includes('econn') ||
    msg.includes('etimedout') ||
    msg.includes('enotfound') ||
    msg.includes('socket') ||
    msg.includes('terminated') ||
    code.startsWith('und_err') ||
    code.startsWith('econn') ||
    code === 'etimedout' ||
    code === 'enotfound'
  );
}

function combineAbortSignals(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([signal, timeoutSignal]);
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason);
  if (signal.aborted) {
    controller.abort(signal.reason);
  } else {
    signal.addEventListener('abort', onAbort, { once: true });
    timeoutSignal.addEventListener('abort', () => controller.abort(timeoutSignal.reason), {
      once: true,
    });
  }
  return controller.signal;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error('Operação cancelada por tempo limite.');
  }
}

async function raceWithAbort<T>(
  outerSignal: AbortSignal | undefined,
  buildTasks: (raceSignal: AbortSignal) => Array<Promise<T>>,
): Promise<T> {
  throwIfAborted(outerSignal);
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(outerSignal?.reason);
  if (outerSignal) {
    outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  }
  try {
    return await Promise.any(buildTasks(controller.signal));
  } finally {
    controller.abort();
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
}

async function nodeHttpRequestAsResponse(
  initialUrl: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: URLSearchParams | string;
    redirect?: RequestRedirect;
    timeoutMs: number;
    signal?: AbortSignal;
  },
): Promise<Response> {
  let currentUrl = initialUrl;
  const maxRedirects = options.redirect === 'manual' ? 0 : 5;
  const initialOrigin = new URL(initialUrl).origin;
  const method = (options.method || 'GET').toUpperCase();
  const bodyStr =
    options.body instanceof URLSearchParams
      ? options.body.toString()
      : typeof options.body === 'string'
        ? options.body
        : undefined;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    throwIfAborted(options.signal);
    assertSafePublicUrl(currentUrl);
    const parsed = new URL(currentUrl);
    const isHttps = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    const reqHeaders: Record<string, string> = { ...(options.headers || {}) };
    if (parsed.origin !== initialOrigin) {
      delete reqHeaders.Cookie;
      delete reqHeaders.cookie;
      delete reqHeaders.Authorization;
      delete reqHeaders.authorization;
    }
    if (bodyStr && hop === 0 && !reqHeaders['Content-Length'] && !reqHeaders['content-length']) {
      reqHeaders['Content-Length'] = String(Buffer.byteLength(bodyStr));
    }

    const result = await new Promise<{
      status: number;
      statusText: string;
      headers: Headers;
      body: Buffer;
      location?: string;
    }>((resolve, reject) => {
      const req = transport.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
          path: `${parsed.pathname}${parsed.search}`,
          method: hop > 0 && method === 'POST' ? 'GET' : method,
          headers: reqHeaders,
          family: 4,
          agent: isHttps ? KEEP_ALIVE_HTTPS_AGENT : KEEP_ALIVE_HTTP_AGENT,
        },
        (res) => {
          const status = res.statusCode || 500;
          const location =
            typeof res.headers.location === 'string' ? res.headers.location : undefined;
          if (status >= 300 && status < 400 && location && hop < maxRedirects) {
            res.resume();
            resolve({
              status,
              statusText: res.statusMessage || '',
              headers: new Headers(),
              body: Buffer.alloc(0),
              location,
            });
            return;
          }

          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on('data', (chunk: Buffer) => {
            totalBytes += chunk.length;
            if (totalBytes > MAX_SOCIAL_DOWNLOAD_BYTES) {
              req.destroy(new Error('O arquivo de mídia ultrapassa o limite máximo de 60 MB.'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            const respHeaders = new Headers();
            for (const [k, v] of Object.entries(res.headers)) {
              if (Array.isArray(v)) {
                for (const item of v) respHeaders.append(k, item);
              } else if (typeof v === 'string') {
                respHeaders.set(k, v);
              }
            }
            resolve({
              status,
              statusText: res.statusMessage || '',
              headers: respHeaders,
              body: Buffer.concat(chunks),
            });
          });
          res.on('error', reject);
        },
      );

      const onAbort = () => {
        req.destroy(new Error('Operação cancelada por tempo limite.'));
      };
      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      req.setTimeout(options.timeoutMs, () => {
        req.destroy(new Error('Tempo esgotado na conexão.'));
      });
      req.on('close', () => {
        options.signal?.removeEventListener('abort', onAbort);
      });
      req.on('error', reject);
      if (bodyStr && hop === 0) {
        req.write(bodyStr);
      }
      req.end();
    });

    if (result.location) {
      currentUrl = new URL(result.location, currentUrl).toString();
      continue;
    }

    const emptyBodyStatus = result.status === 204 || result.status === 205 || result.status === 304;
    const responseBody = emptyBodyStatus
      ? null
      : (new Uint8Array(
          result.body.buffer,
          result.body.byteOffset,
          result.body.byteLength,
        ) as unknown as BodyInit);
    const resp = new Response(responseBody, {
      status: result.status,
      statusText: result.statusText,
      headers: result.headers,
    });
    try {
      Object.defineProperty(resp, 'url', { value: currentUrl, configurable: true });
    } catch {
      // ignore if runtime marks url non-configurable
    }
    return resp;
  }

  throw new Error('Muitos redirecionamentos ao acessar a mídia.');
}

async function fetchWithRetry(
  url: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: URLSearchParams | string;
    redirect?: RequestRedirect;
    timeoutMs?: number;
    retries?: number;
    signal?: AbortSignal;
  } = {},
): Promise<Response> {
  const { timeoutMs = 10000, retries = 1, signal, ...init } = options;
  let lastError: unknown;
  let sawNetworkError = false;

  for (let attempt = 0; attempt <= retries; attempt++) {
    throwIfAborted(signal);
    try {
      const resp = await fetch(url, {
        ...init,
        signal: combineAbortSignals(timeoutMs, signal),
      });
      if (resp.status >= 500 && attempt < retries) {
        await resp.body?.cancel().catch(() => {});
        await sleep(300 * (attempt + 1));
        continue;
      }
      return resp;
    } catch (err) {
      lastError = err;
      throwIfAborted(signal);
      if (isNetworkFailure(err)) {
        sawNetworkError = true;
      }
      if (attempt < retries) {
        await sleep(300 * (attempt + 1));
      }
    }
  }

  if (sawNetworkError) {
    throwIfAborted(signal);
    try {
      return await nodeHttpRequestAsResponse(url, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        redirect: init.redirect,
        timeoutMs,
        signal,
      });
    } catch (fallbackErr) {
      lastError = fallbackErr;
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Conexão instável ao acessar mídia.');
}

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function isPrivateOrBlockedHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (
    host === '::1' ||
    host === '::' ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80') ||
    host.startsWith('::ffff:127.') ||
    host.startsWith('::ffff:10.') ||
    host.startsWith('::ffff:169.254.') ||
    host.startsWith('::ffff:192.168.')
  ) {
    return true;
  }
  return false;
}

function assertSafePublicUrl(urlStr: string): URL {
  const parsed = new URL(urlStr);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('URL inválida: apenas links http/https são suportados.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URL inválida.');
  }
  if (isPrivateOrBlockedHost(parsed.hostname)) {
    throw new Error('Endereço de URL não permitido.');
  }
  return parsed;
}

const BARE_SOCIAL_URL_REGEX =
  /(?:www\.)?(?:instagram\.com|instagr\.am|kkinstagram\.com|eeinstagram\.com|ddinstagram\.com|tiktok\.com|vm\.tiktok\.com|vt\.tiktok\.com|lite\.tiktok\.com|m\.tiktok\.com|tiktokv\.com|tnktok\.com|x\.com|twitter\.com|mobile\.x\.com|mobile\.twitter\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com|fixvx\.com|twittpr\.com|girlcockx\.com|t\.co)\/[^\s<>"{}|\\^`[\]]+/gi;

export function extractUrlFromText(text: string): string | null {
  const candidates: string[] = [];
  for (const m of text.matchAll(/https?:\/\/[^\s<>"{}|\\^`[\]]+/gi)) {
    candidates.push(m[0].replace(/[),.!?;:]+$/, ''));
  }
  for (const m of text.matchAll(BARE_SOCIAL_URL_REGEX)) {
    candidates.push(`https://${m[0].replace(/[),.!?;:]+$/, '')}`);
  }
  if (candidates.length === 0) return null;
  const socialMatch = candidates.find((u) => detectSocialPlatform(u) !== null);
  return socialMatch || candidates[0];
}

export function detectSocialPlatform(urlStr: string): SocialPlatform | null {
  try {
    const parsed = assertSafePublicUrl(urlStr);
    const host = parsed.hostname.toLowerCase();
    if (
      hostMatches(host, 'instagram.com') ||
      hostMatches(host, 'instagr.am') ||
      hostMatches(host, 'kkinstagram.com') ||
      hostMatches(host, 'eeinstagram.com') ||
      hostMatches(host, 'ddinstagram.com')
    ) {
      return 'instagram';
    }
    if (
      hostMatches(host, 'x.com') ||
      hostMatches(host, 'twitter.com') ||
      hostMatches(host, 'fxtwitter.com') ||
      hostMatches(host, 'vxtwitter.com') ||
      hostMatches(host, 'fixupx.com') ||
      hostMatches(host, 'fixvx.com') ||
      hostMatches(host, 'twittpr.com') ||
      hostMatches(host, 'girlcockx.com') ||
      host === 't.co'
    ) {
      return 'twitter';
    }
    if (
      hostMatches(host, 'tiktok.com') ||
      hostMatches(host, 'tiktokv.com') ||
      hostMatches(host, 'tnktok.com')
    ) {
      return 'tiktok';
    }
    return null;
  } catch {
    return null;
  }
}

function extractHtmlRedirectUrl(html: string, baseUrl: string): string | null {
  const metaRefresh =
    html.match(/<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^"']*url=([^"'\s>]+)/i)?.[1] ||
    html.match(/<meta[^>]+content=["'][^"']*url=([^"'\s>]+)["'][^>]+http-equiv=["']refresh["']/i)?.[1];
  const jsLocation =
    html.match(/(?:window\.)?location(?:\.replace|\.href)?\s*(?:=|\()\s*["'](https?:\/\/[^"']+)["']/i)?.[1];
  const candidate = metaRefresh || jsLocation;
  if (!candidate) return null;
  try {
    const resolved = new URL(decodeHtmlEntities(candidate), baseUrl).toString();
    assertSafePublicUrl(resolved);
    return resolved;
  } catch {
    return null;
  }
}

async function resolveRedirects(urlStr: string, signal?: AbortSignal): Promise<string> {
  try {
    assertSafePublicUrl(urlStr);
    const resp = await fetchWithRetry(urlStr, {
      method: 'GET',
      redirect: 'follow',
      headers: { 'User-Agent': USER_AGENT },
      timeoutMs: 9000,
      retries: 1,
      signal,
    });
    let finalUrl = resp.url || urlStr;
    const ct = (resp.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html') && new URL(finalUrl).hostname === 't.co') {
      const html = await resp.text();
      const htmlTarget = extractHtmlRedirectUrl(html, finalUrl);
      if (htmlTarget) finalUrl = htmlTarget;
    } else {
      await resp.body?.cancel().catch(() => {});
    }
    assertSafePublicUrl(finalUrl);
    return finalUrl;
  } catch {
    return urlStr;
  }
}

function looksLikeHtmlBuffer(buffer: Buffer, contentType: string): boolean {
  if (
    contentType.includes('text/html') ||
    contentType.includes('application/xhtml') ||
    contentType.includes('application/json') ||
    contentType.includes('text/plain') ||
    contentType.includes('mpegurl')
  ) {
    return true;
  }
  const head = buffer.subarray(0, 64).toString('utf8').trimStart().toLowerCase();
  return (
    head.startsWith('<!doctype') ||
    head.startsWith('<html') ||
    head.startsWith('<head') ||
    head.startsWith('#extm3u')
  );
}

async function downloadMediaBuffer(
  mediaUrl: string,
  userAgent = USER_AGENT,
  extraHeaders: Record<string, string> = {},
  options: { timeoutMs?: number; retries?: number; signal?: AbortSignal } = {},
): Promise<{ buffer: Buffer; contentType: string }> {
  assertSafePublicUrl(mediaUrl);
  const resp = await fetchWithRetry(mediaUrl, {
    headers: {
      'User-Agent': userAgent,
      Accept: '*/*',
      ...extraHeaders,
    },
    redirect: 'follow',
    timeoutMs: options.timeoutMs ?? 12000,
    retries: options.retries ?? 1,
    signal: options.signal,
  });
  if (resp.url) {
    assertSafePublicUrl(resp.url);
  }
  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`Falha ao baixar mídia (${resp.status}).`);
  }
  const declaredLen = Number(resp.headers.get('content-length') || 0);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_SOCIAL_DOWNLOAD_BYTES) {
    await resp.body?.cancel().catch(() => {});
    throw new Error('O arquivo de mídia ultrapassa o limite máximo de 60 MB.');
  }
  const contentType = (resp.headers.get('content-type') || '').toLowerCase();
  const arrayBuf = await resp.arrayBuffer();
  const buffer = Buffer.from(arrayBuf);
  if (buffer.length > MAX_SOCIAL_DOWNLOAD_BYTES) {
    throw new Error('O arquivo de mídia ultrapassa o limite máximo de 60 MB.');
  }
  if (buffer.length < 256) {
    throw new Error('Arquivo de mídia retornado está vazio ou inválido.');
  }
  if (looksLikeHtmlBuffer(buffer, contentType)) {
    throw new Error('O servidor retornou uma página HTML em vez do arquivo de mídia.');
  }
  return { buffer, contentType };
}

function guessMediaInfo(
  contentType: string,
  mediaUrl: string,
  hint?: 'video' | 'image',
): { mediaType: 'video' | 'image'; ext: string } {
  const cleanPath = mediaUrl.split('?')[0].toLowerCase();
  if (
    contentType.includes('video/') ||
    cleanPath.endsWith('.mp4') ||
    cleanPath.endsWith('.mov') ||
    cleanPath.endsWith('.webm')
  ) {
    const ext = cleanPath.endsWith('.webm') ? 'webm' : cleanPath.endsWith('.mov') ? 'mov' : 'mp4';
    return { mediaType: 'video', ext };
  }
  if (contentType.includes('image/')) {
    const ext = contentType.includes('png') ? 'png' : contentType.includes('webp') ? 'webp' : 'jpg';
    return { mediaType: 'image', ext };
  }
  if (hint === 'image') {
    return { mediaType: 'image', ext: 'jpg' };
  }
  return { mediaType: 'video', ext: 'mp4' };
}

interface TwitterMediaCandidate {
  url: string;
  hint: 'video' | 'image';
  userAgent?: string;
}

function computeTwitterSyndicationToken(id: string): string {
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

function pickSortedMp4Variants(
  variants?: Array<{ url?: string; content_type?: string; bitrate?: number }>,
): string[] {
  if (!Array.isArray(variants)) return [];
  const mp4s = variants.filter(
    (v): v is { url: string; content_type?: string; bitrate?: number } =>
      Boolean(v?.url) &&
      (!v.content_type || v.content_type.includes('mp4')) &&
      !v.url!.includes('.m3u8'),
  );
  // Prefer medium/high MP4 (~720p, ~832kbps-2500kbps) first so download is fast and fits sticker limits, then others
  mp4s.sort((a, b) => {
    const brA = a.bitrate ?? 0;
    const brB = b.bitrate ?? 0;
    const scoreA = brA >= 600_000 && brA <= 2_500_000 ? 1 : 0;
    const scoreB = brB >= 600_000 && brB <= 2_500_000 ? 1 : 0;
    if (scoreA !== scoreB) return scoreB - scoreA;
    return brB - brA;
  });
  return mp4s.map((v) => v.url);
}

async function downloadFromTwitter(
  rawUrl: string,
  signal?: AbortSignal,
): Promise<DownloadedSocialMedia> {
  const resolved = rawUrl.includes('t.co/') ? await resolveRedirects(rawUrl, signal) : rawUrl;
  const parsed = new URL(resolved);
  const statusMatch = parsed.pathname.match(/(?:^|\/)status(?:es)?\/(\d+)/i);
  if (!statusMatch) {
    throw new Error('Link do Twitter/X inválido. Envie o link de um post com vídeo ou imagem.');
  }
  const statusId = statusMatch[1];
  const segments = parsed.pathname.split('/').filter(Boolean);
  const statusIdx = segments.findIndex((s) => /^status(?:es)?$/i.test(s));
  const username =
    statusIdx > 0 && segments[statusIdx - 1] && segments[statusIdx - 1] !== 'web'
      ? segments[statusIdx - 1]
      : 'i';

  const candidates: TwitterMediaCandidate[] = [];
  const seenUrls = new Set<string>();
  const addCandidate = (url?: string | null, hint: 'video' | 'image' = 'video', userAgent?: string) => {
    if (!url || !/^https?:\/\//i.test(url)) return;
    if (url.split('?')[0].toLowerCase().endsWith('.m3u8')) return;
    if (seenUrls.has(url)) return;
    seenUrls.add(url);
    candidates.push({ url, hint, userAgent });
  };

  let title = '';
  let author = username !== 'i' ? `@${username}` : '';

  let foundApiMedia = false;

  // 1 & 2) Race FxTwitter and VxTwitter JSON APIs in parallel (fastest response wins)
  const fetchFx = async (raceSignal: AbortSignal) => {
    const fxResp = await fetchWithRetry(`https://api.fxtwitter.com/${username}/status/${statusId}`, {
      headers: { 'User-Agent': BOT_USER_AGENT, Accept: 'application/json' },
      timeoutMs: 6500,
      retries: 0,
      signal: raceSignal,
    });
    const fxType = (fxResp.headers.get('content-type') || '').toLowerCase();
    if (!fxResp.ok || !fxType.includes('json')) {
      throw new Error('fxtwitter unavailable');
    }
    const fxData = (await fxResp.json()) as {
      tweet?: {
        text?: string;
        author?: { screen_name?: string };
        media?: {
          videos?: Array<{
            url?: string;
            type?: string;
            variants?: Array<{ url?: string; content_type?: string; bitrate?: number }>;
          }>;
          photos?: Array<{ url?: string }>;
          all?: Array<{ type?: string; url?: string }>;
        };
        quote?: {
          media?: {
            videos?: Array<{
              url?: string;
              type?: string;
              variants?: Array<{ url?: string; content_type?: string; bitrate?: number }>;
            }>;
            photos?: Array<{ url?: string }>;
            all?: Array<{ type?: string; url?: string }>;
          };
        };
      };
    };
    const tweet = fxData.tweet;
    if (!tweet) throw new Error('fxtwitter empty');
    const found: TwitterMediaCandidate[] = [];
    const seen = new Set<string>();
    const push = (url?: string | null, hint: 'video' | 'image' = 'video') => {
      if (!url || !/^https?:\/\//i.test(url) || url.split('?')[0].toLowerCase().endsWith('.m3u8')) return;
      if (seen.has(url)) return;
      seen.add(url);
      found.push({ url, hint });
    };
    const mediaSource =
      tweet.media?.videos?.length || tweet.media?.photos?.length || tweet.media?.all?.length
        ? tweet.media
        : tweet.quote?.media;
    const videoItem = mediaSource?.videos?.[0];
    if (videoItem) {
      for (const vUrl of pickSortedMp4Variants(videoItem.variants)) {
        push(vUrl, 'video');
      }
      push(videoItem.url, 'video');
    }
    const allVideo = mediaSource?.all?.find((m) => m.type === 'video' || m.type === 'gif');
    if (allVideo?.url) {
      push(allVideo.url, 'video');
    }
    if (mediaSource?.photos?.[0]?.url) {
      push(mediaSource.photos[0].url, 'image');
    }
    if (found.length === 0) throw new Error('fxtwitter no media');
    return {
      candidates: found,
      title: (tweet.text || '').slice(0, 80),
      author: tweet.author?.screen_name ? `@${tweet.author.screen_name}` : author,
    };
  };

  const fetchVx = async (raceSignal: AbortSignal) => {
    const vxResp = await fetchWithRetry(`https://api.vxtwitter.com/${username}/status/${statusId}`, {
      headers: { 'User-Agent': BOT_USER_AGENT, Accept: 'application/json' },
      timeoutMs: 6500,
      retries: 0,
      signal: raceSignal,
    });
    const vxType = (vxResp.headers.get('content-type') || '').toLowerCase();
    if (!vxResp.ok || !vxType.includes('json')) {
      throw new Error('vxtwitter unavailable');
    }
    const vxData = (await vxResp.json()) as {
      text?: string;
      user_screen_name?: string;
      mediaURLs?: string[];
      media_extended?: Array<{ type?: string; url?: string }>;
    };
    const found: TwitterMediaCandidate[] = [];
    const seen = new Set<string>();
    const push = (url?: string | null, hint: 'video' | 'image' = 'video') => {
      if (!url || !/^https?:\/\//i.test(url) || url.split('?')[0].toLowerCase().endsWith('.m3u8')) return;
      if (seen.has(url)) return;
      seen.add(url);
      found.push({ url, hint });
    };
    const videoExt = vxData.media_extended?.find((m) => m.type === 'video' || m.type === 'gif');
    if (videoExt?.url) {
      push(videoExt.url, 'video');
    }
    for (const extItem of vxData.media_extended || []) {
      push(extItem.url, extItem.type === 'image' ? 'image' : 'video');
    }
    for (const u of vxData.mediaURLs || []) {
      push(u, 'video');
    }
    if (found.length === 0) throw new Error('vxtwitter no media');
    return {
      candidates: found,
      title: (vxData.text || '').slice(0, 80),
      author: vxData.user_screen_name ? `@${vxData.user_screen_name}` : author,
    };
  };

  try {
    const fastest = await raceWithAbort(signal, (raceSignal) => [
      fetchFx(raceSignal),
      fetchVx(raceSignal),
    ]);
    foundApiMedia = true;
    title = title || fastest.title;
    author = fastest.author || author;
    for (const c of fastest.candidates) {
      addCandidate(c.url, c.hint, c.userAgent);
    }
  } catch {
    throwIfAborted(signal);
  }

  // 3) Twitter Syndication API fallback
  if (candidates.length === 0) {
    try {
      const token = computeTwitterSyndicationToken(statusId);
      const syndResp = await fetchWithRetry(
        `https://cdn.syndication.twimg.com/tweet-result?id=${statusId}&token=${token}`,
        {
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
          timeoutMs: 8000,
          retries: 1,
          signal,
        },
      );
      const syndType = (syndResp.headers.get('content-type') || '').toLowerCase();
      if (syndResp.ok && syndType.includes('json')) {
        const syndData = (await syndResp.json()) as {
          text?: string;
          user?: { screen_name?: string };
          video?: { variants?: Array<{ src?: string; type?: string }> };
          mediaDetails?: Array<{
            type?: string;
            media_url_https?: string;
            video_info?: { variants?: Array<{ url?: string; content_type?: string; bitrate?: number }> };
          }>;
        };
        title = title || (syndData.text || '').slice(0, 80);
        if (!author && syndData.user?.screen_name) author = `@${syndData.user.screen_name}`;
        for (const detail of syndData.mediaDetails || []) {
          if (detail.video_info?.variants) {
            for (const vUrl of pickSortedMp4Variants(detail.video_info.variants)) {
              addCandidate(vUrl, 'video');
            }
          }
          if (detail.type === 'photo' && detail.media_url_https) {
            addCandidate(detail.media_url_https, 'image');
          }
        }
        for (const v of syndData.video?.variants || []) {
          if (v.src && (!v.type || v.type.includes('mp4'))) {
            addCandidate(v.src, 'video');
          }
        }
      }
    } catch {
      // fall through to direct d.fxtwitter shortcut
    }
  }

  // 4) Direct FxTwitter & FixupX media redirect shortcut fallbacks
  addCandidate(`https://d.fxtwitter.com/${username}/status/${statusId}`, 'video', BOT_USER_AGENT);
  addCandidate(`https://d.fixupx.com/${username}/status/${statusId}`, 'video', BOT_USER_AGENT);

  let lastDownloadError: Error | null = null;
  for (let idx = 0; idx < candidates.length; idx++) {
    const candidate = candidates[idx];
    throwIfAborted(signal);
    try {
      const downloaded = await downloadMediaBuffer(
        candidate.url,
        candidate.userAgent || USER_AGENT,
        { Referer: 'https://x.com/' },
        { timeoutMs: 8500, retries: idx === candidates.length - 1 ? 1 : 0, signal },
      );
      const info = guessMediaInfo(downloaded.contentType, candidate.url, candidate.hint);
      return {
        platform: 'twitter',
        buffer: downloaded.buffer,
        mediaType: info.mediaType,
        ext: info.ext,
        title: title || undefined,
        author: author || undefined,
        originalUrl: rawUrl,
      };
    } catch (err) {
      lastDownloadError = err instanceof Error ? err : new Error(String(err));
    }
  }

  if (!foundApiMedia && candidates.length <= 2) {
    throw new Error(
      'Este post do Twitter/X não contém vídeo ou imagem disponível para conversão (ou é privado).',
    );
  }
  const detail = lastDownloadError?.message || '';
  const cleanDetail =
    detail && !detail.toLowerCase().includes('fetch failed') && !detail.toLowerCase().includes('network')
      ? detail
      : 'conexão instável';
  throw new Error(
    `Não foi possível baixar o vídeo do Twitter/X (${cleanDetail}). Tente novamente.`,
  );
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/gi, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function extractMetaTagContent(html: string, attrName: 'property' | 'name', attrValue: string): string | null {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern1 = new RegExp(
    `<meta[^>]+${attrName}=["']${escaped}["'][^>]+content=["']([^"']+)["']`,
    'i',
  );
  const pattern2 = new RegExp(
    `<meta[^>]+content=["']([^"']+)["'][^>]+${attrName}=["']${escaped}["']`,
    'i',
  );
  const match = html.match(pattern1) || html.match(pattern2);
  return match?.[1] ? decodeHtmlEntities(match[1].trim()) : null;
}

function extractInstagramTarget(urlStr: string): { kind: 'reel' | 'p' | 'tv'; shortcode: string } | null {
  try {
    const parsed = new URL(urlStr);
    const match = parsed.pathname.match(/\/(p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i);
    if (!match) return null;
    const rawKind = match[1].toLowerCase();
    const kind: 'reel' | 'p' | 'tv' =
      rawKind === 'reel' || rawKind === 'reels' ? 'reel' : rawKind === 'tv' ? 'tv' : 'p';
    return { kind, shortcode: match[2] };
  } catch {
    return null;
  }
}

function unwrapInstagramLoginRedirect(urlStr: string): string {
  try {
    const parsed = new URL(urlStr);
    if (parsed.pathname.includes('/accounts/login')) {
      const next = parsed.searchParams.get('next');
      if (next) {
        const resolved = next.startsWith('http')
          ? next
          : new URL(next, 'https://www.instagram.com').toString();
        assertSafePublicUrl(resolved);
        return resolved;
      }
    }
  } catch {
    // ignore
  }
  return urlStr;
}

async function resolveInstagramShareUrl(rawUrl: string, signal?: AbortSignal): Promise<string> {
  let current = rawUrl;
  for (let hop = 0; hop < 5; hop++) {
    throwIfAborted(signal);
    try {
      assertSafePublicUrl(current);
      const resp = await fetchWithRetry(current, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': hop === 0 ? BOT_USER_AGENT : USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
          'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
        },
        timeoutMs: 4000,
        retries: 0,
        signal,
      });
      const loc = resp.headers.get('location');
      if (loc && resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        const nextUrl = unwrapInstagramLoginRedirect(new URL(loc, current).toString());
        assertSafePublicUrl(nextUrl);
        current = nextUrl;
        if (extractInstagramTarget(current)) {
          return current;
        }
        continue;
      }

      const ct = (resp.headers.get('content-type') || '').toLowerCase();
      if (resp.ok && (ct.includes('text/html') || ct.includes('application/xhtml'))) {
        const html = await resp.text();
        const canonical =
          html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i)?.[1] ||
          extractMetaTagContent(html, 'property', 'og:url');
        if (canonical) {
          const resolvedCanonical = unwrapInstagramLoginRedirect(
            new URL(decodeHtmlEntities(canonical), current).toString(),
          );
          if (extractInstagramTarget(resolvedCanonical)) {
            return resolvedCanonical;
          }
        }
      } else {
        await resp.body?.cancel().catch(() => {});
      }
      break;
    } catch {
      break;
    }
  }
  return unwrapInstagramLoginRedirect(current);
}

async function fetchInstagramFromMirror(
  host: string,
  targetPath: string,
  userAgent = BOT_USER_AGENT,
  signal?: AbortSignal,
): Promise<{
  buffer?: Buffer;
  contentType?: string;
  finalUrl?: string;
  mediaUrl?: string;
  mediaHint: 'video' | 'image';
  author?: string;
  title?: string;
} | null> {
  const targetUrl = `https://${host}${targetPath}`;
  const resp = await fetchWithRetry(targetUrl, {
    headers: {
      'User-Agent': userAgent,
      Accept: 'text/html,application/xhtml+xml,video/*,image/*,*/*',
      'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
    },
    redirect: 'follow',
    timeoutMs: 5500,
    retries: 0,
    signal,
  });

  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    return null;
  }

  const finalRespUrl = resp.url || targetUrl;
  if (finalRespUrl.includes('instagram.com/accounts/login')) {
    await resp.body?.cancel().catch(() => {});
    return null;
  }

  const contentType = (resp.headers.get('content-type') || '').toLowerCase();
  if (contentType.startsWith('video/') || contentType.startsWith('image/')) {
    const declaredLen = Number(resp.headers.get('content-length') || 0);
    if (Number.isFinite(declaredLen) && declaredLen > MAX_SOCIAL_DOWNLOAD_BYTES) {
      await resp.body?.cancel().catch(() => {});
      return null;
    }
    const buffer = Buffer.from(await resp.arrayBuffer());
    if (
      buffer.length >= 256 &&
      buffer.length <= MAX_SOCIAL_DOWNLOAD_BYTES &&
      !looksLikeHtmlBuffer(buffer, contentType)
    ) {
      return {
        buffer,
        contentType,
        finalUrl: finalRespUrl,
        mediaHint: contentType.startsWith('image/') ? 'image' : 'video',
      };
    }
    return null;
  }

  if (!contentType.includes('text/html') && !contentType.includes('application/xhtml')) {
    await resp.body?.cancel().catch(() => {});
    return null;
  }

  const html = await resp.text();
  const twitterTitle = extractMetaTagContent(html, 'name', 'twitter:title');
  const ogTitle = extractMetaTagContent(html, 'property', 'og:title');
  const rawAuthor = twitterTitle || ogTitle || '';
  const authorMatch = rawAuthor.match(/@[A-Za-z0-9._]+/);
  const author = authorMatch ? authorMatch[0] : undefined;
  const ogDesc = extractMetaTagContent(html, 'property', 'og:description');
  const title = ogDesc ? ogDesc.slice(0, 80) : undefined;

  const rawVideo =
    extractMetaTagContent(html, 'property', 'og:video:secure_url') ||
    extractMetaTagContent(html, 'property', 'og:video') ||
    extractMetaTagContent(html, 'name', 'twitter:player:stream') ||
    html.match(/<(?:video|source)[^>]+src=["']([^"']+)["']/i)?.[1] ||
    null;

  if (rawVideo) {
    const resolvedVideo = new URL(decodeHtmlEntities(rawVideo), finalRespUrl).toString();
    return {
      mediaUrl: resolvedVideo,
      mediaHint: 'video',
      author,
      title,
    };
  }

  const rawImage =
    extractMetaTagContent(html, 'property', 'og:image:secure_url') ||
    extractMetaTagContent(html, 'property', 'og:image');

  if (rawImage && !rawImage.includes('favicon') && !rawImage.includes('apple-touch-icon')) {
    const resolvedImage = new URL(rawImage, finalRespUrl).toString();
    return {
      mediaUrl: resolvedImage,
      mediaHint: 'image',
      author,
      title,
    };
  }

  return null;
}

function decodeInstagramJsonEscapedUrl(raw: string): string {
  return raw
    .replace(/\\u0026/g, '&')
    .replace(/\\u002F/gi, '/')
    .replace(/\\\//g, '/')
    .replace(/\\"/g, '"')
    .trim();
}

async function fetchInstagramFromEmbed(
  shortcode: string,
  kind: 'reel' | 'p' | 'tv',
  signal?: AbortSignal,
): Promise<{ mediaUrl: string; mediaHint: 'video' | 'image'; author?: string } | null> {
  const candidates =
    kind === 'reel'
      ? [
          `https://www.instagram.com/reel/${shortcode}/embed/captioned/`,
          `https://www.instagram.com/reel/${shortcode}/embed/`,
          `https://www.instagram.com/p/${shortcode}/embed/captioned/`,
        ]
      : [
          `https://www.instagram.com/p/${shortcode}/embed/captioned/`,
          `https://www.instagram.com/p/${shortcode}/embed/`,
        ];

  const fetchSingleEmbed = async (
    embedUrl: string,
    raceSignal: AbortSignal,
  ): Promise<{ mediaUrl: string; mediaHint: 'video' | 'image'; author?: string }> => {
    const resp = await fetchWithRetry(embedUrl, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
      },
      timeoutMs: 7000,
      retries: 0,
      signal: raceSignal,
    });
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`embed ${resp.status}`);
    }
    const html = await resp.text();

    const videoPatterns = [
      /"video_url"\s*:\s*"([^"]+)"/,
      /"playable_url_quality_hd"\s*:\s*"([^"]+)"/,
      /"playable_url"\s*:\s*"([^"]+)"/,
      /"browser_native_hd_url"\s*:\s*"([^"]+)"/,
      /"browser_native_sd_url"\s*:\s*"([^"]+)"/,
      /"contentUrl"\s*:\s*"([^"]+)"/,
      /<video[^>]+src=["']([^"']+)["']/i,
    ];
    for (const pattern of videoPatterns) {
      const m = html.match(pattern);
      if (m?.[1]) {
        const decoded = decodeInstagramJsonEscapedUrl(m[1]);
        if (/^https?:\/\//i.test(decoded)) {
          return { mediaUrl: decoded, mediaHint: 'video' };
        }
      }
    }

    const ogVideo = extractMetaTagContent(html, 'property', 'og:video');
    if (ogVideo) {
      return { mediaUrl: ogVideo, mediaHint: 'video' };
    }

    const displayUrlMatch = html.match(/"display_url"\s*:\s*"([^"]+)"/);
    if (displayUrlMatch?.[1]) {
      const decoded = decodeInstagramJsonEscapedUrl(displayUrlMatch[1]);
      if (/^https?:\/\//i.test(decoded)) {
        return { mediaUrl: decoded, mediaHint: 'image' };
      }
    }
    throw new Error('embed no media');
  };

  try {
    return await raceWithAbort(signal, (raceSignal) =>
      candidates.slice(0, 2).map((u) => fetchSingleEmbed(u, raceSignal)),
    );
  } catch {
    throwIfAborted(signal);
  }

  return null;
}

async function downloadFromInstagram(
  rawUrl: string,
  signal?: AbortSignal,
): Promise<DownloadedSocialMedia> {
  let cleanUrl = unwrapInstagramLoginRedirect(rawUrl).split('?')[0];
  let parsed = new URL(cleanUrl);
  if (
    parsed.hostname.includes('instagr.am') ||
    parsed.pathname.includes('/share/')
  ) {
    const resolved = await resolveInstagramShareUrl(rawUrl, signal);
    if (resolved && detectSocialPlatform(resolved) === 'instagram') {
      const unwrapped = unwrapInstagramLoginRedirect(resolved);
      cleanUrl = unwrapped.split('?')[0];
      parsed = new URL(cleanUrl);
    }
  }

  const target = extractInstagramTarget(cleanUrl);
  const sharePathMatch = new URL(rawUrl).pathname.match(/^(\/share\/[^\s?#]+)/i);
  const mirrorPaths = Array.from(
    new Set(
      [
        target ? `/${target.kind}/${target.shortcode}/` : null,
        parsed.pathname && !parsed.pathname.includes('/accounts/login') ? parsed.pathname : null,
        sharePathMatch?.[1] || null,
      ].filter((p): p is string => Boolean(p && p !== '/')),
    ),
  );

  const finalizeFromCandidate = async (candidate: {
    buffer?: Buffer;
    contentType?: string;
    finalUrl?: string;
    mediaUrl?: string;
    mediaHint: 'video' | 'image';
    author?: string;
    title?: string;
    userAgent?: string;
  }): Promise<DownloadedSocialMedia | null> => {
    if (candidate.buffer && candidate.contentType) {
      const info = guessMediaInfo(
        candidate.contentType,
        candidate.finalUrl || cleanUrl,
        candidate.mediaHint,
      );
      return {
        platform: 'instagram',
        buffer: candidate.buffer,
        mediaType: info.mediaType,
        ext: info.ext,
        title: candidate.title,
        author: candidate.author,
        originalUrl: rawUrl,
      };
    }

    if (candidate.mediaUrl) {
      let downloaded: { buffer: Buffer; contentType: string };
      try {
        downloaded = await downloadMediaBuffer(
          candidate.mediaUrl,
          candidate.userAgent || USER_AGENT,
          { Referer: 'https://www.instagram.com/' },
          { timeoutMs: 12000, retries: 0, signal },
        );
      } catch (firstErr) {
        if (candidate.userAgent && candidate.userAgent !== USER_AGENT) {
          downloaded = await downloadMediaBuffer(
            candidate.mediaUrl,
            USER_AGENT,
            { Referer: 'https://www.instagram.com/' },
            { timeoutMs: 12000, retries: 0, signal },
          );
        } else {
          throw firstErr;
        }
      }
      const info = guessMediaInfo(
        downloaded.contentType,
        candidate.mediaUrl,
        candidate.mediaHint,
      );
      return {
        platform: 'instagram',
        buffer: downloaded.buffer,
        mediaType: info.mediaType,
        ext: info.ext,
        title: candidate.title,
        author: candidate.author,
        originalUrl: rawUrl,
      };
    }

    return null;
  };

  // Method 1 & 2: Race kkinstagram and eeinstagram mirrors in parallel across resolved/share paths
  const tryMirrorHost = async (
    host: string,
    pathCandidate: string,
    ua: string,
    raceSignal: AbortSignal,
  ): Promise<DownloadedSocialMedia> => {
    const res = await fetchInstagramFromMirror(host, pathCandidate, ua, raceSignal);
    if (!res) throw new Error(`Mirror ${host} did not return media`);
    const done = await finalizeFromCandidate({ ...res, userAgent: ua });
    if (!done) throw new Error(`Mirror ${host} failed to finalize media`);
    return done;
  };

  if (mirrorPaths.length > 0) {
    try {
      return await raceWithAbort(signal, (raceSignal) => {
        const tasks: Array<Promise<DownloadedSocialMedia>> = [];
        const primaryPath = mirrorPaths[0];
        for (const mPath of mirrorPaths.slice(0, 2)) {
          tasks.push(tryMirrorHost('www.kkinstagram.com', mPath, BOT_USER_AGENT, raceSignal));
          tasks.push(tryMirrorHost('www.eeinstagram.com', mPath, BOT_USER_AGENT, raceSignal));
        }
        tasks.push(
          tryMirrorHost(
            'www.kkinstagram.com',
            primaryPath,
            'Discordbot/2.0; +https://discordapp.com',
            raceSignal,
          ),
        );
        tasks.push(
          tryMirrorHost(
            'www.eeinstagram.com',
            primaryPath,
            'Discordbot/2.0; +https://discordapp.com',
            raceSignal,
          ),
        );
        return tasks;
      });
    } catch {
      throwIfAborted(signal);
    }
  }

  // Method 3 & 4: Race instagram-url-direct and /embed/ HTML parser concurrently
  const runIgDirect = async (raceSignal: AbortSignal): Promise<DownloadedSocialMedia> => {
    let igTimer: NodeJS.Timeout | null = null;
    let onIgAbort: (() => void) | null = null;
    const res = await Promise.race([
      instagramGetUrl(cleanUrl),
      new Promise<never>((_resolve, reject) => {
        onIgAbort = () => reject(new Error('Operação cancelada por tempo limite.'));
        raceSignal.addEventListener('abort', onIgAbort, { once: true });
        igTimer = setTimeout(() => reject(new Error('instagram-url-direct timeout')), 8_500);
      }),
    ]).finally(() => {
      if (igTimer) clearTimeout(igTimer);
      if (onIgAbort) raceSignal.removeEventListener('abort', onIgAbort);
    });
    const author = res.post_info?.owner_username ? `@${res.post_info.owner_username}` : undefined;
    const videoDetail = res.media_details?.find((m) => m.type === 'video' && m.url);
    const mediaUrl =
      videoDetail?.url || res.media_details?.[0]?.url || res.url_list?.[0] || undefined;
    const mediaHint: 'video' | 'image' =
      !videoDetail?.url && res.media_details?.[0]?.type === 'image' ? 'image' : 'video';

    if (!mediaUrl) throw new Error('instagram-url-direct returned no media');
    const done = await finalizeFromCandidate({ mediaUrl, mediaHint, author });
    if (!done) throw new Error('instagram-url-direct failed to finalize media');
    return done;
  };

  const runIgEmbed = async (raceSignal: AbortSignal): Promise<DownloadedSocialMedia> => {
    if (!target) throw new Error('No Instagram shortcode target');
    const embedRes = await fetchInstagramFromEmbed(target.shortcode, target.kind, raceSignal);
    if (!embedRes?.mediaUrl) throw new Error('Instagram embed returned no media');
    const done = await finalizeFromCandidate(embedRes);
    if (!done) throw new Error('Instagram embed failed to finalize media');
    return done;
  };

  try {
    throwIfAborted(signal);
    return await raceWithAbort(signal, (raceSignal) =>
      target ? [runIgDirect(raceSignal), runIgEmbed(raceSignal)] : [runIgDirect(raceSignal)],
    );
  } catch {
    throwIfAborted(signal);
  }

  throw new Error(
    'Não foi possível obter o vídeo do Instagram. Verifique se o post/Reel é público e se o link está correto.',
  );
}

interface TikTokCandidate {
  url: string;
  hint: 'video' | 'image';
  userAgent?: string;
  extraHeaders?: Record<string, string>;
}

interface ParsedTikTokTarget {
  itemId?: string;
  kind: 'video' | 'photo';
  username?: string;
  resolvedUrl: string;
  canonicalUrl: string;
  prefetchedHtml?: string;
  prefetchedCookies?: string;
}

function extractTikTokPathInfo(urlStr: string): {
  itemId?: string;
  kind: 'video' | 'photo';
  username?: string;
} {
  try {
    const parsed = new URL(urlStr);
    const idMatch =
      parsed.pathname.match(/\/(video|photo|v)\/(\d{15,25})/i) ||
      parsed.pathname.match(/\/embed(?:\/v2)?\/(\d{15,25})/i);
    const itemId = idMatch?.[2] || idMatch?.[1];
    const normalizedId = itemId && /^\d{15,25}$/.test(itemId) ? itemId : undefined;
    const userMatch = parsed.pathname.match(/\/@([A-Za-z0-9._]+)/);
    const kind: 'video' | 'photo' =
      idMatch?.[1]?.toLowerCase() === 'photo' ? 'photo' : 'video';
    return {
      itemId: normalizedId,
      kind,
      username: userMatch?.[1],
    };
  } catch {
    return { kind: 'video' };
  }
}

function formatCookieHeader(resp: Response): string {
  const getSetCookie = (resp.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const rawList =
    typeof getSetCookie === 'function'
      ? getSetCookie.call(resp.headers)
      : resp.headers.get('set-cookie')
        ? [resp.headers.get('set-cookie')!]
        : [];
  return rawList
    .map((c) => c.split(';')[0]?.trim())
    .filter(Boolean)
    .join('; ');
}

function unwrapTikTokLoginRedirect(urlStr: string): string {
  try {
    const parsed = new URL(urlStr);
    if (parsed.pathname.includes('/login')) {
      const target = parsed.searchParams.get('redirect_url');
      if (target && /^https?:\/\//i.test(target)) {
        assertSafePublicUrl(target);
        return target;
      }
    }
  } catch {
    // ignore
  }
  return urlStr;
}

async function resolveTikTokViaOembed(
  urlStr: string,
  signal?: AbortSignal,
): Promise<{ itemId?: string; username?: string; title?: string } | null> {
  try {
    const resp = await fetchWithRetry(
      `https://www.tiktok.com/oembed?url=${encodeURIComponent(urlStr)}`,
      {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        timeoutMs: 5000,
        retries: 0,
        signal,
      },
    );
    const ct = (resp.headers.get('content-type') || '').toLowerCase();
    if (!resp.ok || !ct.includes('json')) {
      await resp.body?.cancel().catch(() => {});
      return null;
    }
    const data = (await resp.json()) as {
      embed_product_id?: string;
      author_unique_id?: string;
      title?: string;
    };
    const itemId =
      typeof data.embed_product_id === 'string' && /^\d{15,25}$/.test(data.embed_product_id)
        ? data.embed_product_id
        : undefined;
    const username =
      typeof data.author_unique_id === 'string' && data.author_unique_id
        ? data.author_unique_id
        : undefined;
    const title = typeof data.title === 'string' ? data.title.slice(0, 80) : undefined;
    return itemId || username ? { itemId, username, title } : null;
  } catch {
    return null;
  }
}

async function resolveTikTokTarget(
  rawUrl: string,
  signal?: AbortSignal,
): Promise<ParsedTikTokTarget> {
  assertSafePublicUrl(rawUrl);
  let resolvedUrl = rawUrl;
  let parsed = new URL(rawUrl);
  let info = extractTikTokPathInfo(rawUrl);

  const needsRedirect =
    !info.itemId ||
    hostMatches(parsed.hostname.toLowerCase(), 'vm.tiktok.com') ||
    hostMatches(parsed.hostname.toLowerCase(), 'vt.tiktok.com') ||
    hostMatches(parsed.hostname.toLowerCase(), 'lite.tiktok.com') ||
    hostMatches(parsed.hostname.toLowerCase(), 'm.tiktok.com') ||
    parsed.pathname.startsWith('/t/');

  let prefetchedHtml: string | undefined;
  let prefetchedCookies = '';

  if (needsRedirect) {
    // Fast header-only redirect resolution so we stop the instant Location reveals itemId without downloading full HTML
    let hopUrl = rawUrl;
    for (let hop = 0; hop < 5 && !info.itemId; hop++) {
      throwIfAborted(signal);
      try {
        assertSafePublicUrl(hopUrl);
        const hopResp = await fetchWithRetry(hopUrl, {
          method: 'GET',
          redirect: 'manual',
          headers: {
            'User-Agent': USER_AGENT,
            Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
            'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
          },
          timeoutMs: 3500,
          retries: 0,
          signal,
        });
        const location = hopResp.headers.get('location');
        await hopResp.body?.cancel().catch(() => {});
        if (!location || hopResp.status < 300 || hopResp.status >= 400) {
          break;
        }
        const nextUrl = unwrapTikTokLoginRedirect(new URL(location, hopUrl).toString());
        assertSafePublicUrl(nextUrl);
        hopUrl = nextUrl;
        const candidateInfo = extractTikTokPathInfo(nextUrl);
        if (candidateInfo.itemId && detectSocialPlatform(nextUrl) === 'tiktok') {
          resolvedUrl = nextUrl;
          info = candidateInfo;
          break;
        }
      } catch {
        throwIfAborted(signal);
        break;
      }
    }

    if (!info.itemId) {
      // Parallel fallback: oEmbed + desktop HTML fetch
      const [oembedRes, htmlRes] = await Promise.all([
        resolveTikTokViaOembed(rawUrl, signal),
        (async () => {
          try {
            const resp = await fetchWithRetry(rawUrl, {
              method: 'GET',
              redirect: 'follow',
              headers: {
                'User-Agent': USER_AGENT,
                Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
              },
              timeoutMs: 6500,
              retries: 0,
              signal,
            });
            const cookies = formatCookieHeader(resp);
            const unwrapped = resp.url ? unwrapTikTokLoginRedirect(resp.url) : rawUrl;
            const ct = (resp.headers.get('content-type') || '').toLowerCase();
            const html =
              resp.ok && (ct.includes('text/html') || ct.includes('application/xhtml'))
                ? await resp.text()
                : undefined;
            return { cookies, unwrapped, html };
          } catch {
            return null;
          }
        })(),
      ]);

      if (htmlRes?.cookies) prefetchedCookies = htmlRes.cookies;
      if (htmlRes?.unwrapped) {
        const candidateInfo = extractTikTokPathInfo(htmlRes.unwrapped);
        if (candidateInfo.itemId && detectSocialPlatform(htmlRes.unwrapped) === 'tiktok') {
          resolvedUrl = htmlRes.unwrapped;
          info = candidateInfo;
        }
      }
      if (!info.itemId && htmlRes?.html) {
        const canonicalHref =
          htmlRes.html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i)?.[1] ||
          extractMetaTagContent(htmlRes.html, 'property', 'og:url') ||
          htmlRes.html.match(/"canonical"\s*:\s*"([^"]+)"/)?.[1]
            ?.replace(/\\u002F/gi, '/')
            .replace(/\\\//g, '/');
        if (canonicalHref && detectSocialPlatform(canonicalHref) === 'tiktok') {
          const canonInfo = extractTikTokPathInfo(canonicalHref);
          if (canonInfo.itemId) {
            resolvedUrl = canonicalHref;
            info = canonInfo;
          }
        }
      }
      if (info.itemId && htmlRes?.html) {
        prefetchedHtml = htmlRes.html;
      }
      if (!info.itemId && oembedRes?.itemId) {
        info = {
          itemId: oembedRes.itemId,
          kind: info.kind,
          username: oembedRes.username || info.username,
        };
        resolvedUrl = `https://www.tiktok.com/@${info.username || 'i'}/${info.kind}/${info.itemId}`;
      }
    }
  }

  parsed = new URL(resolvedUrl);
  if (!info.itemId) {
    info = extractTikTokPathInfo(resolvedUrl);
  }

  const canonicalUrl = info.itemId
    ? `https://www.tiktok.com/@${info.username || 'i'}/${info.kind}/${info.itemId}`
    : resolvedUrl;

  return {
    itemId: info.itemId,
    kind: info.kind,
    username: info.username,
    resolvedUrl,
    canonicalUrl,
    prefetchedHtml,
    prefetchedCookies: prefetchedCookies || undefined,
  };
}

function decodeTikTokJsonUrl(raw: string): string {
  return raw
    .replace(/\\u002F/gi, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/')
    .trim();
}

function extractFromTikTokHtml(html: string): {
  urls: Array<{ url: string; hint: 'video' | 'image' }>;
  title?: string;
  author?: string;
} {
  const urls: Array<{ url: string; hint: 'video' | 'image' }> = [];
  let title: string | undefined;
  let author: string | undefined;

  const pushUrl = (u?: string | null, hint: 'video' | 'image' = 'video') => {
    if (!u || typeof u !== 'string') return;
    const clean = decodeTikTokJsonUrl(u);
    if (!/^https?:\/\//i.test(clean)) return;
    if (!urls.some((x) => x.url === clean)) {
      urls.push({ url: clean, hint });
    }
  };

  const rehydrationMatch = html.match(
    /<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/,
  );
  if (rehydrationMatch?.[1]) {
    try {
      const data = JSON.parse(rehydrationMatch[1]) as {
        __DEFAULT_SCOPE__?: Record<string, unknown>;
      };
      const videoDetail = data.__DEFAULT_SCOPE__?.['webapp.video-detail'] as
        | {
            itemInfo?: {
              itemStruct?: {
                desc?: string;
                author?: { uniqueId?: string };
                imagePost?: {
                  images?: Array<{ imageURL?: { urlList?: string[] } }>;
                };
                video?: {
                  playAddr?: string;
                  downloadAddr?: string;
                  PlayAddrStruct?: { UrlList?: string[] };
                  bitrateInfo?: Array<{
                    Bitrate?: number;
                    PlayAddr?: { UrlList?: string[] };
                  }>;
                };
              };
            };
          }
        | undefined;
      const item = videoDetail?.itemInfo?.itemStruct;
      if (item) {
        if (item.desc) title = item.desc.slice(0, 80) || undefined;
        if (item.author?.uniqueId) author = `@${item.author.uniqueId}`;

        const firstImage = item.imagePost?.images?.[0]?.imageURL?.urlList?.[0];
        if (firstImage) {
          pushUrl(firstImage, 'image');
        }

        const vid = item.video;
        if (vid) {
          pushUrl(vid.playAddr, 'video');
          for (const u of vid.PlayAddrStruct?.UrlList || []) {
            pushUrl(u, 'video');
          }
          // Prefer medium-bitrate MP4 (~600kbps-2.5Mbps) first so download & sticker encoding stay fast
          const sortedBitrates = [...(vid.bitrateInfo || [])].sort((a, b) => {
            const brA = a.Bitrate || 0;
            const brB = b.Bitrate || 0;
            const scoreA = brA >= 500_000 && brA <= 2_500_000 ? 1 : 0;
            const scoreB = brB >= 500_000 && brB <= 2_500_000 ? 1 : 0;
            if (scoreA !== scoreB) return scoreB - scoreA;
            return brB - brA;
          });
          for (const br of sortedBitrates) {
            for (const u of br.PlayAddr?.UrlList || []) {
              pushUrl(u, 'video');
            }
          }
          pushUrl(vid.downloadAddr, 'video');
        }
      }
    } catch {
      // Fall back to regex extraction below
    }
  }

  for (const match of html.matchAll(/"playAddr"\s*:\s*"([^"]+)"/g)) {
    pushUrl(match[1], 'video');
  }
  for (const match of html.matchAll(/"downloadAddr"\s*:\s*"([^"]+)"/g)) {
    pushUrl(match[1], 'video');
  }

  return { urls, title, author };
}

let tikwmQueueTail: Promise<void> = Promise.resolve();
let lastTikwmRequestAt = 0;
const TIKWM_MIN_INTERVAL_MS = 1150;

function scheduleTikwmRequest<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const run = tikwmQueueTail.then(async () => {
    throwIfAborted(signal);
    const waitMs = Math.max(0, lastTikwmRequestAt + TIKWM_MIN_INTERVAL_MS - Date.now());
    if (waitMs > 0) {
      await sleep(waitMs);
      throwIfAborted(signal);
    }
    lastTikwmRequestAt = Date.now();
    return fn();
  });
  tikwmQueueTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function downloadFromTikTok(
  rawUrl: string,
  signal?: AbortSignal,
): Promise<DownloadedSocialMedia> {
  const target = await resolveTikTokTarget(rawUrl, signal);

  let title: string | undefined;
  let author: string | undefined = target.username ? `@${target.username}` : undefined;
  const errors: string[] = [];

  const tryDownloadCandidates = async (
    candidates: TikTokCandidate[],
  ): Promise<DownloadedSocialMedia | null> => {
    for (let idx = 0; idx < candidates.length; idx++) {
      const candidate = candidates[idx];
      throwIfAborted(signal);
      try {
        const downloaded = await downloadMediaBuffer(
          candidate.url,
          candidate.userAgent || USER_AGENT,
          candidate.extraHeaders || {},
          { timeoutMs: 11000, retries: idx === candidates.length - 1 ? 1 : 0, signal },
        );
        const info = guessMediaInfo(downloaded.contentType, candidate.url, candidate.hint);
        return {
          platform: 'tiktok',
          buffer: downloaded.buffer,
          mediaType: info.mediaType,
          ext: info.ext,
          title,
          author,
          originalUrl: rawUrl,
        };
      } catch (err) {
        throwIfAborted(signal);
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    return null;
  };

  // Method 1: Race direct CDN shortcuts in parallel when itemId is known (fastest valid media wins)
  if (target.itemId) {
    const mirrorPath = `/@${target.username || 'i'}/${target.kind}/${target.itemId}`;

    const tryDownloadOne = async (
      candidate: TikTokCandidate,
      raceSignal: AbortSignal,
    ): Promise<DownloadedSocialMedia> => {
      const downloaded = await downloadMediaBuffer(
        candidate.url,
        candidate.userAgent || USER_AGENT,
        candidate.extraHeaders || {},
        { timeoutMs: 10500, retries: 0, signal: raceSignal },
      );
      const info = guessMediaInfo(downloaded.contentType, candidate.url, candidate.hint);
      return {
        platform: 'tiktok',
        buffer: downloaded.buffer,
        mediaType: info.mediaType,
        ext: info.ext,
        title,
        author,
        originalUrl: rawUrl,
      };
    };

    const tryTnktokMirror = async (raceSignal: AbortSignal): Promise<DownloadedSocialMedia> => {
      const tnMetaResp = await fetchWithRetry(`https://tnktok.com${mirrorPath}`, {
        headers: { 'User-Agent': BOT_USER_AGENT, Accept: 'text/html' },
        timeoutMs: 6500,
        retries: 0,
        signal: raceSignal,
      });
      const ct = (tnMetaResp.headers.get('content-type') || '').toLowerCase();
      if (!tnMetaResp.ok || !ct.includes('text/html')) {
        await tnMetaResp.body?.cancel().catch(() => {});
        throw new Error('tnktok metadata unavailable');
      }
      const html = await tnMetaResp.text();
      const ogTitle =
        extractMetaTagContent(html, 'property', 'og:title') ||
        extractMetaTagContent(html, 'name', 'twitter:title');
      const handleMatch = ogTitle?.match(/@[A-Za-z0-9._]+/);
      if (handleMatch) author = handleMatch[0];
      const ogDesc = extractMetaTagContent(html, 'property', 'og:description');
      if (ogDesc) title = ogDesc.slice(0, 80) || undefined;

      const ogVideo =
        extractMetaTagContent(html, 'property', 'og:video') ||
        extractMetaTagContent(html, 'name', 'twitter:player:stream');
      const ogImage = extractMetaTagContent(html, 'property', 'og:image');

      if (target.kind === 'photo' && ogImage) {
        return tryDownloadOne({ url: ogImage, hint: 'image', userAgent: BOT_USER_AGENT }, raceSignal);
      }
      if (ogVideo) {
        return tryDownloadOne({ url: ogVideo, hint: 'video', userAgent: BOT_USER_AGENT }, raceSignal);
      }
      if (ogImage && target.kind !== 'photo') {
        return tryDownloadOne({ url: ogImage, hint: 'image', userAgent: BOT_USER_AGENT }, raceSignal);
      }
      throw new Error('tnktok no media meta');
    };

    try {
      return await raceWithAbort(signal, (raceSignal) => {
        const raceTasks: Array<Promise<DownloadedSocialMedia>> = [tryTnktokMirror(raceSignal)];
        if (target.kind === 'video') {
          raceTasks.push(
            tryDownloadOne(
              {
                url: `https://www.tikwm.com/video/media/play/${target.itemId}.mp4`,
                hint: 'video',
                userAgent: USER_AGENT,
              },
              raceSignal,
            ),
          );
          raceTasks.push(
            tryDownloadOne(
              {
                url: `https://d.tnktok.com${mirrorPath}`,
                hint: 'video',
                userAgent: BOT_USER_AGENT,
              },
              raceSignal,
            ),
          );
        }
        return raceTasks;
      });
    } catch (aggErr) {
      throwIfAborted(signal);
      if (aggErr instanceof AggregateError) {
        for (const e of aggErr.errors) {
          errors.push(e instanceof Error ? e.message : String(e));
        }
      }
    }
  }

  let discoveredItemId = target.itemId;

  // Method 2: TikWM JSON API (serialized to respect 1 req/sec limit across concurrent workers)
  try {
    const tikwmCandidates: TikTokCandidate[] = [];
    const seenTikwm = new Set<string>();
    const addTikwm = (rawCandidate?: string | null, hint: 'video' | 'image' = 'video') => {
      if (!rawCandidate) return;
      const fullUrl = rawCandidate.startsWith('http')
        ? rawCandidate
        : rawCandidate.startsWith('//')
          ? `https:${rawCandidate}`
          : `https://www.tikwm.com${rawCandidate.startsWith('/') ? '' : '/'}${rawCandidate}`;
      if (seenTikwm.has(fullUrl)) return;
      seenTikwm.add(fullUrl);
      tikwmCandidates.push({ url: fullUrl, hint, userAgent: USER_AGENT });
    };

    const queryTikwm = async (urlForApi: string) => {
      return scheduleTikwmRequest(async () => {
        const params = new URLSearchParams();
        params.append('url', urlForApi);
        params.append('hd', '1');
        return fetchWithRetry('https://www.tikwm.com/api/', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            Accept: 'application/json',
            Referer: 'https://www.tikwm.com/',
            'User-Agent': USER_AGENT,
          },
          body: params,
          timeoutMs: 8500,
          retries: 0,
          signal,
        });
      }, signal);
    };

    type TikwmJson = {
      code?: number;
      msg?: string;
      data?: {
        id?: string;
        title?: string;
        play?: string;
        hdplay?: string;
        wmplay?: string;
        images?: string[];
        author?: { unique_id?: string; nickname?: string };
      };
    };

    const urlsToQuery = Array.from(
      new Set([target.canonicalUrl || target.resolvedUrl, rawUrl].filter(Boolean)),
    );

    let json: TikwmJson | null = null;
    for (const apiTargetUrl of urlsToQuery) {
      let resp = await queryTikwm(apiTargetUrl);
      let ct = (resp.headers.get('content-type') || '').toLowerCase();
      if (resp.ok && ct.includes('json')) {
        json = (await resp.json()) as TikwmJson;
      } else {
        await resp.body?.cancel().catch(() => {});
        json = null;
      }

      if (
        resp.status === 429 ||
        (json && json.code !== 0 && /limit|second|frequently/i.test(json.msg || ''))
      ) {
        resp = await queryTikwm(apiTargetUrl);
        ct = (resp.headers.get('content-type') || '').toLowerCase();
        if (resp.ok && ct.includes('json')) {
          json = (await resp.json()) as TikwmJson;
        } else {
          await resp.body?.cancel().catch(() => {});
          json = null;
        }
      }

      if (json?.code === 0 && json.data) {
        break;
      }
    }

    if (json?.code === 0 && json.data) {
      if (!discoveredItemId && json.data.id && /^\d{15,25}$/.test(json.data.id)) {
        discoveredItemId = json.data.id;
      }
      title = title || (json.data.title || '').slice(0, 80) || undefined;
      if (json.data.author?.unique_id) {
        author = `@${json.data.author.unique_id}`;
      }
      const isAudioOnlySlide =
        Array.isArray(json.data.images) &&
        json.data.images.length > 0 &&
        (target.kind === 'photo' || !json.data.play || /\.mp3(?:\?|$)/i.test(json.data.play));

      if (isAudioOnlySlide && json.data.images?.[0]) {
        addTikwm(json.data.images[0], 'image');
      } else {
        addTikwm(json.data.play, 'video');
        addTikwm(json.data.hdplay, 'video');
        addTikwm(json.data.wmplay, 'video');
        if (json.data.images?.[0]) {
          addTikwm(json.data.images[0], 'image');
        }
      }

      const done = await tryDownloadCandidates(tikwmCandidates);
      if (done) return done;
    } else if (json?.msg && !/limit|second|frequently/i.test(json.msg)) {
      errors.push(json.msg);
    }
  } catch {
    throwIfAborted(signal);
  }

  // Method 3: Direct TikTok HTML (__UNIVERSAL_DATA_FOR_REHYDRATION__ + regex) with captured cookies + Referer
  try {
    let cookieHeader = target.prefetchedCookies || '';
    let parsedHtml = target.prefetchedHtml
      ? extractFromTikTokHtml(target.prefetchedHtml)
      : { urls: [], title: undefined, author: undefined };

    if (parsedHtml.urls.length === 0) {
      const pageResp = await fetchWithRetry(target.canonicalUrl || target.resolvedUrl, {
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
        },
        redirect: 'follow',
        timeoutMs: 12000,
        retries: 1,
        signal,
      });
      const fetchedCookies = formatCookieHeader(pageResp);
      if (fetchedCookies) cookieHeader = fetchedCookies;
      if (pageResp.ok) {
        const html = await pageResp.text();
        parsedHtml = extractFromTikTokHtml(html);
      } else {
        await pageResp.body?.cancel().catch(() => {});
      }
    }

    title = title || parsedHtml.title;
    author = author || parsedHtml.author;
    if (parsedHtml.urls.length > 0) {
      const directHeaders: Record<string, string> = {
        Referer: 'https://www.tiktok.com/',
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      };
      const directCandidates: TikTokCandidate[] = parsedHtml.urls.map((item) => ({
        url: item.url,
        hint: item.hint,
        userAgent: USER_AGENT,
        extraHeaders: directHeaders,
      }));
      const done = await tryDownloadCandidates(directCandidates);
      if (done) return done;
    }
  } catch {
    throwIfAborted(signal);
  }

  // Method 4: Final watermarked/HD TikWM direct media fallback if itemId is known
  if (discoveredItemId && target.kind !== 'photo') {
    const done = await tryDownloadCandidates([
      {
        url: `https://www.tikwm.com/video/media/play/${discoveredItemId}.mp4`,
        hint: 'video',
        userAgent: USER_AGENT,
      },
      {
        url: `https://www.tikwm.com/video/media/wmplay/${discoveredItemId}.mp4`,
        hint: 'video',
        userAgent: USER_AGENT,
      },
      {
        url: `https://www.tikwm.com/video/media/hdplay/${discoveredItemId}.mp4`,
        hint: 'video',
        userAgent: USER_AGENT,
      },
    ]);
    if (done) return done;
  }

  const detail = errors.find((e) => !e.includes('404')) || errors[errors.length - 1];
  const lowerDetail = (detail || '').toLowerCase();
  const isGenericNetOrHtml =
    !detail ||
    lowerDetail.includes('html') ||
    lowerDetail.includes('fetch failed') ||
    lowerDetail.includes('network');
  throw new Error(
    !isGenericNetOrHtml
      ? `Não foi possível baixar este vídeo do TikTok (${detail}). Verifique se o vídeo é público e tente novamente.`
      : 'Não foi possível baixar este vídeo do TikTok. Verifique se o vídeo é público e se o link está correto.',
  );
}

export async function downloadFromSocialUrl(
  urlStr: string,
  signal?: AbortSignal,
): Promise<DownloadedSocialMedia> {
  const platform = detectSocialPlatform(urlStr);
  if (!platform) {
    throw new Error('Link não suportado. Cole um link público do TikTok, Instagram ou Twitter/X.');
  }
  if (platform === 'twitter') {
    return downloadFromTwitter(urlStr, signal);
  }
  if (platform === 'tiktok') {
    return downloadFromTikTok(urlStr, signal);
  }
  return downloadFromInstagram(urlStr, signal);
}
