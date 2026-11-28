/**
 * Điểm khởi chạy chính (entry point) của `@foldersync/desktop-agent`.
 * Khởi tạo toàn bộ các dịch vụ đồng bộ, bộ theo dõi thư mục, bot Telegram và HTTP/WS server.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigService } from './services/config-service.js';
import { FolderService } from './services/folder-service.js';
import { FileIndexer } from './services/file-indexer.js';
import { FolderWatcher } from './services/folder-watcher.js';
import { GoogleDriveProvider, GoogleOAuthService } from './services/google-drive-service.js';
import { TelegramService } from './services/telegram-service.js';
import { SyncCoordinator } from './services/sync-coordinator.js';
import { createAgentHttpServer } from './server.js';

export * from './services/config-service.js';
export * from './services/folder-service.js';
export * from './services/file-indexer.js';
export * from './services/folder-watcher.js';
export * from './services/cloud-storage.js';
export * from './services/google-drive-service.js';
export * from './services/telegram-service.js';
export * from './services/lan-transfer-service.js';
export * from './services/sync-coordinator.js';
export * from './server.js';

/**
 * Khởi tạo và chạy Desktop Agent Server cùng các dịch vụ nền (Watcher, SyncCoordinator, Telegram).
 */
export function startAgentServer(options?: {
  port?: number;
  customConfigPath?: string;
}): void {
  const port = options?.port ?? Number(process.env.PORT || 8384);
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const staticWebDir = path.resolve(__dirname, '../../web-ui/dist');

  const configService = new ConfigService(options?.customConfigPath);
  const folderService = new FolderService(configService);
  const fileIndexer = new FileIndexer();
  const folderWatcher = new FolderWatcher(configService, folderService, fileIndexer);
  const googleOAuthService = new GoogleOAuthService(configService);
  const googleDriveProvider = new GoogleDriveProvider(configService, googleOAuthService);
  const telegramService = new TelegramService(configService, fileIndexer);
  const syncCoordinator = new SyncCoordinator(
    configService,
    folderService,
    fileIndexer,
    folderWatcher,
    googleDriveProvider,
    telegramService,
  );

  // Chờ FolderWatcher quét xong lần đầu rồi mới đồng bộ khởi động và bật vòng lặp nền
  void folderWatcher.start().then(() => {
    void syncCoordinator.syncNow('STARTUP').catch(() => undefined);
    const bgPollMs = Number(process.env.SYNC_POLL_INTERVAL_MS || 15000);
    syncCoordinator.startBackgroundSync(bgPollMs);
  });
  telegramService.start();

  const server = createAgentHttpServer({
    configService,
    folderService,
    fileIndexer,
    folderWatcher,
    googleOAuthService,
    googleDriveProvider,
    telegramService,
    syncCoordinator,
    staticWebDir,
  });

  server.listen(port, () => {
    console.log(`[FolderSync Agent] Running on http://localhost:${port}`);
  });
}

// Chỉ tự động chạy server khi file này được thực thi trực tiếp (tránh chạy ngoài ý muốn khi import trong test)
const isMainModule =
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith('desktop-agent/src/index.ts') ||
  process.argv[1]?.endsWith('desktop-agent/dist/index.js');

if (isMainModule) {
  startAgentServer();
}
