import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { ConfigService } from '../src/services/config-service.js';
import { FileIndexer } from '../src/services/file-indexer.js';
import { TelegramService } from '../src/services/telegram-service.js';

describe('TelegramService multi-zone batching & revision isolation', () => {
  let tmpRoot: string;
  let sentMessages: string[];
  let service: TelegramService;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'foldersync-tele-'));
    sentMessages = [];

    const configService = new ConfigService(path.join(tmpRoot, 'config.json'));
    await configService.saveConfig({
      deviceName: 'quyhx',
      telegramBot: {
        enabled: true,
        botToken: 'test_token',
        chatId: '12345',
        lastUpdateId: 0,
      },
    });

    const mockFetch: typeof fetch = async (_input, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (typeof body.text === 'string') {
        sentMessages.push(body.text);
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: sentMessages.length } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    service = new TelegramService(configService, new FileIndexer(), {
      batchWindowMs: 20,
      pollIntervalMs: 60000,
      fetchImpl: mockFetch,
    });
  });

  afterEach(async () => {
    service.stop();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('does not leak high revision from default-zone into subsequent sync2 notifications', async () => {
    service.queueSyncNotification({
      deviceName: 'quyhx',
      revision: 71,
      zoneName: 'Vùng Mặc Định (Default)',
      uploadedPaths: ['a.txt'],
      deletedPaths: [],
      conflictPaths: [],
    });
    await service.flushNotification();

    service.queueSyncNotification({
      deviceName: 'quyhx',
      revision: 53,
      zoneName: 'sync2',
      uploadedPaths: ['めめ/1000049171.jpg'],
      deletedPaths: [],
      conflictPaths: [],
    });
    await service.flushNotification();

    expect(sentMessages).toHaveLength(2);
    expect(sentMessages[0]).toContain('[FolderSync Rev #71 | By: quyhx]');
    expect(sentMessages[0]).toContain('🌐 Vùng đồng bộ: Vùng Mặc Định (Default)');
    expect(sentMessages[1]).toContain('[FolderSync Rev #53 | By: quyhx]');
    expect(sentMessages[1]).toContain('🌐 Vùng đồng bộ: sync2');
  });

  it('flushes separate messages with exact per-zone revisions when multiple zones change in one window', async () => {
    service.queueSyncNotification({
      deviceName: 'quyhx',
      revision: 71,
      zoneName: 'default-zone',
      uploadedPaths: ['doc.md'],
      deletedPaths: [],
      conflictPaths: [],
    });
    service.queueSyncNotification({
      deviceName: 'quyhx',
      revision: 54,
      zoneName: 'sync2',
      uploadedPaths: [],
      deletedPaths: [],
      conflictPaths: [],
      downloadedPaths: ['めめ/1000049184.jpg'],
    });
    await service.flushNotification();

    expect(sentMessages).toHaveLength(2);
    expect(sentMessages[0]).toContain('[FolderSync Rev #71 | By: quyhx]');
    expect(sentMessages[1]).toContain('[FolderSync Synced #54 | On: quyhx]');
  });

  it('batches consecutive notifications for the same zone into a single message with latest revision', async () => {
    service.queueSyncNotification({
      deviceName: 'quyhx',
      revision: 53,
      zoneName: 'sync2',
      uploadedPaths: ['1.jpg'],
      deletedPaths: [],
      conflictPaths: [],
    });
    service.queueSyncNotification({
      deviceName: 'quyhx',
      revision: 54,
      zoneName: 'sync2',
      uploadedPaths: ['2.jpg'],
      deletedPaths: ['old.jpg'],
      conflictPaths: [],
    });
    await service.flushNotification();

    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toContain('[FolderSync Rev #54 | By: quyhx]');
    expect(sentMessages[0]).toContain('2 file (1.jpg, 2.jpg)');
    expect(sentMessages[0]).toContain('1 file (old.jpg)');
  });
});
