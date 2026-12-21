import type * as BackgroundTaskType from 'expo-background-task';
import type * as TaskManagerType from 'expo-task-manager';
import { loadMobileConfig, patchMobileConfig } from '../storage/mobile-config';
import { getPlatformFreeDiskBytes } from '../storage/platform-fs';
import { isAndroidSyncRunning, runAndroidSyncNow } from './android-sync-engine';

export const BACKGROUND_SYNC_TASK_NAME = 'FOLDERSYNC_BACKGROUND_SYNC_TASK';

interface BackgroundModules {
  BackgroundTask: typeof BackgroundTaskType;
  TaskManager: typeof TaskManagerType;
}

function loadBackgroundModules(): BackgroundModules | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const BackgroundTask = require('expo-background-task') as typeof BackgroundTaskType;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const TaskManager = require('expo-task-manager') as typeof TaskManagerType;
    if (!BackgroundTask || !TaskManager) return null;
    return { BackgroundTask, TaskManager };
  } catch {
    return null;
  }
}

async function recordBackgroundRun(
  lastStatus: 'SUCCESS' | 'SKIPPED' | 'ERROR',
  lastMessage: string,
): Promise<void> {
  const nowIso = new Date().toISOString();
  await patchMobileConfig((latest) => ({
    ...latest,
    backgroundSync: {
      ...latest.backgroundSync,
      lastRunAt: nowIso,
      lastStatus,
      lastMessage,
    },
  })).catch(() => undefined);
}

const startupMods = loadBackgroundModules();
if (startupMods) {
  try {
    const { BackgroundTask, TaskManager } = startupMods;
    if (!TaskManager.isTaskDefined(BACKGROUND_SYNC_TASK_NAME)) {
      TaskManager.defineTask(BACKGROUND_SYNC_TASK_NAME, async () => {
        try {
          if (isAndroidSyncRunning()) {
            return BackgroundTask.BackgroundTaskResult.Success;
          }

          const state = await loadMobileConfig();
          if (!state.backgroundSync.enabled) {
            await recordBackgroundRun('SKIPPED', 'Đồng bộ ngầm đang tắt.');
            return BackgroundTask.BackgroundTaskResult.Success;
          }

          const hasCloudAuth = Boolean(
            state.googleAuth.accessToken || state.googleAuth.refreshToken,
          );
          if (!hasCloudAuth) {
            await recordBackgroundRun('SKIPPED', 'Chưa kết nối tài khoản Google Drive.');
            return BackgroundTask.BackgroundTaskResult.Success;
          }

          const eligibleZones = (state.zones ?? []).filter((z) => {
            if (!z.joined || !z.localFolderPath) return false;
            const alert = state.safetyAlerts?.[z.zoneId];
            if (!alert) return true;
            if (alert.kind === 'MISSING_LOCAL_FOLDER' || alert.kind === 'MASS_DELETE_GUARD') {
              return false;
            }
            return true;
          });

          if (eligibleZones.length === 0) {
            await recordBackgroundRun('SKIPPED', 'Không có vùng sẵn sàng để đồng bộ ngầm.');
            return BackgroundTask.BackgroundTaskResult.Success;
          }

          let syncedZones = 0;
          let totalDownloaded = 0;
          let totalUploaded = 0;

          for (const zone of eligibleZones) {
            const alert = state.safetyAlerts?.[zone.zoneId];
            if (alert?.kind === 'LOW_DISK_SPACE' && zone.localFolderPath) {
              const freeBytes = await getPlatformFreeDiskBytes(zone.localFolderPath);
              const reqBytes = alert.requiredBytes ?? 0;
              if (freeBytes !== null && reqBytes > 0 && freeBytes < reqBytes) {
                continue;
              }
            }
            const res = await runAndroidSyncNow('BACKGROUND_TASK', undefined, {
              targetZoneId: zone.zoneId,
            });
            syncedZones += 1;
            totalDownloaded += res.summary.downloadedCount;
            totalUploaded += res.summary.uploadedCount;
          }

          await recordBackgroundRun(
            'SUCCESS',
            `Đã quét ${syncedZones} vùng (Tải: ${totalDownloaded}, Đẩy: ${totalUploaded}).`,
          );
          return BackgroundTask.BackgroundTaskResult.Success;
        } catch (err) {
          await recordBackgroundRun(
            'ERROR',
            err instanceof Error ? err.message : 'Lỗi đồng bộ ngầm',
          );
          return BackgroundTask.BackgroundTaskResult.Failed;
        }
      });
    }
  } catch {
    // Bỏ qua lỗi đăng ký top-level để không làm văng ứng dụng khi khởi động
  }
}

/**
 * Đồng bộ trạng thái đăng ký Background Task với hệ điều hành Android.
 * Bọc an toàn để không gây lỗi khi chạy trên Expo Go hoặc thiết bị hạn chế chạy nền.
 */
export async function syncBackgroundTaskRegistration(
  enabled: boolean,
  intervalMinutes: number,
): Promise<{ supported: boolean; registered: boolean; message: string }> {
  const mods = loadBackgroundModules();
  if (!mods) {
    return {
      supported: false,
      registered: false,
      message: 'Thiết bị hoặc bản build hiện tại chưa có native module đồng bộ ngầm.',
    };
  }

  const { BackgroundTask, TaskManager } = mods;
  const safeMinutes = Math.max(15, Number(intervalMinutes) || 15);
  try {
    const status = await BackgroundTask.getStatusAsync();
    if (status === BackgroundTask.BackgroundTaskStatus.Restricted) {
      return {
        supported: false,
        registered: false,
        message: 'Thiết bị hoặc Expo Go đang hạn chế tác vụ nền (cần bản APK cài đặt).',
      };
    }

    const alreadyRegistered = await TaskManager.isTaskRegisteredAsync(BACKGROUND_SYNC_TASK_NAME);
    if (enabled) {
      await BackgroundTask.registerTaskAsync(BACKGROUND_SYNC_TASK_NAME, {
        minimumInterval: safeMinutes,
      });
      return {
        supported: true,
        registered: true,
        message: `Đã bật đồng bộ ngầm (tối thiểu mỗi ${safeMinutes} phút).`,
      };
    }

    if (alreadyRegistered) {
      await BackgroundTask.unregisterTaskAsync(BACKGROUND_SYNC_TASK_NAME);
    }
    return {
      supported: true,
      registered: false,
      message: 'Đã tắt đồng bộ ngầm định kỳ.',
    };
  } catch (err) {
    return {
      supported: false,
      registered: false,
      message:
        err instanceof Error
          ? err.message
          : 'Không thể cấu hình đồng bộ ngầm trên môi trường hiện tại.',
    };
  }
}
