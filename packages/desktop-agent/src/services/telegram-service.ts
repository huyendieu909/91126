/**
 * @module telegram-service
 * Tích hợp Telegram Bot API cho FolderSync:
 * - Gom nhóm (batching) thông báo đồng bộ gửi đi để tránh spam khi nhiều file thay đổi cùng lúc.
 * - Phân biệt tin nhắn đẩy thay đổi (`🔄`) và tin nhắn xác nhận đã nhận (`📥`) để chống vòng lặp ping-pong giữa các thiết bị.
 * - Hỗ trợ ghép đôi 1-Chạm qua Deep-Link (`/start pair_xxxx`) và các lệnh điều khiển `/status`, `/list`, `/sync`.
 */
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { TelegramChatCandidate, TelegramPairingSession } from '@foldersync/shared';
import type { ConfigService } from './config-service.js';
import type { FileIndexer } from './file-indexer.js';

/** Dữ liệu một đợt đồng bộ đưa vào hàng đợi gom nhóm thông báo Telegram. */
export interface TelegramSyncBatchItem {
  deviceName: string;
  revision: number;
  zoneName?: string;
  uploadedPaths: string[];
  deletedPaths: string[];
  conflictPaths: string[];
  downloadedPaths?: string[];
  deletedLocallyPaths?: string[];
}

/** Sự kiện phát ra khi nhận tín hiệu đồng bộ từ thiết bị khác hoặc lệnh `/sync` trên Telegram. */
export interface TelegramRemoteTriggerEvent {
  revision: number;
  updatedBy: string;
}

/** Sự kiện phát ra sau khi gửi thông báo đồng bộ lên Telegram thành công. */
export interface TelegramNotificationSentEvent {
  chatId: string;
  revision: number;
  isOutboundPush: boolean;
}

/** Sự kiện phát ra khi gửi thông báo Telegram thất bại. */
export interface TelegramNotificationErrorEvent {
  chatId: string;
  error: string;
}

/** Tùy chọn cấu hình cho `TelegramService` (thời gian gom batch, chu kỳ polling, hàm fetch tùy biến khi test). */
export interface TelegramServiceOptions {
  batchWindowMs?: number;
  pollIntervalMs?: number;
  fetchImpl?: typeof fetch;
}

interface PendingZoneBatch {
  zoneName: string;
  uploaded: Set<string>;
  deleted: Set<string>;
  conflicts: Set<string>;
  downloaded: Set<string>;
  deletedLocally: Set<string>;
  latestRevision: number;
  latestDeviceName: string;
}

/**
 * Dịch vụ quản lý kết nối Telegram Bot:
 * gom và gửi thông báo đồng bộ, lắng nghe tín hiệu từ thiết bị khác và xử lý lệnh từ người dùng.
 */
export class TelegramService extends EventEmitter {
  private batchTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private isPolling = false;
  private activePairCode: string | null = null;
  private readonly recentChats = new Map<string, TelegramChatCandidate>();

  private readonly pendingByZone = new Map<string, PendingZoneBatch>();

  private readonly batchWindowMs: number;
  private readonly pollIntervalMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(
    private readonly configService: ConfigService,
    private readonly fileIndexer: FileIndexer,
    options: TelegramServiceOptions = {},
  ) {
    super();
    this.batchWindowMs = options.batchWindowMs ?? 2500;
    this.pollIntervalMs = options.pollIntervalMs ?? 5000;
    this.fetchFn = options.fetchImpl ?? fetch;
  }

