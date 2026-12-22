import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import type http from 'node:http';
import { ConfigService } from '../src/services/config-service.js';
import { FolderService } from '../src/services/folder-service.js';
import { FileIndexer } from '../src/services/file-indexer.js';
import { FolderWatcher } from '../src/services/folder-watcher.js';
import { InMemoryCloudProvider } from '../src/services/cloud-storage.js';
import { TelegramService } from '../src/services/telegram-service.js';
import { SyncCoordinator } from '../src/services/sync-coordinator.js';
import { createAgentHttpServer } from '../src/server.js';

interface TestNode {
  name: string;
  syncDir: string;
  configService: ConfigService;
  folderService: FolderService;
  fileIndexer: FileIndexer;
  folderWatcher: FolderWatcher;
  telegramService: TelegramService;
  coordinator: SyncCoordinator;
}

describe('Phase 4: Multi-Device SyncCoordinator (list-file.md + Cloud + Telegram Trigger)', () => {
  let tmpRoot: string;
  let sharedCloud: InMemoryCloudProvider;
  let telegramMessages: Array<{ text: string; updateId: number }>;
  let nextUpdateId: number;
  let nodeA: TestNode;
  let nodeB: TestNode;

  async function createNode(
    name: string,
    subDirName: string,
    mockFetch: typeof fetch,
    watcherDebounceMs = 2000,
  ): Promise<TestNode> {
    const nodeRoot = path.join(tmpRoot, subDirName);
    const syncDir = path.join(nodeRoot, 'sync-folder');
    await fs.mkdir(syncDir, { recursive: true });

    const configService = new ConfigService(path.join(nodeRoot, 'config.json'));
    await configService.saveConfig({
      deviceName: name,
      syncFolderPath: syncDir,
      telegramBot: {
        enabled: true,
        botToken: 'test_bot_token',
        chatId: '999888',
        lastUpdateId: 0,
      },
    });

    const folderService = new FolderService(configService);
    const fileIndexer = new FileIndexer();
    const folderWatcher = new FolderWatcher(configService, folderService, fileIndexer, {
      debounceMs: watcherDebounceMs, // Keep manual control in deterministic sync tests unless testing live watcher
      lockHoldMs: 500,
    });
    const telegramService = new TelegramService(configService, fileIndexer, {
      batchWindowMs: 20,
      pollIntervalMs: 60000,
      fetchImpl: mockFetch,
    });
    const coordinator = new SyncCoordinator(
      configService,
      folderService,
      fileIndexer,
      folderWatcher,
      sharedCloud,
      telegramService,
    );

    return {
      name,
      syncDir,
      configService,
      folderService,
      fileIndexer,
      folderWatcher,
      telegramService,
      coordinator,
    };
  }

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'foldersync-phase4-'));
    sharedCloud = new InMemoryCloudProvider();
    telegramMessages = [];
    nextUpdateId = 1;

    // Mock Telegram Bot HTTP API (sendMessage & getUpdates) shared across nodes
    const mockTelegramFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/sendMessage')) {
        const body = JSON.parse(String(init?.body || '{}')) as { text: string };
        telegramMessages.push({
          updateId: nextUpdateId++,
          text: body.text,
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }

      if (url.includes('/getUpdates')) {
        const parsedUrl = new URL(url);
        const offset = Number(parsedUrl.searchParams.get('offset') || '0');
        const updates = telegramMessages
          .filter((m) => m.updateId >= offset)
          .map((m) => ({
            update_id: m.updateId,
            message: {
              chat: { id: '999888' },
              text: m.text,
            },
          }));
        return new Response(JSON.stringify({ ok: true, result: updates }), { status: 200 });
      }

      return new Response('Not found', { status: 404 });
    };

    nodeA = await createNode('Linux-PC', 'node-a', mockTelegramFetch);
    nodeB = await createNode('Windows-PC', 'node-b', mockTelegramFetch);
  });

  afterEach(async () => {
    nodeA.telegramService.stop();
    nodeB.telegramService.stop();
    nodeA.coordinator.dispose();
    nodeB.coordinator.dispose();
    await nodeA.folderWatcher.stop();
    await nodeB.folderWatcher.stop();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('syncs new files, edits, and deletions (DELETED tombstone) across two devices via list-file.md', async () => {
    // 1. Node A creates 2 files (including nested directory)
    await fs.mkdir(path.join(nodeA.syncDir, 'notes'), { recursive: true });
    await fs.writeFile(path.join(nodeA.syncDir, 'hello.txt'), 'Hello v1 from Linux', 'utf-8');
    await fs.writeFile(path.join(nodeA.syncDir, 'notes', 'todo.md'), '- Buy milk', 'utf-8');

    const sumA1 = await nodeA.coordinator.syncNow('TEST_INIT');
    expect(sumA1?.uploadedCount).toBe(2);
    expect(sumA1?.revision).toBe(1);

    // 2. Node B checks list-file.md and downloads the 2 missing files
    const sumB1 = await nodeB.coordinator.syncNow('TEST_PULL');
    expect(sumB1?.downloadedCount).toBe(2);
    expect(sumB1?.uploadedCount).toBe(0);

    expect(await fs.readFile(path.join(nodeB.syncDir, 'hello.txt'), 'utf-8')).toBe(
      'Hello v1 from Linux',
    );
    expect(await fs.readFile(path.join(nodeB.syncDir, 'notes', 'todo.md'), 'utf-8')).toBe(
      '- Buy milk',
    );

    // 3. Node B modifies hello.txt and deletes notes/todo.md
    const newerDate = new Date(Date.now() + 5000);
    await fs.writeFile(path.join(nodeB.syncDir, 'hello.txt'), 'Hello v2 from Windows', 'utf-8');
    await fs.utimes(path.join(nodeB.syncDir, 'hello.txt'), newerDate, newerDate);
    await fs.unlink(path.join(nodeB.syncDir, 'notes', 'todo.md'));

    const sumB2 = await nodeB.coordinator.syncNow('TEST_EDIT_AND_DELETE');
    expect(sumB2?.uploadedCount).toBe(1);
    expect(sumB2?.markedDeletedRemotelyCount).toBe(1);

    // 4. Node A syncs -> receives updated hello.txt and deletes notes/todo.md locally
    const sumA2 = await nodeA.coordinator.syncNow('TEST_PULL_UPDATES');
    expect(sumA2?.downloadedCount).toBe(1);
    expect(sumA2?.deletedLocallyCount).toBe(1);

    expect(await fs.readFile(path.join(nodeA.syncDir, 'hello.txt'), 'utf-8')).toBe(
      'Hello v2 from Windows',
    );
    await expect(fs.stat(path.join(nodeA.syncDir, 'notes', 'todo.md'))).rejects.toThrow();

    // 5. Verify that once all knownDevices (Linux-PC & Windows-PC) have deleted notes/todo.md,
    // the DELETED row is completely garbage-collected from list-file.md!
    const remoteDocAfterDelete = await sharedCloud.readRemoteListFile();
    expect(
      remoteDocAfterDelete?.entries.find((e) => e.relativePath === 'notes/todo.md'),
    ).toBeUndefined();
  });

  it('resolves simultaneous edits safely by keeping newest file and saving .conflict-<device> backup', async () => {
    // Establish shared baseline on both Node A and Node B
    await fs.writeFile(path.join(nodeA.syncDir, 'shared.txt'), 'Base Content', 'utf-8');
    await nodeA.coordinator.syncNow('BASE');
    await nodeB.coordinator.syncNow('BASE_PULL');

    // Now BOTH Node A and Node B edit shared.txt independently while offline!
    const tOlder = new Date('2026-11-10T10:00:00.000Z');
    const tNewer = new Date('2026-11-10T11:00:00.000Z');

    await fs.writeFile(path.join(nodeA.syncDir, 'shared.txt'), 'Linux Older Edit', 'utf-8');
    await fs.utimes(path.join(nodeA.syncDir, 'shared.txt'), tOlder, tOlder);

    await fs.writeFile(path.join(nodeB.syncDir, 'shared.txt'), 'Windows Newer Edit', 'utf-8');
    await fs.utimes(path.join(nodeB.syncDir, 'shared.txt'), tNewer, tNewer);

    // Node A syncs first (pushes Linux Older Edit)
    await nodeA.coordinator.syncNow('A_PUSH');

    // Node B syncs next -> detects 3-way conflict! Windows Newer Edit wins, Linux Older Edit saved as .conflict-Linux-PC
    const conflictSummary = await nodeB.coordinator.syncNow('B_CONFLICT_SYNC');
    expect(conflictSummary?.conflictsCount).toBe(1);

    // Node A syncs once more so both machines converge to the exact same state
    await nodeA.coordinator.syncNow('A_CONVERGE');

    // Verify both Node A and Node B have the winning main file AND the conflict backup!
    expect(await fs.readFile(path.join(nodeA.syncDir, 'shared.txt'), 'utf-8')).toBe(
      'Windows Newer Edit',
    );
    expect(await fs.readFile(path.join(nodeB.syncDir, 'shared.txt'), 'utf-8')).toBe(
      'Windows Newer Edit',
    );

    expect(
      await fs.readFile(path.join(nodeA.syncDir, 'shared.conflict-Linux-PC.txt'), 'utf-8'),
    ).toBe('Linux Older Edit');
    expect(
      await fs.readFile(path.join(nodeB.syncDir, 'shared.conflict-Linux-PC.txt'), 'utf-8'),
    ).toBe('Linux Older Edit');
  });

  it('automatically triggers sync on Node B when Node A broadcasts an update via Telegram Bot', async () => {
    await fs.writeFile(path.join(nodeA.syncDir, 'tele-triggered.txt'), 'Triggered via Telegram!', 'utf-8');
    await nodeA.coordinator.syncNow('A_UPLOAD');
    await nodeA.telegramService.flushNotification();

    expect(telegramMessages.length).toBeGreaterThanOrEqual(1);
    expect(telegramMessages[0].text).toContain('[FolderSync Rev #');

    // Node B polls Telegram updates -> detects new revision from Linux-PC -> triggers sync automatically!
    const syncDonePromise = new Promise<void>((resolve) => {
      nodeB.coordinator.once('syncCompleted', () => resolve());
    });

    await nodeB.telegramService.pollOnce();
    await syncDonePromise;

    const syncedContent = await fs.readFile(
      path.join(nodeB.syncDir, 'tele-triggered.txt'),
      'utf-8',
    );
    expect(syncedContent).toBe('Triggered via Telegram!');
  });

  it('acts as an Ephemeral Relay: auto-purges files from Google Drive once all devices sync, and re-uploads on demand for new devices', async () => {
    // 1. Node A creates a file and syncs -> temporarily stored on cloud relay
    await fs.writeFile(path.join(nodeA.syncDir, 'relay-doc.txt'), 'Ephemeral relay data', 'utf-8');
    await nodeA.coordinator.syncNow('A_INITIAL_UPLOAD');
    expect(sharedCloud.getStoredFileCount()).toBe(1);

    // 2. Node B syncs and downloads the file -> both knownDevices (Linux-PC & Windows-PC) now have the file!
    // The physical file must be automatically purged from Google Drive (0 files stored in cloud)!
    await nodeB.coordinator.syncNow('B_DOWNLOAD_AND_PURGE');
    expect(await fs.readFile(path.join(nodeB.syncDir, 'relay-doc.txt'), 'utf-8')).toBe(
      'Ephemeral relay data',
    );
    expect(sharedCloud.getStoredFileCount()).toBe(0);

    const remoteDocAfterPurge = await sharedCloud.readRemoteListFile();
    expect(remoteDocAfterPurge?.entries[0].driveFileId).toBe('-');
    expect(remoteDocAfterPurge?.entries[0].syncedDevices).toEqual(['Linux-PC', 'Windows-PC']);

    // 3. A brand-new 3rd device (Node C) joins later when Google Drive has 0 files stored
    const nodeC = await createNode('Android-Phone', 'node-c', async () => {
      return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
    });

    try {
      // First sync on Node C notices driveFileId === '-' and requests re-upload (@NEED_UPLOAD)
      await nodeC.coordinator.syncNow('C_REQUEST_REUPLOAD');
      const docWithRequest = await sharedCloud.readRemoteListFile();
      expect(docWithRequest?.entries[0].requestUpload).toBe(true);

      // Node A syncs -> sees requestUpload, pushes file back to relay temporarily (1 file in cloud)
      await nodeA.coordinator.syncNow('A_FULFILL_REUPLOAD');
      expect(sharedCloud.getStoredFileCount()).toBe(1);

      // Node C syncs -> downloads the file and automatically purges the relay back to 0 files!
      await nodeC.coordinator.syncNow('C_DOWNLOAD_AND_PURGE');
      expect(await fs.readFile(path.join(nodeC.syncDir, 'relay-doc.txt'), 'utf-8')).toBe(
        'Ephemeral relay data',
      );
      expect(sharedCloud.getStoredFileCount()).toBe(0);
    } finally {
      nodeC.telegramService.stop();
      nodeC.coordinator.dispose();
      await nodeC.folderWatcher.stop();
    }
  });

  it('supports Multi-Zone Sync Network: isolates files per zone and purges relay per zone membership', async () => {
    const workDirA = path.join(tmpRoot, 'zone-work-a');
    const workDirB = path.join(tmpRoot, 'zone-work-b');
    await fs.mkdir(workDirA, { recursive: true });
    await fs.mkdir(workDirB, { recursive: true });

    // 1. Node A creates a new zone "Work Docs" and puts a file in it
    await fs.writeFile(path.join(workDirA, 'architecture.md'), '# Zone Work Only', 'utf-8');
    const createdZone = await nodeA.coordinator.createZone({
      zoneName: 'Work Docs',
      description: 'Chỉ đồng bộ giữa Linux và Windows',
      localFolderPath: workDirA,
    });
    expect(createdZone.zoneId).toBe('zone-work-docs');
    expect(createdZone.joined).toBe(true);
    expect(sharedCloud.getStoredFileCount('zone-work-docs')).toBe(1);

    // Ensure default-zone preserved its original localFolderPath (regression check)
    const cfgAfterCreate = await nodeA.configService.loadConfig();
    const defaultZoneA = cfgAfterCreate.zones?.find((z) => z.zoneId === 'default-zone');
    expect(defaultZoneA?.localFolderPath).toBe(nodeA.syncDir);

    // Ensure binding a new zone to a folder already used by another zone is rejected
    await expect(
      nodeA.coordinator.createZone({
        zoneName: 'Duplicate Folder Zone',
        localFolderPath: workDirA,
      }),
    ).rejects.toThrow(/đang được sử dụng bởi vùng/);

    // 2. Node C (Android-Phone) is only in default-zone and does NOT join zone-work-docs
    const nodeC = await createNode('Android-Phone', 'node-c-zone', async () => {
      return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
    });

    try {
      const discoveredOnC = await nodeC.coordinator.discoverZones();
      const workZoneOnC = discoveredOnC.find((z) => z.zoneId === 'zone-work-docs');
      expect(workZoneOnC).toBeDefined();
      expect(workZoneOnC?.joined).toBe(false);

      // Node C syncs its default zone -> must NOT download architecture.md from zone-work-docs!
      await nodeC.coordinator.syncNow('C_DEFAULT_SYNC');
      await expect(fs.stat(path.join(nodeC.syncDir, 'architecture.md'))).rejects.toThrow();

      // 3. Node B (Windows-PC) discovers and joins "zone-work-docs"
      const joinedOnB = await nodeB.coordinator.joinZone({
        zoneId: 'zone-work-docs',
        localFolderPath: workDirB,
      });
      expect(joinedOnB.joined).toBe(true);
      expect(await fs.readFile(path.join(workDirB, 'architecture.md'), 'utf-8')).toBe(
        '# Zone Work Only',
      );

      // Because both members of zone-work-docs (Linux-PC & Windows-PC) have synced,
      // the temporary file in zone-work-docs is immediately purged from Drive without waiting for Android-Phone!
      expect(sharedCloud.getStoredFileCount('zone-work-docs')).toBe(0);

      // 4. Node B leaves zone-work-docs -> removed from memberDevices & knownDevices
      await nodeB.coordinator.leaveZone('zone-work-docs');
      const remoteWorkDoc = await sharedCloud.readRemoteListFile('zone-work-docs');
      expect(remoteWorkDoc?.knownDevices).toEqual(['Linux-PC']);
    } finally {
      nodeC.telegramService.stop();
      nodeC.coordinator.dispose();
      await nodeC.folderWatcher.stop();
    }
  });

  it('performs true 2-way multi-zone background sync (multi-zone FolderWatcher + pollRemoteChangesOnce) without Telegram', async () => {
    const noOpFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });

    const bgNodeA = await createNode('Desk-Linux', 'bg-node-a', noOpFetch, 80);
    const bgNodeB = await createNode('Desk-Windows', 'bg-node-b', noOpFetch, 80);

    try {
      // Completely disable Telegram on both nodes to prove background sync works independently
      await bgNodeA.configService.saveConfig({
        telegramBot: { enabled: false, botToken: '', chatId: '' },
      });
      await bgNodeB.configService.saveConfig({
        telegramBot: { enabled: false, botToken: '', chatId: '' },
      });

      const alphaDirA = path.join(tmpRoot, 'alpha-zone-a');
      const alphaDirB = path.join(tmpRoot, 'alpha-zone-b');
      await fs.mkdir(alphaDirA, { recursive: true });
      await fs.mkdir(alphaDirB, { recursive: true });

      // Establish baseline in default-zone on both nodes
      await bgNodeA.coordinator.syncNow('INIT_DEFAULT_A');
      await bgNodeB.coordinator.syncNow('INIT_DEFAULT_B');

      // Node A creates a secondary zone "Project Alpha", and Node B joins it
      await bgNodeA.coordinator.createZone({
        zoneName: 'Project Alpha',
        localFolderPath: alphaDirA,
      });
      await bgNodeB.coordinator.joinZone({
        zoneId: 'zone-project-alpha',
        localFolderPath: alphaDirB,
      });

      // Switch Node A's active zone back to default-zone so "zone-project-alpha" is a NON-ACTIVE extra watched zone!
      await bgNodeA.coordinator.activateZone('default-zone');
      await bgNodeA.folderWatcher.start();

      // Write a file inside the NON-ACTIVE secondary zone on Node A -> extraZoneWatchers must auto-detect & push to Cloud!
      const autoPushDone = new Promise<void>((resolve) => {
        bgNodeA.coordinator.once('syncCompleted', () => resolve());
      });
      await fs.writeFile(
        path.join(alphaDirA, 'auto-bg.txt'),
        'Pushed from extraZoneWatcher!',
        'utf-8',
      );
      await autoPushDone;

      expect(sharedCloud.getStoredFileCount('zone-project-alpha')).toBe(1);

      // Node B runs pollRemoteChangesOnce() (simulating the 15s background timer, zero Telegram) ->
      // automatically pulls auto-bg.txt into alphaDirB AND purges the temporary Drive relay!
      const triggered = await bgNodeB.coordinator.pollRemoteChangesOnce();
      expect(triggered).toBe(true);
      expect(await fs.readFile(path.join(alphaDirB, 'auto-bg.txt'), 'utf-8')).toBe(
        'Pushed from extraZoneWatcher!',
      );
      expect(sharedCloud.getStoredFileCount('zone-project-alpha')).toBe(0);

      // Polling again when everything is up-to-date should be a clean no-op
      const secondPoll = await bgNodeB.coordinator.pollRemoteChangesOnce();
      expect(secondPoll).toBe(false);
    } finally {
      bgNodeA.telegramService.stop();
      bgNodeB.telegramService.stop();
      bgNodeA.coordinator.dispose();
      bgNodeB.coordinator.dispose();
      await bgNodeA.folderWatcher.stop();
      await bgNodeB.folderWatcher.stop();
    }
  });

  it('pairs Telegram in 1-Click via Deep-Link (/start pair_xxxx) and supports Chat/Group auto-discovery picker', async () => {
    const sentMessages: Array<{ chat_id: string; text: string }> = [];
    let pendingUpdates: Array<Record<string, unknown>> = [];

    const mockPairFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/getMe')) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: { username: 'foldersync_notify_bot', first_name: 'FolderSync Bot' },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/getUpdates')) {
        return new Response(JSON.stringify({ ok: true, result: pendingUpdates }), { status: 200 });
      }
      if (url.includes('/sendMessage')) {
        const body = JSON.parse(String(init?.body || '{}')) as { chat_id: string; text: string };
        sentMessages.push(body);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    };

    const pairConfigSvc = new ConfigService(path.join(tmpRoot, 'pair-node', 'config.json'));
    await pairConfigSvc.saveConfig({
      deviceName: 'Arch-Linux',
      syncFolderPath: nodeA.syncDir,
      telegramBot: {
        enabled: false,
        botToken: '',
        chatId: '',
      },
    });
    const pairTeleSvc = new TelegramService(pairConfigSvc, new FileIndexer(), {
      fetchImpl: mockPairFetch,
    });

    // 1. User clicks "Liên kết Cá nhân 1-Chạm"
    const session = await pairTeleSvc.startPairingSession('123456:PAIR_BOT_TOKEN');
    expect(session.botUsername).toBe('foldersync_notify_bot');
    expect(session.deepLinkUrl).toBe(
      `https://t.me/foldersync_notify_bot?start=${session.pairCode}`,
    );
    expect(session.groupInviteUrl).toBe(
      `https://t.me/foldersync_notify_bot?startgroup=${session.pairCode}`,
    );

    // 2. User presses [ START ] in Telegram app (plus bot is also in a family group)
    pendingUpdates = [
      {
        update_id: 101,
        message: {
          chat: { id: 778899, type: 'private', first_name: 'Ck', username: 'ck_dev' },
          text: `/start ${session.pairCode}`,
        },
      },
      {
        update_id: 102,
        message: {
          chat: { id: -100556677, type: 'supergroup', title: 'Nhóm Đồng Bộ Gia Đình' },
          text: 'hello bot',
        },
      },
    ];

    let pairedEventChatId = '';
    pairTeleSvc.once('telegramPaired', (evt: { chat: { chatId: string } }) => {
      pairedEventChatId = evt.chat.chatId;
    });

    // Background pollOnce() automatically completes pairing without user typing any Chat ID!
    await pairTeleSvc.pollOnce();

    expect(pairedEventChatId).toBe('778899');
    const pairedCfg = await pairConfigSvc.loadConfig();
    expect(pairedCfg.telegramBot.enabled).toBe(true);
    expect(pairedCfg.telegramBot.chatId).toBe('778899');
    expect(pairedCfg.telegramBot.chatTitle).toBe('Ck (@ck_dev)');
    expect(pairedCfg.telegramBot.botUsername).toBe('foldersync_notify_bot');
    expect(sentMessages.some((m) => m.chat_id === '778899')).toBe(true);

    // 3. User opens Dropdown Picker to switch to the discovered group without typing ID
    const discovered = await pairTeleSvc.discoverRecentChats();
    expect(discovered.chats.map((c) => c.chatId)).toContain('-100556677');

    await pairTeleSvc.selectChat('-100556677', 'Nhóm Đồng Bộ Gia Đình');
    const groupCfg = await pairConfigSvc.loadConfig();
    expect(groupCfg.telegramBot.chatId).toBe('-100556677');
    expect(groupCfg.telegramBot.chatTitle).toBe('Nhóm Đồng Bộ Gia Đình');
    expect(sentMessages.some((m) => m.chat_id === '-100556677')).toBe(true);
  });

  it('auto-enables legacy saved Telegram channel, sends 2-way notifications (upload + download) without ping-pong loop, and logs TELEGRAM_SENT / TELEGRAM_ERROR', async () => {
    // 1. Legacy config on disk: has botToken + chatId, enabled: false, no pausedByUser
    const legacyConfigFile = path.join(tmpRoot, 'legacy-tele', 'config.json');
    await fs.mkdir(path.dirname(legacyConfigFile), { recursive: true });
    await fs.writeFile(
      legacyConfigFile,
      JSON.stringify(
        {
          deviceId: 'legacy-pc-1',
          deviceName: 'Legacy-PC',
          syncFolderPath: nodeA.syncDir,
          telegramBot: {
            enabled: false,
            botToken: '999888:MOCK_LEGACY_TOKEN',
            chatId: '11223344',
          },
        },
        null,
        2,
      ),
      'utf-8',
    );

    const legacyCfgSvc = new ConfigService(legacyConfigFile);
    const loadedLegacy = await legacyCfgSvc.loadConfig();
    expect(loadedLegacy.telegramBot.enabled).toBe(true);

    // Explicitly pausing via saveConfig sets pausedByUser: true and stays disabled on reload
    await legacyCfgSvc.saveConfig({ telegramBot: { enabled: false } });
    const pausedReloaded = await legacyCfgSvc.loadConfig();
    expect(pausedReloaded.telegramBot.enabled).toBe(false);
    expect(pausedReloaded.telegramBot.pausedByUser).toBe(true);

    // Re-enabling clears pausedByUser
    await legacyCfgSvc.saveConfig({ telegramBot: { enabled: true } });
    const reenabled = await legacyCfgSvc.loadConfig();
    expect(reenabled.telegramBot.enabled).toBe(true);
    expect(reenabled.telegramBot.pausedByUser).toBe(false);

    // 2. Verify 2-way notifications (outbound push on Node A + inbound download on Node B) & activity logs
    telegramMessages.length = 0;
    await fs.writeFile(path.join(nodeA.syncDir, 'bidirectional.txt'), 'Hello 2-way Tele!', 'utf-8');
    await nodeA.coordinator.syncNow('A_PUSH_2WAY');
    await nodeA.telegramService.flushNotification();

    expect(telegramMessages.length).toBe(1);
    expect(telegramMessages[0].text).toContain('🔄 [FolderSync Rev #');
    expect(telegramMessages[0].text).toContain('🌐 Vùng đồng bộ:');
    expect(telegramMessages[0].text).toContain('bidirectional.txt');
    expect(nodeA.coordinator.getLogs().some((l) => l.action === 'TELEGRAM_SENT')).toBe(true);

    // Node B pulls the file -> queues an INBOUND receipt notification ("📥 [FolderSync Synced #... | On: Windows-PC]")
    await nodeB.coordinator.syncNow('B_PULL_2WAY');
    await nodeB.telegramService.flushNotification();

    expect(telegramMessages.length).toBe(2);
    expect(telegramMessages[1].text).toContain('📥 [FolderSync Synced #');
    expect(telegramMessages[1].text).toContain('On: Windows-PC');
    expect(telegramMessages[1].text).toContain('📥 Đã tải về máy: 1 file (bidirectional.txt)');

    // Verify anti-loop: Node A polling the inbound receipt from Node B must NOT emit remoteTrigger!
    let remoteTriggerCount = 0;
    const onTrigger = () => {
      remoteTriggerCount += 1;
    };
    nodeA.telegramService.on('remoteTrigger', onTrigger);
    await nodeA.telegramService.pollOnce();
    nodeA.telegramService.off('remoteTrigger', onTrigger);
    expect(remoteTriggerCount).toBe(0);

    // 3. Verify Telegram HTTP error is caught safely and logged as TELEGRAM_ERROR in SyncCoordinator
    const failingFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ ok: false, description: 'Bad Request: chat not found' }), {
        status: 400,
      });
    const errNode = await createNode('Err-PC', 'err-tele-node', failingFetch);
    try {
      await fs.writeFile(path.join(errNode.syncDir, 'err-test.txt'), 'test', 'utf-8');
      await errNode.coordinator.syncNow('ERR_TEST');
      const sentOk = await errNode.telegramService.flushNotification();
      expect(sentOk).toBe(false);
      const errLog = errNode.coordinator.getLogs().find((l) => l.action === 'TELEGRAM_ERROR');
      expect(errLog).toBeDefined();
      expect(errLog?.message).toContain('chat not found');
    } finally {
      errNode.telegramService.stop();
      errNode.coordinator.dispose();
      await errNode.folderWatcher.stop();
    }
  });

  it('writes syncedDevices ACK back to remote list-file.md after download in a 3-device group so pollRemoteChangesOnce does not loop', async () => {
    const noOpFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
    const nodeC = await createNode('Android-Phone', 'node-c-ack', noOpFetch);

    try {
      // Register all 3 devices on remote list-file.md
      await fs.writeFile(path.join(nodeA.syncDir, 'seed.txt'), 'seed', 'utf-8');
      await nodeA.coordinator.syncNow('SEED_A');
      await nodeB.coordinator.syncNow('SEED_B');
      await nodeC.coordinator.syncNow('SEED_C');

      // Node C uploads a new file while Node B stays offline
      await fs.writeFile(path.join(nodeC.syncDir, 'from-phone.txt'), 'Hello from C', 'utf-8');
      await nodeC.coordinator.syncNow('C_UPLOAD');

      // Node A polls background changes -> downloads from-phone.txt AND persists Linux-PC ACK to remote
      const firstPoll = await nodeA.coordinator.pollRemoteChangesOnce();
      expect(firstPoll).toBe(true);
      expect(await fs.readFile(path.join(nodeA.syncDir, 'from-phone.txt'), 'utf-8')).toBe(
        'Hello from C',
      );

      const remoteDocAfterAck = await sharedCloud.readRemoteListFile();
      const row = remoteDocAfterAck?.entries.find((e) => e.relativePath === 'from-phone.txt');
      expect(row?.syncedDevices).toContain('Linux-PC');
      expect(row?.syncedDevices).toContain('Android-Phone');

      // Second poll on Node A must be idle (false) rather than flashing sync every 15s!
      const secondPoll = await nodeA.coordinator.pollRemoteChangesOnce();
      expect(secondPoll).toBe(false);
    } finally {
      nodeC.telegramService.stop();
      nodeC.coordinator.dispose();
      await nodeC.folderWatcher.stop();
    }
  });

  it('emits dual-bar syncProgress (overall + per-file bytes) monotonically across multi-file download and upload phases', async () => {
    const eventsA: Array<Record<string, unknown>> = [];
    const onProgressA = (evt: unknown) => {
      if (evt) eventsA.push(evt as Record<string, unknown>);
    };
    nodeA.coordinator.on('syncProgress', onProgressA);

    await fs.writeFile(path.join(nodeA.syncDir, 'f1.bin'), 'A'.repeat(200), 'utf-8');
    await fs.writeFile(path.join(nodeA.syncDir, 'f2.bin'), 'B'.repeat(300), 'utf-8');
    await fs.writeFile(path.join(nodeA.syncDir, 'f3.bin'), 'C'.repeat(500), 'utf-8');
    await nodeA.coordinator.syncNow('DUAL_BAR_A');
    nodeA.coordinator.off('syncProgress', onProgressA);

    const uploadProgressEvents = eventsA.filter((e) => (e.overallTotal as number) === 3);
    expect(uploadProgressEvents.length).toBeGreaterThanOrEqual(3);
    expect(uploadProgressEvents.some((e) => (e.fileBytesTotal as number) > 0)).toBe(true);
    expect(uploadProgressEvents.some((e) => (e.filePercent as number) === 100)).toBe(true);
    expect(uploadProgressEvents.at(-1)?.overallCurrent).toBe(3);
    expect(uploadProgressEvents.at(-1)?.overallPercent).toBe(100);
    expect(uploadProgressEvents.at(-1)?.overallBytesTotal).toBe(1000);
    expect(uploadProgressEvents.at(-1)?.overallBytesDone).toBe(1000);

    // Node B vừa tạo 1 file (400B) vừa cần tải 3 file (1000B) => overallTotal = 4 xuyên suốt DOWNLOADING -> UPLOADING
    await fs.writeFile(path.join(nodeB.syncDir, 'from-b.bin'), 'D'.repeat(400), 'utf-8');
    const eventsB: Array<Record<string, unknown>> = [];
    const onProgressB = (evt: unknown) => {
      if (evt) eventsB.push(evt as Record<string, unknown>);
    };
    nodeB.coordinator.on('syncProgress', onProgressB);
    await nodeB.coordinator.syncNow('DUAL_BAR_B');
    nodeB.coordinator.off('syncProgress', onProgressB);

    const multiPhaseEvents = eventsB.filter((e) => (e.overallTotal as number) === 4);
    expect(multiPhaseEvents.some((e) => e.phase === 'DOWNLOADING')).toBe(true);
    expect(multiPhaseEvents.some((e) => e.phase === 'UPLOADING')).toBe(true);
    expect(multiPhaseEvents.at(-1)?.overallCurrent).toBe(4);
    expect(multiPhaseEvents.at(-1)?.overallPercent).toBe(100);
    expect(multiPhaseEvents.at(-1)?.overallBytesTotal).toBe(1400);

    for (let i = 1; i < multiPhaseEvents.length; i++) {
      expect(multiPhaseEvents[i].overallPercent as number).toBeGreaterThanOrEqual(
        multiPhaseEvents[i - 1].overallPercent as number,
      );
    }
  });

  it('removes dead/simulator devices from zone and immediately purges stuck relay blobs and DELETED tombstones', async () => {
    const noOpFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
    const simNode = await createNode('Android-Sim-Dead', 'node-sim-dead', noOpFetch);

    try {
      // Seed 3 devices into default-zone
      await fs.writeFile(path.join(nodeA.syncDir, 'init.txt'), 'init', 'utf-8');
      await nodeA.coordinator.syncNow('INIT_A');
      await nodeB.coordinator.syncNow('INIT_B');
      await simNode.coordinator.syncNow('INIT_SIM');

      // Node A creates 2 files -> Node B syncs both, while Android-Sim-Dead stays offline forever
      await fs.writeFile(path.join(nodeA.syncDir, 'stuck-relay.txt'), 'Relay body', 'utf-8');
      await fs.writeFile(path.join(nodeA.syncDir, 'to-delete.txt'), 'Will be deleted', 'utf-8');
      await nodeA.coordinator.syncNow('A_PUSH_2');
      await nodeB.coordinator.syncNow('B_PULL_2');

      // Node A deletes to-delete.txt and Node B syncs the deletion
      await fs.rm(path.join(nodeA.syncDir, 'to-delete.txt'));
      await nodeA.coordinator.syncNow('A_DEL');
      await nodeB.coordinator.syncNow('B_DEL');

      // Before removing dead sim: both init.txt (re-uploaded for sim) and stuck-relay.txt are waiting on Drive for Android-Sim-Dead!
      expect(sharedCloud.getStoredFileCount()).toBe(2);
      const beforeDoc = await sharedCloud.readRemoteListFile();
      expect(beforeDoc?.entries.some((e) => e.relativePath === 'to-delete.txt' && e.status === 'DELETED')).toBe(true);

      // Remove Android-Sim-Dead (plus confirm self 'Linux-PC' cannot be removed)
      const res = await nodeA.coordinator.removeZoneDevices('default-zone', [
        'Android-Sim-Dead',
        'Linux-PC',
      ]);

      expect(res.removedDevices).toEqual(['Android-Sim-Dead']);
      expect(res.purgedRelayCount).toBe(2);
      expect(res.purgedTombstoneCount).toBe(1);
      expect(sharedCloud.getStoredFileCount()).toBe(0);

      const afterDoc = await sharedCloud.readRemoteListFile();
      expect(afterDoc?.knownDevices).toEqual(['Linux-PC', 'Windows-PC']);
      expect(afterDoc?.entries.some((e) => e.relativePath === 'to-delete.txt')).toBe(false);
      const relayEntry = afterDoc?.entries.find((e) => e.relativePath === 'stuck-relay.txt');
      expect(relayEntry?.driveFileId).toBe('-');
      expect(relayEntry?.syncedDevices).not.toContain('Android-Sim-Dead');
    } finally {
      simNode.telegramService.stop();
      simNode.coordinator.dispose();
      await simNode.folderWatcher.stop();
    }
  });

  it('supports zone rename and >= 2/3 member quorum zone deletion while preserving local files', async () => {
    const noOpFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
    const nodeC = await createNode('Android-Phone', 'node-c-quorum', noOpFetch);
    const zoneDirA = path.join(tmpRoot, 'zone-quorum-a');
    const zoneDirB = path.join(tmpRoot, 'zone-quorum-b');
    const zoneDirC = path.join(tmpRoot, 'zone-quorum-c');

    try {
      await fs.mkdir(zoneDirA, { recursive: true });
      await fs.mkdir(zoneDirB, { recursive: true });
      await fs.mkdir(zoneDirC, { recursive: true });

      const created = await nodeA.coordinator.createZone({
        zoneName: 'Du An Alpha',
        localFolderPath: zoneDirA,
      });
      await fs.writeFile(path.join(zoneDirA, 'keep-me.txt'), 'Important local data', 'utf-8');
      await nodeA.coordinator.syncZone(created.zoneId, 'UPLOAD_KEEP');

      await nodeB.coordinator.joinZone({ zoneId: created.zoneId, localFolderPath: zoneDirB });
      await nodeC.coordinator.joinZone({ zoneId: created.zoneId, localFolderPath: zoneDirC });

      // 1. Rename zone propagates across devices
      const renamed = await nodeA.coordinator.renameZone(created.zoneId, 'Du An Beta');
      expect(renamed.zoneName).toBe('Du An Beta');
      const zonesOnB = await nodeB.coordinator.discoverZones();
      expect(zonesOnB.find((z) => z.zoneId === created.zoneId)?.zoneName).toBe('Du An Beta');

      // 2. Blocking deletion on default-zone
      await expect(nodeA.coordinator.voteDeleteZone('default-zone', true)).rejects.toThrow(
        /Mặc Định/,
      );

      // 3. With 3 members, 1 vote (1/3) does not delete (needs ceil(3*2/3) = 2)
      const v1 = await nodeA.coordinator.voteDeleteZone(created.zoneId, true);
      expect(v1.deleted).toBe(false);
      expect(v1.quorum.voteCount).toBe(1);
      expect(v1.quorum.requiredVotes).toBe(2);

      // Withdraw vote back to 0/2
      const vWithdraw = await nodeA.coordinator.voteDeleteZone(created.zoneId, false);
      expect(vWithdraw.deleted).toBe(false);
      expect(vWithdraw.quorum.voteCount).toBe(0);

      // Vote 1 (Linux-PC) + Vote 2 (Windows-PC) -> reaches 2/3 -> deletes zone!
      await nodeA.coordinator.voteDeleteZone(created.zoneId, true);
      const v2 = await nodeB.coordinator.voteDeleteZone(created.zoneId, true);
      expect(v2.deleted).toBe(true);
      expect(v2.quorum.reached).toBe(true);
      expect(v2.zones.some((z) => z.zoneId === created.zoneId)).toBe(false);

      // Cloud registry & list-file are cleaned up, while other nodes drop the deleted zone on discoverZones
      const regAfter = await sharedCloud.readZonesRegistry();
      expect(regAfter.zones.some((z) => z.zoneId === created.zoneId)).toBe(false);
      expect(await sharedCloud.readRemoteListFile(created.zoneId)).toBeNull();

      const zonesAfterOnC = await nodeC.coordinator.discoverZones();
      expect(zonesAfterOnC.some((z) => z.zoneId === created.zoneId)).toBe(false);

      // Critical safety guarantee: local user files remain untouched!
      expect(await fs.readFile(path.join(zoneDirA, 'keep-me.txt'), 'utf-8')).toBe(
        'Important local data',
      );
      expect(await fs.readFile(path.join(zoneDirB, 'keep-me.txt'), 'utf-8')).toBe(
        'Important local data',
      );
    } finally {
      nodeC.telegramService.stop();
      nodeC.coordinator.dispose();
      await nodeC.folderWatcher.stop();
    }
  });

  it('pauses zone with MISSING_LOCAL_FOLDER when root sync directory is deleted and restores cleanly via RECREATE_AND_RESTORE', async () => {
    await fs.writeFile(path.join(nodeA.syncDir, 'doc1.txt'), 'Alpha', 'utf-8');
    await fs.writeFile(path.join(nodeA.syncDir, 'doc2.txt'), 'Beta', 'utf-8');
    await fs.writeFile(path.join(nodeA.syncDir, 'doc3.txt'), 'Gamma', 'utf-8');

    await nodeA.coordinator.syncNow('INIT_A');
    await nodeB.coordinator.syncNow('INIT_B');

    // Delete the entire root sync directory on Node A
    await fs.rm(nodeA.syncDir, { recursive: true, force: true });

    await nodeA.coordinator.syncNow('TEST_MISSING_FOLDER');

    // Guard must NOT silently recreate the deleted root directory, and must NOT delete Node B files
    expect(await nodeA.fileIndexer.directoryExists(nodeA.syncDir)).toBe(false);
    const alerts = nodeA.coordinator.getSafetyAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      zoneId: 'default-zone',
      kind: 'MISSING_LOCAL_FOLDER',
      baselineCount: 3,
    });
    expect(await fs.readFile(path.join(nodeB.syncDir, 'doc1.txt'), 'utf-8')).toBe('Alpha');
    expect(await fs.readFile(path.join(nodeB.syncDir, 'doc2.txt'), 'utf-8')).toBe('Beta');
    expect(await fs.readFile(path.join(nodeB.syncDir, 'doc3.txt'), 'utf-8')).toBe('Gamma');

    // Resolve via RECREATE_AND_RESTORE (+ relay cycle with Node B since drive blobs auto-purged)
    await nodeA.coordinator.resolveSafetyAlert('default-zone', 'RECREATE_AND_RESTORE');
    await nodeB.coordinator.syncNow('B_REUPLOAD');
    await nodeA.coordinator.syncNow('A_DOWNLOAD_RESTORED');

    expect(nodeA.coordinator.getSafetyAlerts()).toEqual([]);
    expect(await fs.readFile(path.join(nodeA.syncDir, 'doc1.txt'), 'utf-8')).toBe('Alpha');
    expect(await fs.readFile(path.join(nodeA.syncDir, 'doc2.txt'), 'utf-8')).toBe('Beta');
    expect(await fs.readFile(path.join(nodeA.syncDir, 'doc3.txt'), 'utf-8')).toBe('Gamma');
  });

  it('triggers MASS_DELETE_GUARD when wiping all files (including list-file.md) + copying new files, supporting both RESTORE_MISSING_KEEP_NEW and CONFIRM_REPLACE_DELETE', async () => {
    for (const i of [1, 2, 3, 4]) {
      await fs.writeFile(path.join(nodeA.syncDir, `old-${i}.txt`), `Old ${i}`, 'utf-8');
    }
    await nodeA.coordinator.syncNow('INIT_A');
    await nodeB.coordinator.syncNow('INIT_B');

    // Wipe EVERY entry inside Node A's syncDir (including list-file.md) and copy 2 new files in
    for (const entry of await fs.readdir(nodeA.syncDir)) {
      await fs.rm(path.join(nodeA.syncDir, entry), { recursive: true, force: true });
    }
    await fs.writeFile(path.join(nodeA.syncDir, 'new-1.txt'), 'New 1', 'utf-8');
    await fs.writeFile(path.join(nodeA.syncDir, 'new-2.txt'), 'New 2', 'utf-8');

    await nodeA.coordinator.syncNow('TEST_WIPE_AND_COPY');

    const alerts = nodeA.coordinator.getSafetyAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      zoneId: 'default-zone',
      kind: 'MASS_DELETE_GUARD',
      baselineCount: 4,
      missingCount: 4,
      addedCount: 2,
    });

    // Node B must still retain all 4 old files untouched
    for (const i of [1, 2, 3, 4]) {
      expect(await fs.readFile(path.join(nodeB.syncDir, `old-${i}.txt`), 'utf-8')).toBe(
        `Old ${i}`,
      );
    }

    // Branch A: Restore missing old files while keeping newly copied files
    await nodeA.coordinator.resolveSafetyAlert('default-zone', 'RESTORE_MISSING_KEEP_NEW');
    await nodeB.coordinator.syncNow('B_RELAY');
    await nodeA.coordinator.syncNow('A_RESTORE');

    expect(nodeA.coordinator.getSafetyAlerts()).toEqual([]);
    for (const dir of [nodeA.syncDir, nodeB.syncDir]) {
      for (const i of [1, 2, 3, 4]) {
        expect(await fs.readFile(path.join(dir, `old-${i}.txt`), 'utf-8')).toBe(`Old ${i}`);
      }
      expect(await fs.readFile(path.join(dir, 'new-1.txt'), 'utf-8')).toBe('New 1');
      expect(await fs.readFile(path.join(dir, 'new-2.txt'), 'utf-8')).toBe('New 2');
    }

    // Branch B: Wipe all 6 files (including list-file.md) + copy 1 new file -> Confirm Replace Delete
    for (const entry of await fs.readdir(nodeA.syncDir)) {
      await fs.rm(path.join(nodeA.syncDir, entry), { recursive: true, force: true });
    }
    await fs.writeFile(path.join(nodeA.syncDir, 'only-new.txt'), 'Fresh Set', 'utf-8');

    await nodeA.coordinator.syncNow('TEST_WIPE_REPLACE');
    const alerts2 = nodeA.coordinator.getSafetyAlerts();
    expect(alerts2).toHaveLength(1);
    expect(alerts2[0]).toMatchObject({
      kind: 'MASS_DELETE_GUARD',
      baselineCount: 6,
      missingCount: 6,
      addedCount: 1,
    });

    await nodeA.coordinator.resolveSafetyAlert('default-zone', 'CONFIRM_REPLACE_DELETE');
    await nodeB.coordinator.syncNow('B_APPLY_REPLACE');

    expect(nodeA.coordinator.getSafetyAlerts()).toEqual([]);
    for (const i of [1, 2, 3, 4]) {
      await expect(fs.stat(path.join(nodeB.syncDir, `old-${i}.txt`))).rejects.toThrow();
    }
    await expect(fs.stat(path.join(nodeB.syncDir, 'new-1.txt'))).rejects.toThrow();
    await expect(fs.stat(path.join(nodeB.syncDir, 'new-2.txt'))).rejects.toThrow();
    expect(await fs.readFile(path.join(nodeB.syncDir, 'only-new.txt'), 'utf-8')).toBe('Fresh Set');
  });

  async function startLanServerForNode(node: TestNode): Promise<{ server: http.Server; url: string }> {
    const server = createAgentHttpServer({
      configService: node.configService,
      folderService: node.folderService,
      fileIndexer: node.fileIndexer,
      folderWatcher: node.folderWatcher,
      googleDriveProvider: undefined,
      telegramService: node.telegramService,
      syncCoordinator: node.coordinator,
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr !== 'object') {
      throw new Error('Failed to bind ephemeral LAN test server');
    }
    const url = `http://127.0.0.1:${addr.port}`;
    node.coordinator.setListeningPort(addr.port);
    node.coordinator.setLanEndpointsForTesting([url]);
    return { server, url };
  }

  async function closeHttpServer(server: http.Server): Promise<void> {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  it('transfers files directly over LAN HTTP in AUTO mode with 0 Cloud blobs uploaded, and supports LAN pull when driveFileId is "-"', async () => {
    const srvA = await startLanServerForNode(nodeA);
    const srvB = await startLanServerForNode(nodeB);
    try {
      // 1. Khởi tạo để cả 2 máy đăng ký địa chỉ LAN & lanAuthSecret chung lên zones-registry.json
      await nodeA.coordinator.syncNow('LAN_INIT_A');
      await nodeB.coordinator.syncNow('LAN_INIT_B');

      // 2. Node A tạo file mới (trong thư mục con) và sync ở chế độ AUTO -> đẩy trực tiếp qua LAN tới Node B
      await fs.mkdir(path.join(nodeA.syncDir, 'lan-sub'), { recursive: true });
      await fs.writeFile(
        path.join(nodeA.syncDir, 'lan-sub', 'fast-video.txt'),
        'Direct LAN Payload v1',
        'utf-8',
      );

      const sumA = await nodeA.coordinator.syncNow('LAN_PUSH_AUTO');
      expect(sumA?.transportUsed).toBe('LAN');
      expect(sumA?.lanFilesCount).toBe(1);
      expect(sumA?.cloudFilesCount).toBe(0);
      // Không có bất kỳ blob nào được đẩy lên Google Drive trung chuyển!
      expect(sharedCloud.getStoredFileCount()).toBe(0);

      // File đã có mặt ngay trên ổ cứng Node B với đúng nội dung
      expect(
        await fs.readFile(path.join(nodeB.syncDir, 'lan-sub', 'fast-video.txt'), 'utf-8'),
      ).toBe('Direct LAN Payload v1');

      // 3. Kiểm tra chiều kéo ngược qua GET /api/lan/file khi driveFileId === '-' (máy B xóa mất hoặc máy mới vào)
      await fs.unlink(path.join(nodeB.syncDir, 'lan-sub', 'fast-video.txt'));
      const nodeBStateFile = path.join(path.dirname(nodeB.configService.getConfigFilePath()), 'sync-state.json');
      await fs.writeFile(
        nodeBStateFile,
        JSON.stringify({ folderPath: nodeB.syncDir, baselineHashes: {}, lastSyncedAt: null }),
        'utf-8',
      );
      const sumB = await nodeB.coordinator.syncNow('LAN_PULL_DIRECT');
      expect(sumB?.downloadedCount).toBe(1);
      expect(sumB?.transportUsed).toBe('LAN');
      expect(sumB?.lanFilesCount).toBe(1);
      expect(sharedCloud.getStoredFileCount()).toBe(0);
      expect(
        await fs.readFile(path.join(nodeB.syncDir, 'lan-sub', 'fast-video.txt'), 'utf-8'),
      ).toBe('Direct LAN Payload v1');
    } finally {
      await closeHttpServer(srvA.server);
      await closeHttpServer(srvB.server);
    }
  });

  it('respects manual CLOUD_ONLY mode even when LAN peers are reachable', async () => {
    const srvA = await startLanServerForNode(nodeA);
    const srvB = await startLanServerForNode(nodeB);
    try {
      await nodeA.coordinator.syncNow('INIT_A');
      await nodeB.coordinator.syncNow('INIT_B');

      await nodeA.configService.saveConfig({ transferMode: 'CLOUD_ONLY' });
      await fs.writeFile(path.join(nodeA.syncDir, 'cloud-only.txt'), 'Via Cloud Relay', 'utf-8');

      const sumA = await nodeA.coordinator.syncNow('TEST_CLOUD_ONLY');
      expect(sumA?.transportUsed).toBe('CLOUD');
      expect(sumA?.cloudFilesCount).toBe(1);
      expect(sumA?.lanFilesCount).toBe(0);
      expect(sharedCloud.getStoredFileCount()).toBe(1);
    } finally {
      await closeHttpServer(srvA.server);
      await closeHttpServer(srvB.server);
    }
  });

  it('falls back to Cloud in AUTO mode when LAN peer is offline, while LAN_ONLY skips Cloud upload', async () => {
    const srvA = await startLanServerForNode(nodeA);
    const srvB = await startLanServerForNode(nodeB);
    let srvBClosed = false;
    try {
      await nodeA.coordinator.syncNow('INIT_A');
      await nodeB.coordinator.syncNow('INIT_B');

      // Đóng server Node B để giả lập máy B rời mạng LAN
      await closeHttpServer(srvB.server);
      srvBClosed = true;

      // Chế độ AUTO tự fallback sang Google Drive
      await fs.writeFile(path.join(nodeA.syncDir, 'fallback-cloud.txt'), 'Fallback OK', 'utf-8');
      const sumAuto = await nodeA.coordinator.syncNow('TEST_AUTO_FALLBACK');
      expect(sumAuto?.transportUsed).toBe('CLOUD');
      expect(sumAuto?.cloudFilesCount).toBe(1);
      expect(sharedCloud.getStoredFileCount()).toBe(1);

      // Chế độ LAN_ONLY tuyệt đối không đẩy file lên Google Drive khi không thấy LAN peer
      await nodeA.configService.saveConfig({ transferMode: 'LAN_ONLY' });
      await fs.writeFile(path.join(nodeA.syncDir, 'lan-only-offline.txt'), 'Wait LAN', 'utf-8');
      const sumLanOnly = await nodeA.coordinator.syncNow('TEST_LAN_ONLY_OFFLINE');
      expect(sumLanOnly?.lanFilesCount).toBe(0);
      expect(sumLanOnly?.cloudFilesCount).toBe(0);
      expect(sharedCloud.getStoredFileCount()).toBe(1);
    } finally {
      await closeHttpServer(srvA.server);
      if (!srvBClosed) {
        await closeHttpServer(srvB.server);
      }
    }
  });

  it('C1: rejects LAN upload with 409 when both peers edited after baseline and resolves via Cloud conflict', async () => {
    const srvA = await startLanServerForNode(nodeA);
    const srvB = await startLanServerForNode(nodeB);
    try {
      await nodeA.configService.saveConfig({ transferMode: 'LAN_PREFERRED' });
      await nodeB.configService.saveConfig({ transferMode: 'LAN_PREFERRED' });

      // Tạo baseline v1 đồng bộ qua LAN trước
      await fs.writeFile(path.join(nodeA.syncDir, 'shared-lan.txt'), 'v1-base', 'utf-8');
      await nodeA.coordinator.syncNow('C1_BASE');
      const baselineHash = nodeA.coordinator.getZoneBaselineHash('default-zone', 'shared-lan.txt');
      expect(baselineHash).toBeTruthy();

      // Cả A và B đều sửa cùng file khi chưa sync lại (2-way diverge)
      await fs.writeFile(path.join(nodeA.syncDir, 'shared-lan.txt'), 'v2-from-A', 'utf-8');
      await fs.writeFile(path.join(nodeB.syncDir, 'shared-lan.txt'), 'v2-from-B', 'utf-8');

      // Node A sync: LAN upload sẽ bị Node B trả 409 Conflict, A fallback lên Cloud để bảo toàn dữ liệu
      await nodeA.coordinator.syncNow('C1_A_SYNC');
      await nodeB.coordinator.syncNow('C1_B_SYNC');

      // Cả 2 bản sửa phải được giữ lại (1 bản chính + 1 file .conflict-*)
      const entriesB = await fs.readdir(nodeB.syncDir);
      const conflictFiles = entriesB.filter((name) => name.includes('.conflict-'));
      expect(conflictFiles.length).toBeGreaterThanOrEqual(1);
      const contentsB = await Promise.all(
        entriesB
          .filter((n) => n === 'shared-lan.txt' || n.includes('.conflict-'))
          .map((n) => fs.readFile(path.join(nodeB.syncDir, n), 'utf-8')),
      );
      expect(contentsB).toContain('v2-from-A');
      expect(contentsB).toContain('v2-from-B');
    } finally {
      await closeHttpServer(srvA.server);
      await closeHttpServer(srvB.server);
    }
  });

  it('C2: LAN_ONLY with @NEED_UPLOAD does not increment revision or spam Telegram across repeated syncs', async () => {
    await nodeA.configService.saveConfig({ transferMode: 'LAN_ONLY' });
    await fs.writeFile(path.join(nodeA.syncDir, 'offline-lan-only.txt'), 'stay-local', 'utf-8');

    await nodeA.coordinator.syncNow('C2_RUN_1');
    const cfg1 = await nodeA.configService.loadConfig();
    const rev1 = cfg1.currentRevision;
    const tgCount1 = telegramMessages.length;

    await nodeA.coordinator.syncNow('C2_RUN_2');
    await nodeA.coordinator.syncNow('C2_RUN_3');
    const cfg3 = await nodeA.configService.loadConfig();

    expect(cfg3.currentRevision).toBe(rev1);
    expect(telegramMessages.length).toBe(tgCount1);
    expect(sharedCloud.getStoredFileCount()).toBe(0);
  });

  it('H1: aborts hung LAN TCP upload via idle timeout and falls back to Cloud', async () => {
    const sockets = new Set<net.Socket>();
    const hungServer = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      // Nhận request nhưng cố tình không gửi HTTP response để mô phỏng peer treo giữa chừng
    });

    await new Promise<void>((resolve) => hungServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = hungServer.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Cannot bind hung TCP server');
    }

    // Đặt idle timeout ngắn cho test và trỏ peer tới server treo
    nodeA.coordinator.setLanIdleTimeoutMsForTesting(250);
    await nodeA.configService.saveConfig({
      transferMode: 'LAN_PREFERRED',
      lanEndpoints: [],
    });

    // Chạy 1 lần sync trước để đảm bảo lanAuthSecret được khởi tạo
    await nodeA.coordinator.syncNow('H1_INIT');

    // Ghi đè peer giả lập đang nghe trên cổng treo vào registry qua nodeB
    await nodeB.configService.saveConfig({
      lanEndpoints: [`http://127.0.0.1:${addr.port}`],
    });
    await nodeB.coordinator.syncNow('H1_PUBLISH_HUNG_PEER');

    // Thay vì kết nối tới nodeB, test trực tiếp uploadFileToLanPeer / hoặc qua coordinator khi probe thấy endpoint
    // Vì hungServer không trả /api/lan/ping nên ta kiểm tra trực tiếp lan-transfer-service + fallback coordinator:
    const { uploadFileToLanPeer } = await import('../src/services/lan-transfer-service.js');
    const tempFile = path.join(nodeA.syncDir, 'hung-upload.txt');
    await fs.writeFile(tempFile, 'hello-hung-peer', 'utf-8');

    try {
      let rejectedOrFailed = false;
      try {
        const lanRes = await uploadFileToLanPeer({
          endpoint: `http://127.0.0.1:${addr.port}`,
          lanAuthSecret: 'test-secret',
          zoneId: 'default-zone',
          relativePath: 'hung-upload.txt',
          localFilePath: tempFile,
          sha256: '0'.repeat(64),
          modifiedAt: new Date().toISOString(),
          updatedBy: 'PC-A',
          idleTimeoutMs: 200,
        });
        rejectedOrFailed = !lanRes.ok;
      } catch (err) {
        rejectedOrFailed = /idle|timeout|abort/i.test(err instanceof Error ? err.message : String(err));
      }
      expect(rejectedOrFailed).toBe(true);

      // Coordinator khi không chuyển được qua LAN vẫn fallback lên Cloud bình thường
      const sum = await nodeA.coordinator.syncNow('H1_CLOUD_FALLBACK');
      expect(sum?.cloudFilesCount).toBeGreaterThanOrEqual(1);
    } finally {
      nodeA.coordinator.setLanIdleTimeoutMsForTesting(null);
      for (const s of sockets) {
        s.destroy();
      }
      await new Promise<void>((resolve) => hungServer.close(() => resolve()));
    }
  });

  it('H2: POST /api/lan/file returns 409 and does not recreate missing local folder when zone is paused', async () => {
    const srvB = await startLanServerForNode(nodeB);
    try {
      await fs.writeFile(path.join(nodeB.syncDir, 'seed.txt'), 'seed-for-baseline', 'utf-8');
      await nodeB.coordinator.syncNow('H2_INIT');
      const cfgB = await nodeB.configService.loadConfig();
      const secretB = cfgB.lanAuthSecret;
      expect(secretB).toBeTruthy();

      // Xoá thư mục đồng bộ của nodeB để kích hoạt MISSING_LOCAL_FOLDER
      await fs.rm(nodeB.syncDir, { recursive: true, force: true });
      await nodeB.coordinator.syncNow('H2_DETECT_MISSING');
      expect(nodeB.coordinator.hasSafetyAlert('default-zone')).toBe(true);

      const res = await fetch(
        `${srvB.url}/api/lan/file?zoneId=default-zone&path=${encodeURIComponent('should-not-write.txt')}`,
        {
          method: 'POST',
          headers: {
            'x-foldersync-lan-token': secretB!,
            'content-type': 'application/octet-stream',
          },
          body: Buffer.from('blocked-content', 'utf-8'),
        },
      );
      expect(res.status).toBe(409);

      // Thư mục đã xoá tuyệt đối không bị tạo lại
      await expect(fs.stat(nodeB.syncDir)).rejects.toThrow();
    } finally {
      await closeHttpServer(srvB.server);
    }
  });

  it('H3: POST /api/lan/file rejects list-file.md and ignored sync paths with 400', async () => {
    const srvB = await startLanServerForNode(nodeB);
    try {
      await nodeB.coordinator.syncNow('H3_INIT');
      const cfgB = await nodeB.configService.loadConfig();
      const secretB = cfgB.lanAuthSecret!;

      for (const forbiddenPath of ['list-file.md', '.sync_tmp/x.tmp']) {
        const res = await fetch(
          `${srvB.url}/api/lan/file?zoneId=default-zone&path=${encodeURIComponent(forbiddenPath)}`,
          {
            method: 'POST',
            headers: {
              'x-foldersync-lan-token': secretB,
              'content-type': 'application/octet-stream',
            },
            body: Buffer.from('forbidden', 'utf-8'),
          },
        );
        expect(res.status).toBe(400);
      }
    } finally {
      await closeHttpServer(srvB.server);
    }
  });

  it('Issue #2: pollRemoteChangesOnce merges new memberDevices from zones-registry.json and emits zonesUpdated', async () => {
    await nodeA.coordinator.syncNow('ISSUE2_INIT');

    let zonesUpdatedEvents = 0;
    nodeA.coordinator.on('zonesUpdated', () => {
      zonesUpdatedEvents += 1;
    });

    // Giả lập thiết bị mới (Mobile-New) tự ghi mình vào zones-registry.json trên Cloud
    const registry = await sharedCloud.readZonesRegistry();
    let defaultZone = registry.zones.find((z) => z.zoneId === 'default-zone');
    if (!defaultZone) {
      defaultZone = {
        zoneId: 'default-zone',
        zoneName: 'Default',
        createdAt: new Date().toISOString(),
        createdBy: 'PC-A',
        memberDevices: ['PC-A'],
        driveFolderId: 'mem_folder_default-zone',
        lastRevision: 0,
      };
      registry.zones.push(defaultZone);
    }
    defaultZone.memberDevices = Array.from(new Set([...(defaultZone.memberDevices ?? []), 'Mobile-New']));
    registry.updatedAt = new Date().toISOString();
    await sharedCloud.writeZonesRegistry(registry);

    // Cho phép pollRemoteChangesOnce đọc registry ngay thay vì chờ 30s throttle
    (nodeA.coordinator as unknown as { lastRegistryRefreshAt: number }).lastRegistryRefreshAt = 0;
    await nodeA.coordinator.pollRemoteChangesOnce();

    const cfgAfter = await nodeA.configService.loadConfig();
    const zoneAfter = cfgAfter.zones.find((z) => z.zoneId === 'default-zone');
    expect(zoneAfter?.memberDevices).toContain('Mobile-New');
    expect(zonesUpdatedEvents).toBeGreaterThanOrEqual(1);
  });

  it('Task 6.16 (1): triggers LOW_DISK_SPACE pre-flight, sends Telegram alert once, and auto-resumes when space is freed', async () => {
    await nodeA.coordinator.syncNow('DISK_1_INIT_A');
    await nodeB.coordinator.syncNow('DISK_1_INIT_B');

    // Node B chỉ còn 10 MB trống nhưng ngưỡng đệm an toàn là 100 MB
    let simulatedFreeB = 10 * 1024 * 1024;
    nodeB.coordinator.setDiskSpaceCheckerForTesting(async () => simulatedFreeB);
    nodeB.coordinator.setDiskSafetyMarginBytesForTesting(100 * 1024 * 1024);

    await fs.writeFile(path.join(nodeA.syncDir, 'big-need.txt'), 'payload-from-A', 'utf-8');
    await nodeA.coordinator.syncNow('DISK_1_PUSH_A');

    const tgBefore = telegramMessages.length;
    await nodeB.coordinator.syncNow('DISK_1_PULL_B_LOW');

    const alertsB1 = nodeB.coordinator.getSafetyAlerts();
    expect(alertsB1.length).toBe(1);
    expect(alertsB1[0].kind).toBe('LOW_DISK_SPACE');
    expect(alertsB1[0].blockedPaths).toContain('big-need.txt');
    // File chưa được tải về B và chưa ghi ACK cho B
    await expect(fs.stat(path.join(nodeB.syncDir, 'big-need.txt'))).rejects.toThrow();
    const tgAfterFirst = telegramMessages.length;
    expect(tgAfterFirst).toBe(tgBefore + 1);
    expect(telegramMessages[telegramMessages.length - 1]?.text).toContain('Cảnh Báo Đầy Bộ Nhớ');

    // Chạy poll hoặc sync lại khi vẫn đầy -> KHÔNG spam thêm Telegram
    await nodeB.coordinator.pollRemoteChangesOnce();
    await nodeB.coordinator.syncNow('DISK_1_PULL_B_STILL_LOW');
    expect(telegramMessages.length).toBe(tgAfterFirst);

    // Giải phóng dung lượng trên Node B -> pollRemoteChangesOnce tự động gỡ alert, tải bù & khơi thông Auto-Purge
    simulatedFreeB = 500 * 1024 * 1024;
    const resumed = await nodeB.coordinator.pollRemoteChangesOnce();
    expect(resumed).toBe(true);
    expect(nodeB.coordinator.getSafetyAlerts()).toEqual([]);
    const contentB = await fs.readFile(path.join(nodeB.syncDir, 'big-need.txt'), 'utf-8');
    expect(contentB).toBe('payload-from-A');
  });

  it('Task 6.16 (2): level-2 LOW_DISK_SPACE still allows uploading local files and runs local deletes before downloads', async () => {
    await nodeA.coordinator.syncNow('DISK_2_INIT_A');
    await nodeB.coordinator.syncNow('DISK_2_INIT_B');

    // Tạo file cũ trước để test xóa giải phóng chỗ
    await fs.writeFile(path.join(nodeA.syncDir, 'old-to-delete.txt'), 'old-content', 'utf-8');
    await nodeA.coordinator.syncNow('DISK_2_SEED_OLD');
    await nodeB.coordinator.syncNow('DISK_2_PULL_OLD');

    // Node A xóa file cũ và thêm file mới; Node B tạo 1 file cục bộ mới trong khi còn 20 MB (> 5 MB metadata nhưng < 100 MB margin tải)
    await fs.rm(path.join(nodeA.syncDir, 'old-to-delete.txt'), { force: true });
    await fs.writeFile(path.join(nodeA.syncDir, 'new-from-A.txt'), 'new-from-A', 'utf-8');
    await nodeA.coordinator.syncNow('DISK_2_A_DEL_AND_ADD');

    nodeB.coordinator.setDiskSpaceCheckerForTesting(async () => 20 * 1024 * 1024);
    nodeB.coordinator.setDiskSafetyMarginBytesForTesting(100 * 1024 * 1024);
    await fs.writeFile(path.join(nodeB.syncDir, 'created-on-B.txt'), 'upload-even-low-disk', 'utf-8');

    await nodeB.coordinator.syncNow('DISK_2_B_SYNC');

    // File cũ trên B vẫn được xóa trước, file mới của B vẫn được đẩy lên A, chỉ chiều tải new-from-A.txt bị tạm dừng
    await expect(fs.stat(path.join(nodeB.syncDir, 'old-to-delete.txt'))).rejects.toThrow();
    await expect(fs.stat(path.join(nodeB.syncDir, 'new-from-A.txt'))).rejects.toThrow();
    expect(nodeB.coordinator.getSafetyAlerts()[0]?.kind).toBe('LOW_DISK_SPACE');

    await nodeA.coordinator.syncNow('DISK_2_A_PULL_FROM_B');
    const uploadedOnA = await fs.readFile(path.join(nodeA.syncDir, 'created-on-B.txt'), 'utf-8');
    expect(uploadedOnA).toBe('upload-even-low-disk');
  });

  it('Task 6.16 (3): POST /api/lan/file returns HTTP 507 DISK_FULL without leaving lan_rx_*.tmp when receiver is low on disk', async () => {
    const srvB = await startLanServerForNode(nodeB);
    try {
      await nodeB.coordinator.syncNow('DISK_3_INIT');
      const cfgB = await nodeB.configService.loadConfig();
      const secretB = cfgB.lanAuthSecret!;

      nodeB.coordinator.setDiskSpaceCheckerForTesting(async () => 5 * 1024 * 1024);
      nodeB.coordinator.setDiskSafetyMarginBytesForTesting(100 * 1024 * 1024);

      const srcFile = path.join(nodeA.syncDir, 'lan-push-507.txt');
      await fs.writeFile(srcFile, 'lan-payload', 'utf-8');
      const { uploadFileToLanPeer } = await import('../src/services/lan-transfer-service.js');
      const cryptoMod = await import('node:crypto');
      const sha = cryptoMod.createHash('sha256').update('lan-payload').digest('hex');

      const res = await uploadFileToLanPeer({
        endpoint: srvB.url,
        lanAuthSecret: secretB,
        zoneId: 'default-zone',
        relativePath: 'lan-push-507.txt',
        localFilePath: srcFile,
        sha256: sha,
        modifiedAt: new Date().toISOString(),
        updatedBy: 'PC-A',
      });

      expect(res.ok).toBe(false);
      expect(res.diskFull).toBe(true);
      expect(nodeB.coordinator.getSafetyAlerts()[0]?.kind).toBe('LOW_DISK_SPACE');

      // Đảm bảo không còn file lan_rx_*.tmp sót lại
      const tmpEntries = await fs.readdir(path.join(nodeB.syncDir, '.sync_tmp')).catch(() => []);
      expect(tmpEntries.filter((n) => n.startsWith('lan_rx_'))).toEqual([]);
    } finally {
      await closeHttpServer(srvB.server);
    }
  });

  it('Task 6.16 (4): cleans up dl_*.tmp and triggers LOW_DISK_SPACE when Cloud download throws ENOSPC mid-stream', async () => {
    await nodeA.coordinator.syncNow('DISK_4_INIT_A');
    await nodeB.coordinator.syncNow('DISK_4_INIT_B');

    await fs.writeFile(path.join(nodeA.syncDir, 'enospc-mid.txt'), 'will-fail-mid-write', 'utf-8');
    await nodeA.coordinator.syncNow('DISK_4_A_PUSH');

    const origDownload = sharedCloud.downloadFile.bind(sharedCloud);
    sharedCloud.downloadFile = async (_driveFileId, destPath) => {
      await fs.mkdir(path.dirname(destPath), { recursive: true });
      await fs.writeFile(destPath, 'partial-tmp-data', 'utf-8');
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    };

    try {
      await nodeB.coordinator.syncNow('DISK_4_B_ENOSPC');
      const alerts = nodeB.coordinator.getSafetyAlerts();
      expect(alerts.length).toBe(1);
      expect(alerts[0].kind).toBe('LOW_DISK_SPACE');
      expect(alerts[0].blockedPaths).toContain('enospc-mid.txt');

      const tmpEntries = await fs.readdir(path.join(nodeB.syncDir, '.sync_tmp')).catch(() => []);
      expect(tmpEntries.filter((n) => n.startsWith('dl_'))).toEqual([]);
    } finally {
      sharedCloud.downloadFile = origDownload;
    }
  });

  it('Task 7.9: moves remotely deleted local files into .sync_trash instead of permanent deletion and never re-uploads them', async () => {
    const filePathA = path.join(nodeA.syncDir, 'sub', 'keep-safe.jpg');
    await fs.mkdir(path.dirname(filePathA), { recursive: true });
    await fs.writeFile(filePathA, 'important-photo-bytes', 'utf-8');

    await nodeA.coordinator.syncNow('TRASH_A_UP');
    await nodeB.coordinator.syncNow('TRASH_B_DOWN');

    const filePathB = path.join(nodeB.syncDir, 'sub', 'keep-safe.jpg');
    expect(await fs.readFile(filePathB, 'utf-8')).toBe('important-photo-bytes');

    // Node A xóa file và đồng bộ lệnh xóa lên Cloud
    await fs.rm(filePathA);
    await nodeA.coordinator.syncNow('TRASH_A_DEL');

    // Node B đồng bộ nhận lệnh xóa -> file biến mất khỏi vị trí gốc nhưng có bản dự phòng trong .sync_trash/
    const resB = await nodeB.coordinator.syncNow('TRASH_B_DEL');
    expect(resB?.deletedLocallyCount).toBe(1);
    await expect(fs.access(filePathB)).rejects.toThrow();

    const dayFolder = new Date().toISOString().slice(0, 10);
    const trashSubDir = path.join(nodeB.syncDir, '.sync_trash', dayFolder, 'sub');
    const trashFiles = await fs.readdir(trashSubDir);
    expect(trashFiles.some((f) => f.endsWith('_keep-safe.jpg'))).toBe(true);
    const trashedName = trashFiles.find((f) => f.endsWith('_keep-safe.jpg'))!;
    expect(await fs.readFile(path.join(trashSubDir, trashedName), 'utf-8')).toBe(
      'important-photo-bytes',
    );

    // Lần sync tiếp theo của Node B không được đẩy ngược file trong .sync_trash/ lên Cloud
    const resB2 = await nodeB.coordinator.syncNow('TRASH_B_VERIFY_IGNORED');
    expect(resB2?.uploadedCount).toBe(0);
  });
});
