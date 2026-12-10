import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as config from '../src/config.js';

describe('config', () => {
  it('holds the spec values', () => {
    expect(config.DEFAULT_API_BASE).toBe('https://api.collab.sunwai.com');
    expect(config.WATCH_INTERVAL_SEC).toBe(30);
    expect(config.WATCH_MAX_PARALLEL).toBe(1);
    expect(config.WATCH_RUN_TIMEOUT_MIN).toBe(30);
    expect(config.FILE_NAME_MAX).toBe(100);
    expect(config.TEXT_MAX_BYTES).toBe(2_097_152);
    expect(config.MEDIA_MAX_BYTES).toBe(52_428_800);
    expect(config.INLINE_MAX_BYTES).toBe(3_145_728);
  });

  it('FILE_TYPES is the spec table (package 2 §4.1), in order', () => {
    expect(config.FILE_TYPES).toEqual({
      '.txt': { contentType: 'text/plain', kind: 'TEXT' },
      '.md': { contentType: 'text/markdown', kind: 'TEXT' },
      '.markdown': { contentType: 'text/markdown', kind: 'TEXT' },
      '.png': { contentType: 'image/png', kind: 'IMAGE' },
      '.jpg': { contentType: 'image/jpeg', kind: 'IMAGE' },
      '.jpeg': { contentType: 'image/jpeg', kind: 'IMAGE' },
      '.gif': { contentType: 'image/gif', kind: 'IMAGE' },
      '.webp': { contentType: 'image/webp', kind: 'IMAGE' },
      '.mp4': { contentType: 'video/mp4', kind: 'VIDEO' },
      '.webm': { contentType: 'video/webm', kind: 'VIDEO' },
      '.mov': { contentType: 'video/quicktime', kind: 'VIDEO' },
      '.pdf': { contentType: 'application/pdf', kind: 'PDF' },
    });
    expect(config.UPLOAD_EXTENSIONS).toEqual([
      '.txt',
      '.md',
      '.markdown',
      '.png',
      '.jpg',
      '.jpeg',
      '.gif',
      '.webp',
      '.mp4',
      '.webm',
      '.mov',
      '.pdf',
    ]);
    expect(config).not.toHaveProperty('UPLOAD_TYPES');
    expect(config).not.toHaveProperty('FILE_MAX_BYTES');
  });

  it('maxBytesFor and kindOf follow the root contract', () => {
    expect(config.maxBytesFor('TEXT')).toBe(2_097_152);
    for (const k of ['IMAGE', 'VIDEO', 'PDF'] as const) {
      expect(config.maxBytesFor(k)).toBe(52_428_800);
    }
    expect(config.kindOf('video/quicktime')).toBe('VIDEO');
    expect(config.kindOf('image/webp')).toBe('IMAGE');
    expect(config.kindOf('text/markdown')).toBe('TEXT');
    expect(config.kindOf('application/pdf')).toBe('PDF');
    expect(config.kindOf('image/svg+xml')).toBeNull();
  });

  it('watch files live in ~/.collab', () => {
    expect(config.watchConfigPath()).toBe(join(homedir(), '.collab', 'watch.json'));
    expect(config.watchStatePath()).toBe(join(homedir(), '.collab', 'watch-state.json'));
  });
});
