import { describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import type { MessageInRow } from './db/messages-in.js';
import { formatMessages } from './formatter.js';
import { applyVoiceTranscripts, isAudioAttachment } from './voice-transcription.js';

function row(content: object): MessageInRow {
  return {
    id: 'm1',
    seq: 1,
    kind: 'chat-sdk',
    timestamp: '2026-11-27T02:00:00.000Z',
    status: 'pending',
    process_after: null,
    recurrence: null,
    tries: 0,
    trigger: 1,
    platform_id: null,
    channel_type: null,
    thread_id: null,
    content: JSON.stringify(content),
  };
}

function workspace(): string {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-'));
  fs.mkdirSync(path.join(ws, 'inbox/m1'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'inbox/m1/voice.ogg'), 'fake-audio');
  return ws;
}

const audioAtt = { type: 'audio', name: 'voice.ogg', mimeType: 'audio/ogg', localPath: 'inbox/m1/voice.ogg' };

describe('voice transcription', () => {
  it('detects audio attachments by type or mime', () => {
    expect(isAudioAttachment({ type: 'audio' })).toBe(true);
    expect(isAudioAttachment({ type: 'voice' })).toBe(true);
    expect(isAudioAttachment({ type: 'file', mimeType: 'audio/mpeg' })).toBe(true);
    expect(isAudioAttachment({ type: 'image', mimeType: 'image/png' })).toBe(false);
  });

  it('adds the transcript, renders it, and caches it', async () => {
    const ws = workspace();
    let calls = 0;
    const fake = async () => {
      calls++;
      return 'add milk & eggs';
    };
    const [out] = await applyVoiceTranscripts([row({ text: 'Voice message', attachments: [audioAtt] })], fake, ws);
    expect(JSON.parse(out.content).attachments[0].transcript).toBe('add milk & eggs');
    const prompt = formatMessages([out]);
    expect(prompt).toContain('<voice_transcript>add milk &amp; eggs</voice_transcript>');
    await applyVoiceTranscripts([row({ attachments: [audioAtt] })], fake, ws);
    expect(calls).toBe(1);
  });

  it('leaves non-audio rows untouched', async () => {
    const r = row({ text: 'hi', attachments: [{ type: 'image', localPath: 'inbox/m1/x.png' }] });
    const [out] = await applyVoiceTranscripts([r], async () => 'nope', workspace());
    expect(out).toBe(r);
  });

  it('records an error instead of throwing', async () => {
    const [out] = await applyVoiceTranscripts(
      [row({ attachments: [audioAtt] })],
      async () => {
        throw new Error('HTTP 500');
      },
      workspace(),
    );
    expect(JSON.parse(out.content).attachments[0].transcriptError).toBe('transcription failed');
    expect(formatMessages([out])).toContain('[voice transcript unavailable: transcription failed]');
  });

  it('refuses paths outside the workspace', async () => {
    const att = { ...audioAtt, localPath: '../../etc/passwd' };
    const [out] = await applyVoiceTranscripts([row({ attachments: [att] })], async () => 'x', workspace());
    expect(JSON.parse(out.content).attachments[0].transcriptError).toBe('audio file missing');
  });

  it('can be disabled', async () => {
    process.env.VOICE_TRANSCRIPTION = 'off';
    const r = row({ attachments: [audioAtt] });
    const [out] = await applyVoiceTranscripts([r], async () => 'x', workspace());
    delete process.env.VOICE_TRANSCRIPTION;
    expect(out).toBe(r);
  });
});
