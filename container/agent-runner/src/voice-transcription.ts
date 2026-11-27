/**
 * Voice-message transcription (local addition, marclaw).
 *
 * Before a batch of inbound messages is formatted for the provider, every
 * audio attachment the host staged into the session inbox (`localPath`) is
 * sent to Venice's OpenAI-compatible `/audio/transcriptions` endpoint and the
 * text is attached to the attachment as `transcript`. The formatter renders it
 * inside the `<message>` so every provider (claude, opencode, …) sees the
 * words, not just a file path.
 *
 * No API key lives here or in the container env: the request goes through the
 * OneCLI gateway (HTTPS_PROXY), which injects the Venice credential for
 * `api.venice.ai`. Failures never block the message — the agent gets a
 * `transcriptError` note instead and can still open the file.
 *
 * Env knobs (optional, from container env):
 *   VOICE_TRANSCRIPTION=off            disable
 *   VOICE_TRANSCRIPTION_MODEL=<id>     default openai/whisper-large-v3
 *   VOICE_TRANSCRIPTION_URL=<url>      default Venice endpoint
 */
import fs from 'fs';
import path from 'path';

import type { MessageInRow } from './db/messages-in.js';

const DEFAULT_URL = 'https://api.venice.ai/api/v1/audio/transcriptions';
const DEFAULT_MODEL = 'openai/whisper-large-v3';
const WORKSPACE = '/workspace';
const MAX_BYTES = 25 * 1024 * 1024;
const TIMEOUT_MS = 120_000;

function log(msg: string): void {
  console.error(`[voice] ${msg}`);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function isAudioAttachment(att: any): boolean {
  if (!att || typeof att !== 'object') return false;
  if (att.type === 'audio' || att.type === 'voice') return true;
  const mime = typeof att.mimeType === 'string' ? att.mimeType : typeof att.mimetype === 'string' ? att.mimetype : '';
  return mime.toLowerCase().startsWith('audio/');
}

export type Transcriber = (file: string, mimeType: string | undefined) => Promise<string>;

export const veniceTranscriber: Transcriber = async (file, mimeType) => {
  const url = process.env.VOICE_TRANSCRIPTION_URL || DEFAULT_URL;
  const model = process.env.VOICE_TRANSCRIPTION_MODEL || DEFAULT_MODEL;
  const buf = fs.readFileSync(file);
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: mimeType || 'application/octet-stream' }), path.basename(file));
  fd.append('model', model);
  fd.append('response_format', 'json');
  const res = await fetch(url, { method: 'POST', body: fd, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`);
  const text = (JSON.parse(body) as { text?: unknown }).text;
  if (typeof text !== 'string') throw new Error('response has no text');
  return text.trim();
};

function resolveInWorkspace(localPath: string, workspace: string): string | null {
  const resolved = path.resolve(workspace, localPath);
  const rel = path.relative(workspace, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return resolved;
}

/**
 * Return the messages with `transcript` / `transcriptError` set on each audio
 * attachment. Rows without audio are returned unchanged (same object).
 * Transcripts are cached next to the audio file (`<file>.transcript.txt`) so a
 * retried batch doesn't pay twice.
 */
export async function applyVoiceTranscripts(
  messages: MessageInRow[],
  transcribe: Transcriber = veniceTranscriber,
  workspace: string = WORKSPACE,
): Promise<MessageInRow[]> {
  if ((process.env.VOICE_TRANSCRIPTION || '').toLowerCase() === 'off') return messages;

  return Promise.all(
    messages.map(async (msg) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let content: any;
      try {
        content = JSON.parse(msg.content);
      } catch {
        return msg;
      }
      const atts = content?.attachments;
      if (!Array.isArray(atts) || !atts.some(isAudioAttachment)) return msg;

      await Promise.all(
        atts.filter(isAudioAttachment).map(async (att) => {
          if (typeof att.transcript === 'string') return;
          if (typeof att.localPath !== 'string') {
            att.transcriptError = 'audio was not downloaded';
            return;
          }
          const file = resolveInWorkspace(att.localPath, workspace);
          if (!file || !fs.existsSync(file)) {
            att.transcriptError = 'audio file missing';
            return;
          }
          const cache = `${file}.transcript.txt`;
          try {
            if (fs.existsSync(cache)) {
              att.transcript = fs.readFileSync(cache, 'utf8');
              return;
            }
          } catch {
            /* fall through to transcribe */
          }
          const size = fs.statSync(file).size;
          if (size > MAX_BYTES) {
            att.transcriptError = `audio too large to transcribe (${Math.round(size / 1048576)} MB)`;
            return;
          }
          const t0 = Date.now();
          try {
            att.transcript = await transcribe(file, att.mimeType);
            log(`Transcribed ${path.basename(file)} (${size} B) in ${Date.now() - t0} ms`);
            try {
              fs.writeFileSync(cache, att.transcript, { flag: 'wx' });
            } catch {
              /* cache is best-effort */
            }
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            log(`Transcription failed for ${path.basename(file)}: ${reason}`);
            att.transcriptError = 'transcription failed';
          }
        }),
      );
      return { ...msg, content: JSON.stringify(content) };
    }),
  );
}