  /** Bắt đầu vòng lặp polling `getUpdates` định kỳ để nhận lệnh và tín hiệu từ Telegram. */
  public start(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      void this.pollOnce();
    }, this.pollIntervalMs);
  }

  /** Dừng polling và hủy timer gom thông báo đang chờ (nếu có). */
  public stop(): void {
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /**
   * Đưa kết quả một chu kỳ đồng bộ vào hàng đợi gom nhóm (debounce theo `batchWindowMs`).
   * Giúp gộp nhiều đợt sync liên tiếp thành một tin nhắn duy nhất thay vì gửi dồn dập lên Telegram.
   */
  public queueSyncNotification(item: TelegramSyncBatchItem): void {
    const zoneKey = item.zoneName?.trim() ?? '';
    let batch = this.pendingByZone.get(zoneKey);
    if (!batch) {
      batch = {
        zoneName: zoneKey,
        uploaded: new Set<string>(),
        deleted: new Set<string>(),
        conflicts: new Set<string>(),
        downloaded: new Set<string>(),
        deletedLocally: new Set<string>(),
        latestRevision: 0,
        latestDeviceName: '',
      };
      this.pendingByZone.set(zoneKey, batch);
    }

    for (const p of item.uploadedPaths) batch.uploaded.add(p);
    for (const p of item.deletedPaths) batch.deleted.add(p);
    for (const p of item.conflictPaths) batch.conflicts.add(p);
    for (const p of item.downloadedPaths ?? []) batch.downloaded.add(p);
    for (const p of item.deletedLocallyPaths ?? []) batch.deletedLocally.add(p);

    if (item.revision >= batch.latestRevision || !batch.latestDeviceName) {
      batch.latestRevision = item.revision;
      batch.latestDeviceName = item.deviceName;
    }

    // Reset timer mỗi lần có item mới để đợi hết chuỗi thay đổi liên tiếp rồi mới xả một lần.
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
    }

    this.batchTimer = setTimeout(() => {
      this.batchTimer = null;
      void this.flushNotification();
    }, this.batchWindowMs);
  }

  /**
   * Xả toàn bộ hàng đợi thông báo đã gom và gửi thành từng tin nhắn theo từng vùng lên Telegram.
   * Phân biệt rõ thông báo đẩy thay đổi (`🔄`) với thông báo chỉ tải về (`📥`) để tránh vòng lặp kích hoạt chéo.
   */
  public async flushNotification(): Promise<boolean> {
    // Snapshot và xóa sạch hàng đợi ngay trước khi await I/O để không làm mất thay đổi mới phát sinh trong lúc gửi
    // và đảm bảo revision của vùng cũ không bị ghim sang các đợt sync sau.
    const batches = [...this.pendingByZone.values()];
    this.pendingByZone.clear();
    if (batches.length === 0) {
      return false;
    }

    const cfg = await this.configService.loadConfig();
    const token = this.resolveEffectiveToken(cfg.telegramBot.botToken);
    if (!cfg.telegramBot.enabled || !token || !cfg.telegramBot.chatId) {
      return false;
    }

    const formatPreview = (items: string[]) => {
      if (items.length === 0) return '0 file';
      const head = items.slice(0, 3).join(', ');
      const suffix = items.length > 3 ? ` (+${items.length - 3} file khác)` : '';
      return `${items.length} file (${head}${suffix})`;
    };

    let sentAny = false;
    for (const batch of batches) {
      const uploaded = [...batch.uploaded];
      const deleted = [...batch.deleted];
      const conflicts = [...batch.conflicts];
      const downloaded = [...batch.downloaded];
      const deletedLocally = [...batch.deletedLocally];
      const rev = batch.latestRevision;
      const device = batch.latestDeviceName;

      const hasOutbound = uploaded.length > 0 || deleted.length > 0 || conflicts.length > 0;
      const hasInbound = downloaded.length > 0 || deletedLocally.length > 0;
      if (!hasOutbound && !hasInbound) {
        continue;
      }

      // Chống vòng lặp ping-pong: chỉ gắn header `🔄 [FolderSync Rev #... | By: ...]` khi thiết bị thực sự đẩy thay đổi mới lên Cloud.
      // Nếu chỉ tải về/dọn file từ xa (`hasInbound`), dùng header `📥` để các thiết bị khác không hiểu nhầm là có revision mới cần sync lại.
      const lines: string[] = [
        hasOutbound
          ? `🔄 [FolderSync Rev #${rev} | By: ${device}]`
          : `📥 [FolderSync Synced #${rev} | On: ${device}]`,
      ];

      if (batch.zoneName) {
        lines.push(`🌐 Vùng đồng bộ: ${batch.zoneName}`);
      }
      if (uploaded.length > 0) {
        lines.push(`✅ Đã đẩy lên: ${formatPreview(uploaded)}`);
      }
      if (downloaded.length > 0) {
        lines.push(`📥 Đã tải về máy: ${formatPreview(downloaded)}`);
      }
      if (deleted.length > 0) {
        lines.push(`🗑️ Đã xóa: ${formatPreview(deleted)}`);
      }
      if (deletedLocally.length > 0) {
        lines.push(`🧹 Đã dọn file bị xóa từ xa: ${formatPreview(deletedLocally)}`);
      }
      if (conflicts.length > 0) {
        lines.push(`⚠️ Xung đột (đã tách bản sao an toàn): ${formatPreview(conflicts)}`);
      }
      if (hasOutbound) {
        lines.push(`📱 Các thiết bị khác có thể kiểm tra list-file.md để đồng bộ ngay!`);
      }

      try {
        await this.sendRawMessage(token, cfg.telegramBot.chatId, lines.join('\n'));
        this.emit('notificationSent', {
          chatId: cfg.telegramBot.chatId,
          revision: rev,
          isOutboundPush: hasOutbound,
        } satisfies TelegramNotificationSentEvent);
        sentAny = true;
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        this.emit('notificationError', {
          chatId: cfg.telegramBot.chatId,
          error: errorMsg,
        } satisfies TelegramNotificationErrorEvent);
      }
    }

    return sentAny;
  }

  /** Gửi ngay một cảnh báo hệ thống (ví dụ khi đầy bộ nhớ cục bộ), bỏ qua nếu Telegram chưa cấu hình/tắt. */
  public async sendSystemAlert(text: string): Promise<boolean> {
    const cfg = await this.configService.loadConfig();
    const token = this.resolveEffectiveToken(cfg.telegramBot.botToken);
    if (!cfg.telegramBot.enabled || !token || !cfg.telegramBot.chatId) {
      return false;
    }
    try {
      await this.sendRawMessage(token, cfg.telegramBot.chatId, text);
      return true;
    } catch {
      return false;
    }
  }

  /** Gửi tin nhắn kiểm tra kết nối tới Bot Token và Chat ID hiện tại (hoặc giá trị override). */
  public async sendTestMessage(botTokenOverride?: string, chatIdOverride?: string): Promise<void> {
    const cfg = await this.configService.loadConfig();
    const token = this.resolveEffectiveToken(cfg.telegramBot.botToken, botTokenOverride);
    const chatId = (chatIdOverride ?? cfg.telegramBot.chatId).trim();

    if (!token || !chatId) {
      throw new Error('Vui lòng nhập đầy đủ Telegram Bot Token và Chat ID.');
    }

    const msg = [
      `✅ [FolderSync] Kết nối Telegram Bot thành công!`,
      `💻 Thiết bị: ${cfg.deviceName}`,
      `📂 Thư mục đồng bộ: ${cfg.syncFolderPath ?? '(Chưa chọn)'}`,
    ].join('\n');

    await this.sendRawMessage(token, chatId, msg);
  }

  private resolveEffectiveToken(cfgToken: string, override?: string): string {
    return (override?.trim() || cfgToken.trim() || process.env.TELEGRAM_BOT_TOKEN?.trim() || '');
  }

  /** Gọi `/getMe` để xác thực Bot Token, lấy username của bot và lưu lại vào config. */
  public async getBotInfo(
    botTokenOverride?: string,
  ): Promise<{ username: string; firstName: string; token: string }> {
    const cfg = await this.configService.loadConfig();
    const token = this.resolveEffectiveToken(cfg.telegramBot.botToken, botTokenOverride);
    if (!token) {
      throw new Error(
        'Chưa có Telegram Bot Token (hãy thêm TELEGRAM_BOT_TOKEN vào .env hoặc dán Bot Token từ @BotFather).',
      );
    }

    const res = await this.fetchFn(`https://api.telegram.org/bot${token}/getMe`);
    if (!res.ok) {
      throw new Error(`Bot Token không hợp lệ: ${await res.text()}`);
    }

    const data = (await res.json()) as {
      ok?: boolean;
      result?: { username?: string; first_name?: string };
    };
    const username = data.result?.username;
    if (!data.ok || !username) {
      throw new Error('Không lấy được username của Telegram Bot.');
    }

    await this.configService.saveConfig({
      telegramBot: {
        botToken: token,
        botUsername: username,
      },
    });

    return {
      username,
      firstName: data.result?.first_name || username,
      token,
    };
  }

  /**
   * Tạo phiên liên kết 1-Chạm (Deep-Link Pairing):
   * Trả về URL https://t.me/<BotUsername>?start=pair_xxxx để người dùng chỉ cần bấm START trên Telegram.
   */
  public async startPairingSession(botTokenOverride?: string): Promise<TelegramPairingSession> {
    const info = await this.getBotInfo(botTokenOverride);
    const pairCode = `pair_${crypto.randomBytes(4).toString('hex')}`;
    this.activePairCode = pairCode;

    return {
      pairCode,
      botUsername: info.username,
      deepLinkUrl: `https://t.me/${info.username}?start=${pairCode}`,
      groupInviteUrl: `https://t.me/${info.username}?startgroup=${pairCode}`,
    };
  }

  private extractChatCandidate(rawChat?: {
    id?: number | string;
    type?: string;
    title?: string;
    first_name?: string;
    last_name?: string;
    username?: string;
  }): TelegramChatCandidate | null {
    if (!rawChat || rawChat.id === undefined || rawChat.id === null) return null;
    const chatId = String(rawChat.id);
    const fullName = [rawChat.first_name, rawChat.last_name].filter(Boolean).join(' ').trim();
    const baseTitle = rawChat.title || fullName || rawChat.username || `Chat ${chatId}`;
    const title =
      rawChat.username && !rawChat.title ? `${baseTitle} (@${rawChat.username})` : baseTitle;

    return {
      chatId,
      title,
      type: rawChat.type || 'private',
      username: rawChat.username,
    };
  }

  /**
   * Quét danh sách các cuộc trò chuyện / nhóm đã tương tác với Bot & kiểm tra xem người dùng đã bấm START ghép đôi chưa.
   */
  public async discoverRecentChats(botTokenOverride?: string): Promise<{
    paired: boolean;
    pairedChat?: TelegramChatCandidate;
    chats: TelegramChatCandidate[];
  }> {
    const cfg = await this.configService.loadConfig();
    const token = this.resolveEffectiveToken(cfg.telegramBot.botToken, botTokenOverride);
    if (!token) {
      return { paired: false, chats: [...this.recentChats.values()] };
    }

    const res = await this.fetchFn(`https://api.telegram.org/bot${token}/getUpdates?timeout=0`);
    if (!res.ok) {
      return { paired: false, chats: [...this.recentChats.values()] };
    }

    const data = (await res.json()) as {
      ok?: boolean;
      result?: Array<{
        update_id: number;
        message?: {
          chat?: {
            id?: number | string;
            type?: string;
            title?: string;
            first_name?: string;
            last_name?: string;
            username?: string;
          };
          text?: string;
        };
        my_chat_member?: {
          chat?: {
            id?: number | string;
            type?: string;
            title?: string;
            username?: string;
          };
        };
      }>;
    };

    let pairedChat: TelegramChatCandidate | undefined;

    if (data.ok && Array.isArray(data.result)) {
      for (const upd of data.result) {
        const rawChat = upd.message?.chat ?? upd.my_chat_member?.chat;
        const candidate = this.extractChatCandidate(rawChat);
        if (candidate) {
          this.recentChats.set(candidate.chatId, candidate);
        }

        const text = (upd.message?.text ?? '').trim();
        // Khớp mã ghép đôi `pair_xxxx` từ Deep-Link `/start pair_xxxx` (hoặc `/start` đầu tiên khi máy chưa từng gắn chatId).
        if (
          candidate &&
          this.activePairCode &&
          (text.includes(this.activePairCode) || (!cfg.telegramBot.chatId && text.startsWith('/start')))
        ) {
          pairedChat = candidate;
          this.activePairCode = null;

          await this.configService.saveConfig({
            telegramBot: {
              enabled: true,
              botToken: token,
              chatId: candidate.chatId,
              chatTitle: candidate.title,
              lastUpdateId: Math.max(cfg.telegramBot.lastUpdateId, upd.update_id),
            },
          });

          await this.sendRawMessage(
            token,
            candidate.chatId,
            [
              `🎉 [FolderSync] Đã liên kết Telegram 1-Chạm thành công!`,
              `💻 Thiết bị: ${cfg.deviceName}`,
              `💬 Kênh nhận thông báo: ${candidate.title}`,
            ].join('\n'),
          ).catch(() => undefined);

          this.emit('telegramPaired', { chat: candidate });
        }
      }
    }

    return {
      paired: Boolean(pairedChat),
      pairedChat,
      chats: [...this.recentChats.values()],
    };
  }

  /** Chọn thủ công một cuộc trò chuyện từ danh sách đã tương tác làm kênh nhận thông báo của thiết bị. */
  public async selectChat(
    chatId: string,
    chatTitle?: string,
    botTokenOverride?: string,
  ): Promise<void> {
    const info = await this.getBotInfo(botTokenOverride);
    const known = this.recentChats.get(chatId);
    const finalTitle = chatTitle || known?.title || chatId;

    await this.configService.saveConfig({
      telegramBot: {
        enabled: true,
        botToken: info.token,
        botUsername: info.username,
        chatId: chatId.trim(),
        chatTitle: finalTitle,
      },
    });
    this.activePairCode = null;

    const cfg = await this.configService.loadConfig();
    await this.sendRawMessage(
      info.token,
      chatId.trim(),
      `✅ [FolderSync] Đã chọn cuộc trò chuyện "${finalTitle}" làm kênh thông báo cho thiết bị "${cfg.deviceName}"!`,
    );
  }

  /** Ngắt liên kết kênh Telegram hiện tại và tắt thông báo tự động. */
  public async disconnect(): Promise<void> {
    this.activePairCode = null;
    await this.configService.saveConfig({
      telegramBot: {
        enabled: false,
        chatId: '',
        chatTitle: null,
      },
    });
  }

  /**
   * Thực hiện một lượt polling `/getUpdates`:
   * - Bảo vệ chống chạy chồng chéo bằng cờ `isPolling`.
   * - Nếu đang có phiên ghép đôi 1-Chạm (`activePairCode`), ưu tiên quét tin `/start pair_xxxx` ngay cả khi bot chưa ở trạng thái `enabled`.
   * - Dùng `offset = lastUpdateId + 1` để chỉ lấy các tin nhắn mới chưa xử lý.
   */
  public async pollOnce(): Promise<void> {
    if (this.isPolling) return;
    this.isPolling = true;

    try {
      const cfg = await this.configService.loadConfig();
      const token = this.resolveEffectiveToken(cfg.telegramBot.botToken);
      const { enabled, chatId, lastUpdateId } = cfg.telegramBot;

      // If waiting for 1-click pairing, run discovery/auto-pair check even before enabled
      if (this.activePairCode && token) {
        await this.discoverRecentChats(token);
        return;
      }

      if (!enabled || !token || !chatId) {
        return;
      }

      const offset = lastUpdateId > 0 ? lastUpdateId + 1 : 0;
      const url = `https://api.telegram.org/bot${token}/getUpdates?offset=${offset}&timeout=0`;
      const res = await this.fetchFn(url);
      if (!res.ok) return;

      const data = (await res.json()) as {
        ok?: boolean;
        result?: Array<{
          update_id: number;
          message?: {
            chat?: {
              id: number | string;
              type?: string;
              title?: string;
              first_name?: string;
              last_name?: string;
              username?: string;
            };
            text?: string;
          };
        }>;
      };

      if (!data.ok || !Array.isArray(data.result) || data.result.length === 0) {
        return;
      }

      let maxUpdateId = lastUpdateId;

      for (const upd of data.result) {
        if (upd.update_id > maxUpdateId) {
          maxUpdateId = upd.update_id;
        }

        const candidate = this.extractChatCandidate(upd.message?.chat);
        if (candidate) {
          this.recentChats.set(candidate.chatId, candidate);
        }

        // Chỉ xử lý tin nhắn đến từ đúng chatId đã cấu hình để tránh người lạ điều khiển bot.
        const msgChatId = String(upd.message?.chat?.id ?? '');
        const text = (upd.message?.text ?? '').trim();
        if (!text || (chatId && msgChatId !== String(chatId))) {
          continue;
        }

        await this.handleIncomingText(text, token, chatId, cfg.deviceName, cfg.syncFolderPath);
      }

      if (maxUpdateId > lastUpdateId) {
        await this.configService.saveConfig({
          telegramBot: { lastUpdateId: maxUpdateId },
        });
      }
    } catch {
      // Ignore transient network errors during background polling
    } finally {
      this.isPolling = false;
    }
  }

  /**
   * Phân tích nội dung tin nhắn đến:
   * 1. Bắt tín hiệu `🔄 [FolderSync Rev #... | By: ...]` từ thiết bị khác (bỏ qua nếu do chính máy này gửi để chống lặp).
   * 2. Xử lý các lệnh bot `/status`, `/list`, `/sync`.
   */
  private async handleIncomingText(
    text: string,
    botToken: string,
    chatId: string,
    localDeviceName: string,
    syncFolderPath: string | null,
  ): Promise<void> {
    // 1. Detect trigger header from another FolderSync device: [FolderSync Rev #15 | By: Other-PC]
    const match = text.match(/\[FolderSync Rev #(\d+)\s*\|\s*By:\s*([^\]]+)\]/);
    if (match) {
      const rev = Number.parseInt(match[1], 10);
      const senderDevice = match[2].trim();
      // Chỉ kích hoạt đồng bộ khi tên thiết bị gửi khác `localDeviceName` để tránh tự trigger chính mình.
      if (senderDevice !== localDeviceName && !Number.isNaN(rev)) {
        this.emit('remoteTrigger', {
          revision: rev,
          updatedBy: senderDevice,
        } satisfies TelegramRemoteTriggerEvent);
      }
      return;
    }

    // 2. Slash commands from user
    if (text.startsWith('/status')) {
      const cfg = await this.configService.loadConfig();
      const statusText = [
        `📊 [FolderSync Status - ${localDeviceName}]`,
        `📂 Thư mục: ${syncFolderPath ?? '(Chưa chọn)'}`,
        `🔢 Phiên bản đã đồng bộ: Rev #${cfg.lastSyncedRevision}`,
        `☁️ Google Auth: ${cfg.googleAuth.email ?? 'Chưa kết nối'}`,
      ].join('\n');
      await this.sendRawMessage(botToken, chatId, statusText);
      return;
    }

    if (text.startsWith('/list')) {
      if (!syncFolderPath) {
        await this.sendRawMessage(botToken, chatId, `⚠️ [${localDeviceName}] Chưa chọn thư mục đồng bộ.`);
        return;
      }
      const doc = await this.fileIndexer.readLocalListFile(syncFolderPath);
      const activeFiles = doc.entries.filter((e) => e.status === 'ACTIVE');
      const preview = activeFiles
        .slice(0, 15)
        .map((e) => `• ${e.relativePath} (${e.size} B)`)
        .join('\n');
      const msg = [
        `📋 [list-file.md trên ${localDeviceName} - Rev #${doc.revision}]`,
        `Tổng số file ACTIVE: ${activeFiles.length}`,
        preview || '(Trống)',
      ].join('\n');
      await this.sendRawMessage(botToken, chatId, msg);
      return;
    }

    if (text.startsWith('/sync')) {
      // Dùng `MAX_SAFE_INTEGER` để vượt qua bộ lọc `evt.revision > lastSyncedRevision` ở SyncCoordinator, ép kiểm tra Cloud ngay.
      this.emit('remoteTrigger', {
        revision: Number.MAX_SAFE_INTEGER,
        updatedBy: 'Telegram-Command',
      } satisfies TelegramRemoteTriggerEvent);
      await this.sendRawMessage(
        botToken,
        chatId,
        `⏳ [${localDeviceName}] Đang kiểm tra list-file.md và đồng bộ ngay...`,
      );
    }
  }

  private async sendRawMessage(botToken: string, chatId: string, text: string): Promise<void> {
    const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
    const res = await this.fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
      }),
    });

    if (!res.ok) {
      const errBody = await res.text();
      throw new Error(`Gửi tin nhắn Telegram thất bại: ${errBody}`);
    }
  }
}
