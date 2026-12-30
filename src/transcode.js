import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { delimiter } from 'node:path';
import { Readable } from 'node:stream';
import { HttpError } from './upstream.js';

const ffmpegName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';

function lookupFfmpeg() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!dir) continue;
    const candidate = `${dir.replace(/[\\/]$/, '')}/${ffmpegName}`;
    try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* next PATH entry */ }
  }
  return null;
}

export function ffmpegPath() {
  const path = lookupFfmpeg();
  if (!path) throw new HttpError(502, 'Install ffmpeg and restart the bridge to play torrent streams in Proxy mode');
  return path;
}

export function asNodeReadable(stream) {
  if (!stream) throw new HttpError(502, 'Torrent file stream is unavailable');
  if (typeof stream.pipe === 'function' && typeof stream.on === 'function') return stream;
  return Readable.from(stream);
}

export function transcodeToMpegTs(inputUrl, signal) {
  const ffmpeg = spawn(ffmpegPath(), [
    '-hide_banner', '-loglevel', 'error', '-fflags', '+genpts',
    '-i', inputUrl,
    '-map', '0:v:0?', '-map', '0:a:0?',
    '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ac', '2', '-b:a', '128k',
    '-f', 'mpegts', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  const stop = () => { if (!ffmpeg.killed) ffmpeg.kill('SIGKILL'); };
  signal?.addEventListener('abort', stop, { once: true });
  ffmpeg.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-800); });
  ffmpeg.on('close', () => signal?.removeEventListener('abort', stop));
  ffmpeg.stdout.on('close', stop);
  ffmpeg.stdout.ffmpegStderr = () => stderr.trim();
  return ffmpeg.stdout;
}

export async function firstChunk(stream, signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const iterator = stream[Symbol.asyncIterator]();
  try {
    const first = await Promise.race([
      iterator.next(),
      new Promise((_, reject) => combined.addEventListener('abort', () => reject(new HttpError(502, 'Torrent transcode timed out')), { once: true })),
    ]);
    if (first.done || !first.value?.length) {
      const detail = stream.ffmpegStderr?.() || '';
      if (detail) console.error(`Torrent transcode failed: ${detail}`);
      throw new HttpError(502, detail ? `Torrent transcode produced no media (${detail})` : 'Torrent transcode produced no media');
    }
    return { first: first.value, rest: iterator };
  } catch (error) {
    stream.destroy();
    await iterator.return?.();
    throw error instanceof HttpError ? error : new HttpError(502, 'Torrent transcode failed');
  }
}
