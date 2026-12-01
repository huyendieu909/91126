/**
 * Giao diện chính của ứng dụng FolderSync Mobile (React Native / Expo),
 * đồng thời chạy trực tiếp trong Android Dev Simulator trên trình duyệt qua `rn-web-shim`.
 * Bao gồm: chuyển vùng tức thì, trình duyệt file theo thư mục/tất cả, xem/sửa ảnh & text in-app,
 * Dual-Bar Progress, Safety Guard, quản lý đa vùng & thành viên, và cài đặt Google/Telegram.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  BackHandler,
  FlatList,
  Image,
  Linking,
  Modal,
  Platform,
  Pressable,
  SafeAreaView,
  ScrollView,
  StatusBar as RNStatusBar,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import {
  DEFAULT_ZONE_ID,
  DISK_SAFETY_MARGIN_BYTES,
  buildZoneSafetyAlertMessage,
  computeZoneDeleteQuorum,
  formatDiskBytes,
  formatSyncBytes,
  type FileIndexEntry,
  type ListFileDocument,
  type SwitchFolderMode,
  type SyncProgress,
  type TransferModePreference,
  type ZoneSafetyAlert,
  type ZoneSafetyResolutionAction,
} from '@foldersync/shared';
import {
  buildStandaloneGoogleAuthUrl,
  exchangeStandaloneGoogleCode,
  loadMobileConfig,
  patchMobileConfig,
  syncAuthFromDesktopBridge,
  type MobileAppState,
} from './src/storage/mobile-config';
import {
  activateAndroidZone,
  discoverAndroidZones,
  joinOrCreateAndroidZone,
  leaveAndroidZone,
  pickAndSwitchAndroidSyncFolder,
  probeAndroidLanPeers,
  readAndroidLocalListFast,
  removeAndroidZoneDevices,
  renameAndroidZone,
  resolveAndroidZoneSafetyAlert,
  runAndroidSyncNow,
  voteDeleteAndroidZone,
} from './src/services/android-sync-engine';
import {
  MissingLocalFolderError,
  deletePlatformFile,
  getMimeTypeFromFileName,
  getPlatformFreeDiskBytes,
  isWebSimulator,
  openPlatformFileExternal,
  pickAndCopyFilesToSyncFolder,
  readPlatformFileBase64,
  readPlatformFileText,
  renamePlatformFile,
  resolvePlatformFileUri,
  writePlatformFile,
  type MessengerUploadKind,
} from './src/storage/platform-fs';

/** Chuyển đổi SAF URI hoặc `devfs://` URI thành đường dẫn dễ đọc cho người dùng trên UI. */
function formatDisplayFolderPath(rawUri: string | null): string {
  if (!rawUri) return 'Chưa chọn thư mục';
  const decoded = decodeURIComponent(rawUri);
  if (decoded.startsWith('devfs://')) {
    return decoded.slice('devfs://'.length);
  }
  if (decoded.startsWith('dev-fs://')) {
    return decoded.slice('dev-fs://'.length);
  }
  const treeIdx = decoded.indexOf('/tree/');
  if (treeIdx >= 0) {
    const afterTree = decoded.slice(treeIdx + 6);
    const colonIdx = afterTree.indexOf(':');
    if (colonIdx >= 0) {
      const storage = afterTree.slice(0, colonIdx);
      const subPath = afterTree.slice(colonIdx + 1).replace(/^\/+/, '');
      const rootLabel = storage === 'primary' ? 'Bộ nhớ máy' : `Bộ nhớ (${storage})`;
      return subPath ? `${rootLabel} / ${subPath}` : rootLabel;
    }
    return afterTree;
  }
  return decoded;
}

/** Định dạng dung lượng byte sang B / KB / MB / GB để hiển thị ở danh sách tệp. */
function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  return `${(bytes / Math.pow(k, i)).toFixed(i === 0 ? 0 : 1)} ${sizes[i]}`;
}

/** Trả về icon emoji đại diện theo phần mở rộng tên tệp. */
function getFileEmoji(relativePath: string): string {
  const ext = relativePath.split('.').pop()?.toLowerCase() ?? '';
  if (['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic', 'svg', 'bmp'].includes(ext)) return '🖼️';
  if (['mp4', 'mkv', 'mov', 'avi', 'webm', 'm4v'].includes(ext)) return '🎬';
  if (['mp3', 'wav', 'flac', 'm4a', 'ogg', 'aac'].includes(ext)) return '🎵';
  if (['md', 'txt', 'pdf', 'doc', 'docx', 'rtf'].includes(ext)) return '📄';
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return '🗜️';
  if (['ts', 'tsx', 'js', 'jsx', 'json', 'py', 'html', 'css'].includes(ext)) return '💻';
  return '📎';
}

/** Kiểm tra tệp có phải định dạng ảnh hỗ trợ xem trực tiếp trong modal in-app. */
function isImageFilePath(relativePath: string): boolean {
  const ext = relativePath.split('.').pop()?.toLowerCase() ?? '';
  return ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp'].includes(ext);
}

/** Kiểm tra tệp có phải văn bản/code có thể xem và chỉnh sửa trực tiếp trong app. */
function isTextEditablePath(relativePath: string): boolean {
  const ext = relativePath.split('.').pop()?.toLowerCase() ?? '';
  return [
    'md',
    'txt',
    'json',
    'log',
    'csv',
    'ts',
    'tsx',
    'js',
    'jsx',
    'py',
    'html',
    'css',
    'yml',
    'yaml',
    'xml',
  ].includes(ext);
}

/** Component gốc của FolderSync Mobile quản lý toàn bộ state đồng bộ, vùng, trình duyệt tệp và modal. */
export default function App() {
  const [state, setState] = useState<MobileAppState | null>(null);
  const [doc, setDoc] = useState<ListFileDocument | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [pullRefreshing, setPullRefreshing] = useState(false);
  const [syncingZoneId, setSyncingZoneId] = useState<string | null>(null);
  const [probingLan, setProbingLan] = useState(false);
  const [syncProgress, setSyncProgress] = useState<SyncProgress | null>(null);
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [switchModalVisible, setSwitchModalVisible] = useState(false);
  const [switchMode, setSwitchMode] = useState<SwitchFolderMode>('POINT_ONLY');
  const [settingsModalVisible, setSettingsModalVisible] = useState(false);
  const [zonesModalVisible, setZonesModalVisible] = useState(false);
  const [zoneSearchQuery, setZoneSearchQuery] = useState('');
  const [zoneFilter, setZoneFilter] = useState<'ALL' | 'JOINED' | 'AVAILABLE'>('ALL');
  const [newZoneName, setNewZoneName] = useState('');
  const [managingMembersZoneId, setManagingMembersZoneId] = useState<string | null>(null);
  const [memberSearchQuery, setMemberSearchQuery] = useState('');
  const [selectedMembersToRemove, setSelectedMembersToRemove] = useState<string[]>([]);
  const [confirmRemoveMembers, setConfirmRemoveMembers] = useState<string[] | null>(null);
  const [removingMembers, setRemovingMembers] = useState(false);
  const [editingZoneName, setEditingZoneName] = useState(false);
  const [renameZoneDraft, setRenameZoneDraft] = useState('');
  const [renamingZone, setRenamingZone] = useState(false);
  const [confirmZoneAction, setConfirmZoneAction] = useState<'VOTE_DELETE' | 'LEAVE' | null>(null);
  const [zoneActionBusy, setZoneActionBusy] = useState(false);
  const [resolvingSafetyAction, setResolvingSafetyAction] = useState(false);
  const [confirmSafetyAction, setConfirmSafetyAction] = useState<
    'CONFIRM_REPLACE_DELETE' | 'LEAVE_ZONE' | null
  >(null);
  const [standaloneCodeInput, setStandaloneCodeInput] = useState('');
  const [pairCodeInput, setPairCodeInput] = useState('');
  const [showStandaloneBox, setShowStandaloneBox] = useState(false);
  const [localAvailablePaths, setLocalAvailablePaths] = useState<Set<string>>(new Set());
  const [authLoading, setAuthLoading] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [browseMode, setBrowseMode] = useState<'ALL' | 'FOLDER'>('ALL');
  const [currentSubDir, setCurrentSubDir] = useState('');
  const [previewFile, setPreviewFile] = useState<{
    entry: FileIndexEntry;
    kind: 'IMAGE' | 'TEXT' | 'OTHER';
    dataUri?: string;
    textContent?: string;
  } | null>(null);
  const [previewTextDraft, setPreviewTextDraft] = useState('');
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewSaving, setPreviewSaving] = useState(false);
  const [actionFile, setActionFile] = useState<FileIndexEntry | null>(null);
  const [renameInput, setRenameInput] = useState('');
  const [confirmDeleteFile, setConfirmDeleteFile] = useState(false);
  const [createFileModalVisible, setCreateFileModalVisible] = useState(false);
  const [newFileName, setNewFileName] = useState('');
  const [newFileContent, setNewFileContent] = useState('');
  const [uploadPickerVisible, setUploadPickerVisible] = useState(false);
  const [uploadingLocal, setUploadingLocal] = useState(false);

  const uriMapRef = useRef<Map<string, string>>(new Map());
  // Cache snapshot danh sách file theo từng `zoneId` để khi chuyển vùng UI hiển thị tức thì (0ms) trước khi quét lại ngầm
  const zoneViewCacheRef = useRef<
    Map<string, { doc: ListFileDocument; uriMap: Map<string, string> }>
  >(new Map());
  // Bộ đếm tuần tự chống race condition: nếu người dùng bấm chuyển vùng liên tục, kết quả quét cũ đến trễ sẽ bị bỏ qua
  const reloadSeqRef = useRef(0);
  // Tạm khóa auto-sync khi AppState quay lại `active` lúc người dùng vừa thoát khỏi system picker (SAF/ImagePicker/app ngoài)
  const suppressForegroundSyncRef = useRef(false);
  const syncingRef = useRef(false);
  const pendingSyncReasonRef = useRef<string | null>(null);
  const stateRef = useRef<MobileAppState | null>(null);
  const appStateRef = useRef(AppState.currentState);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  /**
   * Nạp lại cấu hình và quét nhanh danh sách file cục bộ cho vùng đang chọn.
   * Sử dụng `reloadSeqRef` để loại bỏ kết quả của các lần gọi cũ nếu có lần chuyển vùng mới hơn.
   */
  const reloadLocalState = useCallback(async (overrideState?: MobileAppState) => {
    const seq = ++reloadSeqRef.current;
    try {
      const loaded = overrideState ?? (await loadMobileConfig());
      if (seq !== reloadSeqRef.current) return;
      setState(loaded);

      const zoneKey = loaded.activeZoneId || 'default-zone';
      const cached = zoneViewCacheRef.current.get(zoneKey);
      if (cached) {
        uriMapRef.current = cached.uriMap;
        setLocalAvailablePaths(new Set(cached.uriMap.keys()));
        setDoc(cached.doc);
      }

      if (loaded.syncDirectoryUri) {
        const activeZoneObj = (loaded.zones ?? []).find((z) => z.zoneId === zoneKey);
        const zoneBaseline = loaded.zoneBaselines?.[zoneKey] ?? loaded.baselineHashes ?? {};
        const baselineKeys = Object.keys(zoneBaseline);
        const hasSyncedHistory =
          baselineKeys.length > 0 ||
          (activeZoneObj?.lastSyncedRevision ?? loaded.lastSyncedRevision ?? 0) > 0;

        try {
          const scanned = await readAndroidLocalListFast(loaded.syncDirectoryUri, loaded.deviceName, {
            requireExisting: hasSyncedHistory,
          });
          if (seq !== reloadSeqRef.current) return;
          zoneViewCacheRef.current.set(zoneKey, scanned);
          uriMapRef.current = scanned.uriMap;
          setLocalAvailablePaths(new Set(scanned.uriMap.keys()));
          setDoc(scanned.doc);

          if (loaded.safetyAlerts?.[zoneKey]?.kind === 'MISSING_LOCAL_FOLDER') {
            const nextAlerts = { ...(loaded.safetyAlerts ?? {}) };
            delete nextAlerts[zoneKey];
            const cleanedState = await patchMobileConfig((latest) => {
              const latestAlerts = { ...(latest.safetyAlerts ?? {}) };
              delete latestAlerts[zoneKey];
              return { ...latest, safetyAlerts: latestAlerts };
            });
            if (seq === reloadSeqRef.current) {
              setState(cleanedState);
            }
          }
        } catch (err) {
          if (seq !== reloadSeqRef.current) return;
          if (err instanceof MissingLocalFolderError) {
            const zoneName = activeZoneObj?.zoneName || zoneKey;
            const alert: ZoneSafetyAlert = {
              zoneId: zoneKey,
              zoneName,
              localFolderPath: loaded.syncDirectoryUri,
              kind: 'MISSING_LOCAL_FOLDER',
              detectedAt: new Date().toISOString(),
              message: buildZoneSafetyAlertMessage(
                'MISSING_LOCAL_FOLDER',
                zoneName,
                baselineKeys.length,
                baselineKeys.length,
                0,
              ),
              baselineCount: baselineKeys.length,
              missingCount: baselineKeys.length,
              addedCount: 0,
              sampleMissingPaths: baselineKeys.slice(0, 10),
              sampleAddedPaths: [],
            };
            const nextState = await patchMobileConfig((latest) => ({
              ...latest,
              safetyAlerts: {
                ...(latest.safetyAlerts ?? {}),
                [zoneKey]: alert,
              },
            }));
            if (seq === reloadSeqRef.current) {
              zoneViewCacheRef.current.delete(zoneKey);
              setState(nextState);
              setDoc(null);
              setStatusMessage(`⚠️ ${alert.message}`);
            }
            return;
          }
          throw err;
        }
      } else {
        setDoc(null);
      }
    } catch (err) {
      if (seq !== reloadSeqRef.current) return;
      setStatusMessage(
        `⚠️ Không thể đọc toàn bộ thư mục: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }, []);

  /** Chuyển vùng đang hoạt động với cập nhật lạc quan (optimistic) từ `zoneViewCacheRef` để không bị giật lag. */
  const handleSwitchActiveZone = useCallback(
    async (zoneId: string, zoneName?: string) => {
      const curState = stateRef.current;
      if (!curState || zoneId === (curState.activeZoneId || 'default-zone')) {
        return;
      }
      const target = (curState.zones ?? []).find((z) => z.zoneId === zoneId && z.joined);
      if (!target || !target.localFolderPath) {
        throw new Error('Vùng này chưa được chọn thư mục trên điện thoại.');
      }

      // Phản hồi UI tức thì (0ms) từ cache trước khi đọc ngầm & tránh lag khi bấm chuyển vùng liên tục
      setCurrentSubDir('');
      const optimisticState: MobileAppState = {
        ...curState,
        activeZoneId: zoneId,
        syncDirectoryUri: target.localFolderPath,
        lastSyncedRevision: target.lastSyncedRevision,
        lastSyncedAt: target.lastSyncedAt,
      };
      setState(optimisticState);

      const cached = zoneViewCacheRef.current.get(zoneId);
      if (cached) {
        uriMapRef.current = cached.uriMap;
        setLocalAvailablePaths(new Set(cached.uriMap.keys()));
        setDoc(cached.doc);
      }

      setStatusMessage(`✅ Đã chuyển sang vùng "${zoneName ?? target.zoneName}".`);

      try {
        const updated = await activateAndroidZone(zoneId);
        await reloadLocalState(updated);
      } catch (err) {
        setStatusMessage(
          `❌ ${err instanceof Error ? err.message : 'Không thể chuyển vùng'}`,
        );
      }
    },
    [reloadLocalState],
  );

  const probeLanStatusSilently = useCallback(async () => {
    const cur = stateRef.current;
    if (!cur || (!cur.googleAuth.accessToken && !cur.googleAuth.refreshToken)) return;
    if ((cur.transferMode ?? 'AUTO') === 'CLOUD_ONLY') return;
    try {
      const res = await probeAndroidLanPeers();
      setState((prev) =>
        prev ? { ...prev, lastTransferStatus: res.transferStatus } : res.updatedState,
      );
    } catch {
      // Bỏ qua lỗi dò LAN nền
    }
  }, []);

  useEffect(() => {
    void (async () => {
      await reloadLocalState();
      void probeLanStatusSilently();
    })();
  }, [reloadLocalState, probeLanStatusSilently]);

  /** Kích hoạt một chu kỳ đồng bộ 2 chiều chạy nền không khóa thao tác UI và tự chạy bù nếu phát sinh thay đổi giữa chừng. */
  const handleSyncNow = useCallback(async (reason = 'MANUAL') => {
    if (syncingRef.current) {
      // Xếp hàng lý do mới nhất (VD vừa sửa/tải file trong lúc sync) để tự chạy tiếp ngay sau khi xong
      pendingSyncReasonRef.current = reason;
      return;
    }
    const targetZoneId = stateRef.current?.activeZoneId || DEFAULT_ZONE_ID;
    syncingRef.current = true;
    setSyncing(true);
    setSyncingZoneId(targetZoneId);
    setSyncProgress(null);
    setStatusMessage('⏳ Đang đồng bộ nền...');
    try {
      const res = await runAndroidSyncNow(reason, (progress) => {
        setSyncProgress(progress);
        if (progress?.message) {
          setStatusMessage(`⏳ ${progress.message}`);
        }
      });
      const fresh = await loadMobileConfig();
      const currentViewingZoneId = stateRef.current?.activeZoneId || DEFAULT_ZONE_ID;
      const isSameViewingZone = currentViewingZoneId === res.zoneId;

      if (res.pausedAlert) {
        zoneViewCacheRef.current.delete(res.zoneId);
        if (isSameViewingZone) {
          setState(fresh);
          setStatusMessage(`⚠️ ${res.pausedAlert.message}`);
        } else {
          setState((prev) =>
            prev
              ? {
                  ...prev,
                  zones: fresh.zones,
                  safetyAlerts: fresh.safetyAlerts,
                  lastTransferStatus: fresh.lastTransferStatus,
                }
              : fresh,
          );
        }
      } else {
        zoneViewCacheRef.current.set(res.zoneId, {
          doc: res.document,
          uriMap: res.uriMap,
        });
        if (isSameViewingZone) {
          uriMapRef.current = res.uriMap;
          setLocalAvailablePaths(new Set(res.uriMap.keys()));
          setDoc(res.document);
          setState(fresh);
        } else {
          // Người dùng đã chuyển sang vùng khác trong lúc đồng bộ nền -> giữ nguyên màn hình vùng mới
          setState((prev) =>
            prev
              ? {
                  ...prev,
                  zones: fresh.zones,
                  safetyAlerts: fresh.safetyAlerts,
                  lanAuthSecret: fresh.lanAuthSecret,
                  lastTransferStatus: fresh.lastTransferStatus,
                }
              : fresh,
          );
        }
        const transportTag =
          res.summary.transportUsed === 'LAN'
            ? ' ⚡ LAN'
            : res.summary.transportUsed === 'MIXED'
              ? ' ⚡+☁️'
              : '';
        setStatusMessage(
          `✅ Đồng bộ xong${transportTag} Rev #${res.summary.revision} (Tải về: ${res.summary.downloadedCount}, Đẩy lên: ${res.summary.uploadedCount}, Xung đột: ${res.summary.conflictsCount})`,
        );
      }
    } catch (err) {
      setStatusMessage(`❌ ${err instanceof Error ? err.message : 'Lỗi đồng bộ'}`);
    } finally {
      syncingRef.current = false;
      setSyncingZoneId(null);
      setSyncProgress(null);
      setSyncing(false);
      if (pendingSyncReasonRef.current) {
        const queuedReason = pendingSyncReasonRef.current;
        pendingSyncReasonRef.current = null;
        setTimeout(() => {
          void handleSyncNow(queuedReason);
        }, 80);
      }
    }
  }, []);

  /** Xử lý các nút hành động trên thẻ Safety Guard (`MISSING_LOCAL_FOLDER` / `MASS_DELETE_GUARD`). */
  const handleResolveSafetyAlert = useCallback(
    async (alert: ZoneSafetyAlert, action: ZoneSafetyResolutionAction) => {
      if (resolvingSafetyAction || syncingRef.current) return;
      const usesPicker = action === 'RECREATE_AND_RESTORE' || action === 'REBIND_FOLDER';
      // Khóa foreground auto-sync trong lúc mở SAF picker để tránh chạy đồng bộ trùng khi quay lại app
      if (usesPicker) {
        suppressForegroundSyncRef.current = true;
      }
      setResolvingSafetyAction(true);
      try {
        const res = await resolveAndroidZoneSafetyAlert(alert.zoneId, action, (p) => {
          setSyncProgress(p);
          if (p?.message) {
            setStatusMessage(`⏳ ${p.message}`);
          }
        });
        if (res.cancelled) {
          setStatusMessage('ℹ️ Đã hủy chọn lại thư mục.');
          return;
        }
        setConfirmSafetyAction(null);
        setState(res.updatedState);

        if (action === 'LEAVE_ZONE') {
          zoneViewCacheRef.current.delete(alert.zoneId);
          await reloadLocalState(res.updatedState);
          setStatusMessage(`👋 Đã rời khỏi vùng "${alert.zoneName}".`);
          return;
        }

        if (res.pausedAlert) {
          setDoc(res.document ?? null);
          setStatusMessage(`⚠️ ${res.pausedAlert.message}`);
          return;
        }

        if (res.document && res.uriMap) {
          const zKey = res.updatedState.activeZoneId || 'default-zone';
          zoneViewCacheRef.current.set(zKey, { doc: res.document, uriMap: res.uriMap });
          uriMapRef.current = res.uriMap;
          setDoc(res.document);
        }
        setStatusMessage(
          res.summary
            ? `✅ Đã xử lý an toàn & đồng bộ xong Rev #${res.summary.revision} (Tải về: ${res.summary.downloadedCount}, Đẩy lên: ${res.summary.uploadedCount}).`
            : `✅ Đã xử lý cảnh báo vùng "${alert.zoneName}".`,
        );
      } catch (err) {
        setStatusMessage(
          `❌ ${err instanceof Error ? err.message : 'Không thể xử lý cảnh báo an toàn'}`,
        );
        setConfirmSafetyAction(null);
      } finally {
        setSyncProgress(null);
        setResolvingSafetyAction(false);
        if (usesPicker) {
          setTimeout(() => {
            suppressForegroundSyncRef.current = false;
          }, 400);
        }
      }
    },
    [reloadLocalState, resolvingSafetyAction],
  );

  // Tự động đồng bộ khi người dùng mở lại app từ nền (ví dụ sau khi bấm thông báo Telegram),
  // bỏ qua nếu đang khóa `suppressForegroundSyncRef` do vừa quay lại từ SAF/ImagePicker/app ngoài.
  // Auto-sync when user opens app from background (e.g., after tapping Telegram notification)
  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextAppState) => {
      const prev = appStateRef.current;
      appStateRef.current = nextAppState;
      const curState = stateRef.current;
      if (
        prev !== 'active' &&
        nextAppState === 'active' &&
        !suppressForegroundSyncRef.current &&
        curState?.syncDirectoryUri &&
        (curState?.googleAuth.accessToken || curState?.googleAuth.refreshToken)
      ) {
        void probeLanStatusSilently();
        if (!syncingRef.current) {
          const activeZ = curState.activeZoneId || DEFAULT_ZONE_ID;
          const activeAlert = curState.safetyAlerts?.[activeZ];
          if (activeAlert?.kind === 'LOW_DISK_SPACE') {
            void (async () => {
              const freeBytes = await getPlatformFreeDiskBytes(curState.syncDirectoryUri!);
              const neededBytes = activeAlert.requiredBytes ?? DISK_SAFETY_MARGIN_BYTES;
              if (freeBytes !== null && freeBytes >= neededBytes) {
                void handleSyncNow('DISK_SPACE_RECOVERED');
              }
            })();
          } else {
            void handleSyncNow('APP_FOREGROUND');
          }
        }
      }
    });
    return () => sub.remove();
  }, [handleSyncNow, probeLanStatusSilently]);

  // Chặn nút Back vật lý trên Android để lùi về thư mục cha khi đang duyệt ở chế độ `FOLDER` và không có modal nào mở
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      const hasOpenModal =
        zonesModalVisible ||
        switchModalVisible ||
        settingsModalVisible ||
        previewFile !== null ||
        actionFile !== null ||
        createFileModalVisible ||
        uploadPickerVisible;

      if (!hasOpenModal && browseMode === 'FOLDER' && currentSubDir) {
        const parts = currentSubDir.split('/');
        parts.pop();
        setCurrentSubDir(parts.join('/'));
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [
    zonesModalVisible,
    switchModalVisible,
    settingsModalVisible,
    previewFile,
    actionFile,
    createFileModalVisible,
    uploadPickerVisible,
    browseMode,
    currentSubDir,
  ]);

  const handleSyncAuthFromPc = async () => {
    if (!state) return;
    setAuthLoading(true);
    try {
      const updated = await syncAuthFromDesktopBridge(
        state.desktopBridgeUrl,
        state,
        pairCodeInput,
      );
      setState(updated);
      setPairCodeInput('');
      setStatusMessage(
        `✅ Đã nhận khóa Google (${updated.googleAuth.email || 'Đã kết nối'}) & Telegram! Từ giờ có thể dùng 4G/5G độc lập.`,
      );
      setSettingsModalVisible(false);
    } catch (err) {
      setStatusMessage(`❌ ${err instanceof Error ? err.message : 'Lỗi kết nối PC'}`);
    } finally {
      setAuthLoading(false);
    }
  };

  const handleOpenStandaloneBrowserAuth = async () => {
    if (!state) return;
    setShowStandaloneBox(true);
    const url = buildStandaloneGoogleAuthUrl(state);
    await Linking.openURL(url);
  };

  const handleExchangeStandaloneCode = async () => {
    if (!state) return;
    setAuthLoading(true);
    try {
      const updated = await exchangeStandaloneGoogleCode(standaloneCodeInput, state);
      setState(updated);
      setStandaloneCodeInput('');
      setShowStandaloneBox(false);
      setStatusMessage(
        `✅ Đăng nhập Google độc lập thành công (${updated.googleAuth.email || 'Đã kết nối'})!`,
      );
      setSettingsModalVisible(false);
    } catch (err) {
      setStatusMessage(`❌ ${err instanceof Error ? err.message : 'Lỗi xác thực mã Google'}`);
    } finally {
      setAuthLoading(false);
    }
  };

  const handlePickInitialFolder = async () => {
    suppressForegroundSyncRef.current = true;
    try {
      const picked = await pickAndSwitchAndroidSyncFolder('POINT_ONLY');
      if (picked) {
        setState(picked.updatedState);
        await reloadLocalState();
      }
    } catch (err) {
      setStatusMessage(`❌ Lỗi chọn thư mục: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      suppressForegroundSyncRef.current = false;
    }
  };

  const handleConfirmSwitchFolder = async () => {
    setSwitchModalVisible(false);
    suppressForegroundSyncRef.current = true;
    try {
      const picked = await pickAndSwitchAndroidSyncFolder(switchMode);
      if (picked) {
        setState(picked.updatedState);
        setStatusMessage(
          switchMode === 'COPY_EXISTING'
            ? `✅ Đã đổi thư mục và copy ${picked.copiedCount} file sang nơi mới.`
            : '✅ Đã chuyển sang thư mục đồng bộ mới.',
        );
        await reloadLocalState();
      }
    } catch (err) {
      setStatusMessage(`❌ Lỗi đổi thư mục: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      suppressForegroundSyncRef.current = false;
    }
  };

  const handleOpenFile = async (entry: FileIndexEntry) => {
    if (!state?.syncDirectoryUri) return;
    const resolvedUri = await resolvePlatformFileUri(
      state.syncDirectoryUri,
      uriMapRef.current,
      entry.relativePath,
    );
    if (!resolvedUri) {
      setStatusMessage(
        `⏳ File "${entry.relativePath}" chưa tải về điện thoại (đang chờ máy khác đồng bộ). Hãy đợi đồng bộ xong hoặc bấm Đồng bộ ngay!`,
      );
      return;
    }
    setLocalAvailablePaths(new Set(uriMapRef.current.keys()));

    if (isImageFilePath(entry.relativePath)) {
      setPreviewLoading(true);
      setPreviewFile({ entry, kind: 'IMAGE' });
      try {
        const b64 = await readPlatformFileBase64(
          state.syncDirectoryUri,
          resolvedUri,
          entry.relativePath,
        );
        const mime = getMimeTypeFromFileName(entry.relativePath);
        setPreviewFile({
          entry,
          kind: 'IMAGE',
          dataUri: `data:${mime};base64,${b64}`,
        });
      } catch (err) {
        setPreviewFile(null);
        setStatusMessage(
          `❌ Không thể mở ảnh: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        setPreviewLoading(false);
      }
      return;
    }

    if (isTextEditablePath(entry.relativePath)) {
      setPreviewLoading(true);
      setPreviewFile({ entry, kind: 'TEXT', textContent: '' });
      setPreviewTextDraft('');
      try {
        const txt = await readPlatformFileText(
          state.syncDirectoryUri,
          resolvedUri,
          entry.relativePath,
        );
        setPreviewFile({ entry, kind: 'TEXT', textContent: txt });
        setPreviewTextDraft(txt);
      } catch (err) {
        setPreviewFile(null);
        setStatusMessage(
          `❌ Không thể đọc file: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        setPreviewLoading(false);
      }
      return;
    }

    await handleOpenExternal(entry);
  };

  const handleOpenExternal = async (entry: FileIndexEntry) => {
    if (!state?.syncDirectoryUri) return;
    const resolvedUri = await resolvePlatformFileUri(
      state.syncDirectoryUri,
      uriMapRef.current,
      entry.relativePath,
    );
    if (!resolvedUri) {
      setStatusMessage(
        `⏳ File "${entry.relativePath}" chưa tải về điện thoại (đang chờ máy khác đồng bộ). Hãy đợi đồng bộ xong hoặc bấm Đồng bộ ngay!`,
      );
      return;
    }
    suppressForegroundSyncRef.current = true;
    try {
      await openPlatformFileExternal(state.syncDirectoryUri, resolvedUri, entry.relativePath);
    } catch (err) {
      setStatusMessage(
        `❌ Không mở được bằng app ngoài: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setTimeout(() => {
        suppressForegroundSyncRef.current = false;
      }, 400);
    }
  };

  const handleSavePreviewText = async () => {
    if (!state?.syncDirectoryUri || !previewFile || previewFile.kind !== 'TEXT') return;
    setPreviewSaving(true);
    const hasCloudAuth = Boolean(state.googleAuth.accessToken || state.googleAuth.refreshToken);
    try {
      await writePlatformFile(
        state.syncDirectoryUri,
        uriMapRef.current,
        previewFile.entry.relativePath,
        previewTextDraft,
        false,
      );
      await reloadLocalState();
      setPreviewFile(null);
      setStatusMessage(
        hasCloudAuth
          ? `✅ Đã lưu "${previewFile.entry.relativePath}", đang tự đồng bộ lên Cloud...`
          : `✅ Đã lưu "${previewFile.entry.relativePath}". Bấm Đồng bộ ngay để đẩy lên PC!`,
      );
      if (hasCloudAuth) {
        void handleSyncNow('FILE_SAVED');
      }
    } catch (err) {
      setStatusMessage(
        `❌ Lỗi lưu file: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setPreviewSaving(false);
    }
  };

  const handleRenameActionFile = async () => {
    if (!state?.syncDirectoryUri || !actionFile) return;
    const trimmed = renameInput.trim().replace(/^\/+/, '');
    if (!trimmed || trimmed === actionFile.relativePath) {
      setActionFile(null);
      return;
    }
    const hasCloudAuth = Boolean(state.googleAuth.accessToken || state.googleAuth.refreshToken);
    try {
      await renamePlatformFile(
        state.syncDirectoryUri,
        uriMapRef.current,
        actionFile.relativePath,
        trimmed,
      );
      await reloadLocalState();
      setActionFile(null);
      setStatusMessage(
        hasCloudAuth
          ? `✅ Đã đổi tên thành "${trimmed}", đang tự đồng bộ lên Cloud...`
          : `✅ Đã đổi tên thành "${trimmed}".`,
      );
      if (hasCloudAuth) {
        void handleSyncNow('FILE_RENAMED');
      }
    } catch (err) {
      setStatusMessage(
        `❌ Lỗi đổi tên file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const handleDeleteActionFile = async () => {
    if (!state?.syncDirectoryUri || !actionFile) return;
    const hasCloudAuth = Boolean(state.googleAuth.accessToken || state.googleAuth.refreshToken);
    const deletedName = actionFile.relativePath;
    try {
      const fileUri = uriMapRef.current.get(deletedName);
      await deletePlatformFile(state.syncDirectoryUri, fileUri, deletedName);
      uriMapRef.current.delete(deletedName);
      await reloadLocalState();
      setActionFile(null);
      setConfirmDeleteFile(false);
      setStatusMessage(
        hasCloudAuth
          ? `🗑️ Đã xóa "${deletedName}" khỏi điện thoại, đang tự đồng bộ xóa lên Cloud...`
          : `🗑️ Đã xóa "${deletedName}" khỏi điện thoại.`,
      );
      if (hasCloudAuth) {
        void handleSyncNow('FILE_DELETED');
      }
    } catch (err) {
      setStatusMessage(
        `❌ Lỗi xóa file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const handleCreateNewFile = async () => {
    if (!state?.syncDirectoryUri) return;
    const rawName = newFileName.trim().replace(/^\/+/, '');
    if (!rawName) return;
    const hasCloudAuth = Boolean(state.googleAuth.accessToken || state.googleAuth.refreshToken);
    const targetRelPath =
      browseMode === 'FOLDER' && currentSubDir && !rawName.includes('/')
        ? `${currentSubDir}/${rawName}`
        : rawName;
    try {
      await writePlatformFile(
        state.syncDirectoryUri,
        uriMapRef.current,
        targetRelPath,
        newFileContent,
        false,
      );
      await reloadLocalState();
      setNewFileName('');
      setNewFileContent('');
      setCreateFileModalVisible(false);
      setStatusMessage(
        hasCloudAuth
          ? `✅ Đã tạo file "${targetRelPath}", đang tự đồng bộ lên Cloud...`
          : `✅ Đã tạo file "${targetRelPath}".`,
      );
      if (hasCloudAuth) {
        void handleSyncNow('FILE_CREATED');
      }
    } catch (err) {
      setStatusMessage(
        `❌ Lỗi tạo file mới: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const handlePickUploadFiles = async (kind: MessengerUploadKind) => {
    if (!state?.syncDirectoryUri) return;
    setUploadPickerVisible(false);
    setUploadingLocal(true);
    suppressForegroundSyncRef.current = true;
    let copied: string[] = [];
    try {
      setStatusMessage('⏳ Đang chép file từ máy vào thư mục đồng bộ...');
      copied = await pickAndCopyFilesToSyncFolder({
        directoryUri: state.syncDirectoryUri,
        uriMap: uriMapRef.current,
        targetSubDir: browseMode === 'FOLDER' ? currentSubDir : '',
        kind,
      });
      if (copied.length > 0) {
        await reloadLocalState();
        setStatusMessage(`📤 Đã thêm ${copied.length} file, đang tự đồng bộ lên Cloud...`);
      } else {
        setStatusMessage('');
      }
    } catch (err) {
      setStatusMessage(
        `❌ Lỗi chọn file: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setUploadingLocal(false);
      if (copied.length > 0) {
        suppressForegroundSyncRef.current = false;
      } else {
        setTimeout(() => {
          suppressForegroundSyncRef.current = false;
        }, 400);
      }
    }

    if (copied.length > 0) {
      void handleSyncNow('MOBILE_UPLOAD');
    }
  };

  const refreshZonesFromCloudSilently = useCallback(async () => {
    const cur = stateRef.current;
    if (!cur?.googleAuth.accessToken && !cur?.googleAuth.refreshToken) return;
    try {
      const updated = await discoverAndroidZones();
      setState((prev) => (prev ? { ...prev, zones: updated.zones } : updated));
    } catch {
      // Bỏ qua lỗi mạng tạm thời khi tự động làm mới danh sách thành viên
    }
  }, []);

  if (!state) {
    return (
      <SafeAreaView style={styles.centered}>
        <ActivityIndicator color="#6366f1" size="large" />
      </SafeAreaView>
    );
  }

  // First-Run Onboarding Screen on Android
  if (!state.syncDirectoryUri) {
    return (
      <SafeAreaView style={styles.container}>
        <StatusBar style="light" />
        <View style={styles.onboardingCard}>
          <Text style={styles.badge}>Thiết lập lần đầu · Android</Text>
          <Text style={styles.title}>FolderSync Mobile</Text>
          <Text style={styles.subtitle}>
            Chọn một thư mục trên điện thoại để đồng bộ tự động với Linux & Windows qua list-file.md
          </Text>

          <Text style={styles.label}>1. Tên thiết bị Android</Text>
          <TextInput
            style={styles.input}
            value={state.deviceName}
            onChangeText={(txt) => setState({ ...state, deviceName: txt })}
            onBlur={() =>
              void patchMobileConfig((latest) => ({ ...latest, deviceName: state.deviceName }))
            }
            placeholder="Android-Phone"
            placeholderTextColor="#64748b"
          />

          <Text style={styles.label}>2. Chọn thư mục đồng bộ</Text>
          <TouchableOpacity style={styles.primaryBtn} onPress={() => void handlePickInitialFolder()}>
            <Text style={styles.primaryBtnText}>📂 Chọn thư mục trên máy Android</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  const activeEntries: FileIndexEntry[] = (doc?.entries ?? []).filter(
    (e) => e.status === 'ACTIVE',
  );
  const filteredEntries: FileIndexEntry[] = searchQuery.trim()
    ? activeEntries.filter((e) =>
        e.relativePath.toLowerCase().includes(searchQuery.trim().toLowerCase()),
      )
    : activeEntries;
  const joinedZones = (state.zones ?? []).filter((z) => z.joined && z.localFolderPath);
  const allZonesCount = (state.zones ?? []).length;
  const joinedZonesCount = (state.zones ?? []).filter((z) => z.joined).length;
  const availableZonesCount = allZonesCount - joinedZonesCount;
  const sortedModalZones = [...(state.zones ?? [])].sort((a, b) => {
    const aActive = a.zoneId === state.activeZoneId && a.joined ? 0 : a.joined ? 1 : 2;
    const bActive = b.zoneId === state.activeZoneId && b.joined ? 0 : b.joined ? 1 : 2;
    if (aActive !== bActive) return aActive - bActive;
    return a.zoneName.localeCompare(b.zoneName);
  });
  const normalizedZoneSearch = zoneSearchQuery.trim().toLowerCase();
  const filteredModalZones = sortedModalZones.filter((z) => {
    if (zoneFilter === 'JOINED' && !z.joined) return false;
    if (zoneFilter === 'AVAILABLE' && z.joined) return false;
    if (!normalizedZoneSearch) return true;
    const haystack = [
      z.zoneName,
      z.zoneId,
      z.description ?? '',
      z.localFolderPath ? formatDisplayFolderPath(z.localFolderPath) : '',
      ...(z.memberDevices ?? []),
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(normalizedZoneSearch);
  });
  const closeZonesModal = () => {
    setZonesModalVisible(false);
    setZoneSearchQuery('');
    setZoneFilter('ALL');
    setManagingMembersZoneId(null);
    setMemberSearchQuery('');
    setSelectedMembersToRemove([]);
    setConfirmRemoveMembers(null);
    setEditingZoneName(false);
    setConfirmZoneAction(null);
  };

  const openZonesModal = () => {
    setZonesModalVisible(true);
    void refreshZonesFromCloudSilently();
  };

  const openManageZoneScreen = (zone: { zoneId: string; zoneName: string }) => {
    setManagingMembersZoneId(zone.zoneId);
    setMemberSearchQuery('');
    setSelectedMembersToRemove([]);
    setConfirmRemoveMembers(null);
    setEditingZoneName(false);
    setRenameZoneDraft(zone.zoneName);
    setConfirmZoneAction(null);
    void refreshZonesFromCloudSilently();
  };
  const managingZoneObj = managingMembersZoneId
    ? (state.zones ?? []).find((z) => z.zoneId === managingMembersZoneId) ?? null
    : null;
  const sortedManagingMembers = managingZoneObj
    ? [...(managingZoneObj.memberDevices ?? [])].sort((a, b) => {
        if (a === state.deviceName) return -1;
        if (b === state.deviceName) return 1;
        return a.localeCompare(b);
      })
    : [];
  const normalizedMemberSearch = memberSearchQuery.trim().toLowerCase();
  const filteredManagingMembers = normalizedMemberSearch
    ? sortedManagingMembers.filter((d) => d.toLowerCase().includes(normalizedMemberSearch))
    : sortedManagingMembers;
  const removableFilteredMembers = filteredManagingMembers.filter((d) => d !== state.deviceName);
  const allFilteredMembersSelected =
    removableFilteredMembers.length > 0 &&
    removableFilteredMembers.every((d) => selectedMembersToRemove.includes(d));

  const handleConfirmRemoveMembers = async () => {
    if (!managingZoneObj || !confirmRemoveMembers || confirmRemoveMembers.length === 0) return;
    const targetZoneId = managingZoneObj.zoneId;
    const targetZoneName = managingZoneObj.zoneName;
    setRemovingMembers(true);
    try {
      const res = await removeAndroidZoneDevices(targetZoneId, confirmRemoveMembers);
      setState(res.updatedState);
      setSelectedMembersToRemove([]);
      setConfirmRemoveMembers(null);
      if (res.zoneDeleted) {
        zoneViewCacheRef.current.delete(targetZoneId);
        setManagingMembersZoneId(null);
        await reloadLocalState(res.updatedState);
        setStatusMessage(
          `🗑️ Vùng "${targetZoneName}" đã đủ đồng thuận xóa >= 2/3 sau khi gỡ thành viên và đã được gỡ khỏi Cloud (file trên máy vẫn giữ nguyên).`,
        );
      } else {
        await reloadLocalState(res.updatedState);
        setStatusMessage(
          `✅ Đã gỡ ${res.removedDevices.length} thiết bị khỏi "${targetZoneName}" · Tự hủy ${res.purgedRelayCount} file tạm & dọn ${res.purgedTombstoneCount} dòng DELETED.`,
        );
      }
    } catch (err) {
      setStatusMessage(`❌ ${err instanceof Error ? err.message : 'Không thể gỡ thiết bị'}`);
      setConfirmRemoveMembers(null);
    } finally {
      setRemovingMembers(false);
    }
  };

  const handleSaveZoneRename = async () => {
    if (!managingZoneObj) return;
    const trimmed = renameZoneDraft.trim();
    if (!trimmed || trimmed === managingZoneObj.zoneName) {
      setEditingZoneName(false);
      return;
    }
    setRenamingZone(true);
    try {
      const updated = await renameAndroidZone(managingZoneObj.zoneId, trimmed);
      setState(updated);
      setEditingZoneName(false);
      setStatusMessage(`✅ Đã đổi tên vùng thành "${trimmed}".`);
    } catch (err) {
      setStatusMessage(`❌ ${err instanceof Error ? err.message : 'Không thể đổi tên vùng'}`);
    } finally {
      setRenamingZone(false);
    }
  };

  const handleConfirmZoneDeleteVote = async (approve: boolean) => {
    if (!managingZoneObj) return;
    const targetZoneId = managingZoneObj.zoneId;
    const targetZoneName = managingZoneObj.zoneName;
    setZoneActionBusy(true);
    try {
      const res = await voteDeleteAndroidZone(targetZoneId, approve);
      setState(res.updatedState);
      setConfirmZoneAction(null);
      if (res.deleted) {
        zoneViewCacheRef.current.delete(targetZoneId);
        setManagingMembersZoneId(null);
        await reloadLocalState(res.updatedState);
        setStatusMessage(
          `🗑️ Vùng "${targetZoneName}" đã đạt ${res.quorum.voteCount}/${res.quorum.requiredVotes} đồng thuận (>= 2/3) và đã được xóa khỏi Cloud (file trên máy vẫn giữ nguyên).`,
        );
      } else {
        setStatusMessage(
          approve
            ? `🗳️ Đã gửi phiếu đồng ý xóa "${targetZoneName}" (${res.quorum.voteCount}/${res.quorum.requiredVotes}).`
            : `↩️ Đã rút lại phiếu xóa "${targetZoneName}" (${res.quorum.voteCount}/${res.quorum.requiredVotes}).`,
        );
      }
    } catch (err) {
      setStatusMessage(`❌ ${err instanceof Error ? err.message : 'Không thể gửi phiếu xóa vùng'}`);
      setConfirmZoneAction(null);
    } finally {
      setZoneActionBusy(false);
    }
  };

  const handleConfirmLeaveZone = async () => {
    if (!managingZoneObj) return;
    const targetZoneId = managingZoneObj.zoneId;
    const targetZoneName = managingZoneObj.zoneName;
    setZoneActionBusy(true);
    try {
      const updated = await leaveAndroidZone(targetZoneId);
      setState(updated);
      setConfirmZoneAction(null);
      setManagingMembersZoneId(null);
      await reloadLocalState(updated);
      setStatusMessage(`👋 Đã rời khỏi vùng "${targetZoneName}".`);
    } catch (err) {
      setStatusMessage(`❌ ${err instanceof Error ? err.message : 'Không thể rời vùng'}`);
      setConfirmZoneAction(null);
    } finally {
      setZoneActionBusy(false);
    }
  };
  const activeZoneId = state.activeZoneId || DEFAULT_ZONE_ID;
  const activeZoneObj = (state.zones ?? []).find((z) => z.zoneId === activeZoneId);
  const activeZoneTitle = activeZoneObj?.zoneName || state.activeZoneId || 'default-zone';
  const activeSafetyAlert = state.safetyAlerts?.[activeZoneId] ?? null;
  const isGoogleConnected = Boolean(
    state.googleAuth.accessToken || state.googleAuth.refreshToken,
  );
  type ExplorerItem =
    | { type: 'DIR'; name: string; fullPath: string; count: number }
    | { type: 'FILE'; entry: FileIndexEntry };

  const explorerItems: ExplorerItem[] = (() => {
    if (browseMode === 'ALL' || searchQuery.trim()) {
      return filteredEntries.map((entry) => ({ type: 'FILE', entry }));
    }
    const prefix = currentSubDir ? `${currentSubDir}/` : '';
    const folderCounts = new Map<string, number>();
    const filesHere: FileIndexEntry[] = [];
    for (const e of activeEntries) {
      if (prefix && !e.relativePath.startsWith(prefix)) continue;
      const rest = prefix ? e.relativePath.slice(prefix.length) : e.relativePath;
      const slashIdx = rest.indexOf('/');
      if (slashIdx >= 0) {
        const dirName = rest.slice(0, slashIdx);
        folderCounts.set(dirName, (folderCounts.get(dirName) ?? 0) + 1);
      } else {
        filesHere.push(e);
      }
    }
    const dirItems: ExplorerItem[] = [...folderCounts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, count]) => ({
        type: 'DIR',
        name,
        fullPath: prefix ? `${prefix}${name}` : name,
        count,
      }));
    const fileItems: ExplorerItem[] = filesHere.map((entry) => ({ type: 'FILE', entry }));
    return [...dirItems, ...fileItems];
  })();

  const statusBannerStyle = statusMessage.startsWith('❌') || statusMessage.startsWith('⚠️')
    ? styles.statusBannerError
    : statusMessage.startsWith('✅')
      ? styles.statusBannerSuccess
      : styles.statusBannerInfo;

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar style="light" />

      {/* Header */}
      <View style={styles.header}>
        <View style={styles.headerInfo}>
          <View style={styles.headerTitleRow}>
            <Text style={styles.headerTitle}>FolderSync</Text>
            <View
              style={[
                styles.statusBadge,
                isGoogleConnected ? styles.statusBadgeOk : styles.statusBadgeWarn,
              ]}
            >
              <Text
                style={isGoogleConnected ? styles.statusBadgeTextOk : styles.statusBadgeTextWarn}
              >
                {isGoogleConnected ? '● Cloud OK' : '● Chưa kết nối'}
              </Text>
            </View>
            <TouchableOpacity
              style={[
                styles.transportChip,
                state.lastTransferStatus?.activeTransport === 'LAN' && styles.transportChipLan,
              ]}
              onPress={() => setSettingsModalVisible(true)}
            >
              <Text
                style={[
                  styles.transportChipText,
                  state.lastTransferStatus?.activeTransport === 'LAN' &&
                    styles.transportChipTextLan,
                ]}
              >
                {(state.transferMode ?? 'AUTO') === 'CLOUD_ONLY'
                  ? '☁️ Drive'
                  : state.lastTransferStatus?.activeTransport === 'LAN'
                    ? '⚡ LAN'
                    : (state.transferMode ?? 'AUTO') === 'LAN_ONLY'
                      ? '📡 Chỉ LAN'
                      : '☁️ Drive'}
              </Text>
            </TouchableOpacity>
          </View>
          <Text style={styles.headerSub} numberOfLines={1}>
            📱 {state.deviceName} · Rev #{doc?.revision ?? state.lastSyncedRevision}
            {isGoogleConnected && state.googleAuth.email ? ` · ${state.googleAuth.email}` : ''}
          </Text>
        </View>
        <TouchableOpacity
          style={styles.headerSettingsBtn}
          onPress={() => setSettingsModalVisible(true)}
        >
          <Text style={styles.secondaryBtnText}>⚙️</Text>
        </TouchableOpacity>
      </View>

      {/* Quick 1-Tap Horizontal Zone Pills */}
      <View style={styles.zonePillsBar}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.zonePillsScroll}
        >
          {joinedZones.map((z) => {
            const isSelected = z.zoneId === (state.activeZoneId || 'default-zone');
            const hasAlert = Boolean(state.safetyAlerts?.[z.zoneId]);
            return (
              <TouchableOpacity
                key={z.zoneId}
                style={[styles.zonePill, isSelected && styles.zonePillActive]}
                onPress={() => void handleSwitchActiveZone(z.zoneId, z.zoneName)}
              >
                <Text style={[styles.zonePillText, isSelected && styles.zonePillTextActive]}>
                  {hasAlert ? '⚠️ ' : isSelected ? '✨ ' : '📁 '}
                  {z.zoneName}
                </Text>
              </TouchableOpacity>
            );
          })}
          <TouchableOpacity
            style={styles.zonePillAdd}
            onPress={openZonesModal}
          >
            <Text style={styles.zonePillAddText}>🌐 + Vùng</Text>
          </TouchableOpacity>
        </ScrollView>
      </View>

      {/* Current Folder & Sync Trigger Card */}
      <View style={styles.card}>
        <View style={styles.cardHeaderRow}>
          <Text style={styles.sectionLabel}>VÙNG: {activeZoneTitle.toUpperCase()}</Text>
          <Text style={styles.fileCountPill}>{activeEntries.length} file</Text>
        </View>
        <Text style={styles.folderUri} numberOfLines={2}>
          📁 {formatDisplayFolderPath(state.syncDirectoryUri)}
        </Text>

        <TouchableOpacity
          style={styles.fullWidthPrimaryBtn}
          disabled={syncing}
          onPress={() => void handleSyncNow('MANUAL')}
        >
          <Text style={styles.primaryBtnText}>
            {syncing ? '🔄 Đang đồng bộ nền...' : '🔄 Đồng bộ ngay'}
          </Text>
        </TouchableOpacity>

        {(syncing || syncProgress) &&
          (() => {
            const overallTotal = syncProgress?.overallTotal ?? syncProgress?.total ?? 0;
            const overallCurrent = syncProgress?.overallCurrent ?? syncProgress?.current ?? 0;
            const overallPercent = syncProgress?.overallPercent ?? syncProgress?.percent ?? 0;
            const overallBytesTotal = syncProgress?.overallBytesTotal ?? 0;
            const overallBytesDone = syncProgress?.overallBytesDone ?? 0;
            const fileBytesTotal = syncProgress?.fileBytesTotal ?? 0;
            const fileBytesDone = syncProgress?.fileBytesDone ?? 0;
            const filePercent =
              syncProgress?.filePercent ??
              (fileBytesTotal > 0
                ? Math.min(100, Math.round((fileBytesDone / fileBytesTotal) * 100))
                : overallPercent);
            // Hiển thị Dual-Bar Progress khi có từ 2 tác vụ trở lên (Thanh Tổng + Thanh File đang truyền tải)
            const showDualBars = overallTotal > 1;
            const syncingZoneLabel = syncingZoneId
              ? (state.zones ?? []).find((z) => z.zoneId === syncingZoneId)?.zoneName ||
                syncingZoneId
              : null;

            return (
              <View style={styles.progressWrap}>
                <View style={styles.progressBgHintRow}>
                  <Text style={styles.progressBgHintText} numberOfLines={1}>
                    {syncingZoneLabel && syncingZoneId !== (state.activeZoneId || DEFAULT_ZONE_ID)
                      ? `Đang đồng bộ nền vùng "${syncingZoneLabel}" · Vẫn thao tác bình thường`
                      : 'Đang đồng bộ nền · Bạn vẫn có thể thao tác bình thường'}
                  </Text>
                  {syncProgress?.transport ? (
                    <Text
                      style={[
                        styles.progressTransportTag,
                        syncProgress.transport === 'LAN' && styles.progressTransportTagLan,
                      ]}
                    >
                      {syncProgress.transport === 'LAN' ? '⚡ LAN' : '☁️ Drive'}
                    </Text>
                  ) : null}
                </View>
                {showDualBars ? (
                  <>
                    {/* Thanh 1: Tiến độ tổng */}
                    <View style={styles.progressMetaRow}>
                      <View style={styles.progressBadgeRow}>
                        <View style={styles.progressBadgeWrap}>
                          <Text style={styles.progressBadgeText}>Tổng</Text>
                        </View>
                        <Text style={styles.progressText} numberOfLines={1}>
                          {overallCurrent}/{overallTotal} file
                        </Text>
                      </View>
                      <Text style={styles.progressPercent}>
                        {overallBytesTotal > 0
                          ? `${formatSyncBytes(overallBytesDone)} / ${formatSyncBytes(overallBytesTotal)} (${overallPercent}%)`
                          : `${overallPercent}%`}
                      </Text>
                    </View>
                    <View style={styles.progressTrack}>
                      <View
                        style={[
                          styles.progressFill,
                          { width: `${Math.max(2, overallPercent)}%` },
                        ]}
                      />
                    </View>

                    {/* Thanh 2: File đang thực hiện */}
                    {syncProgress?.currentPath && syncProgress.phase !== 'FINALIZING' ? (
                      <View style={styles.progressDivider}>
                        <View style={styles.progressMetaRow}>
                          <Text style={styles.progressFileTitle} numberOfLines={1}>
                            {syncProgress.message || 'Đang xử lý...'}
                          </Text>
                          <Text style={styles.progressFilePercent}>
                            {fileBytesTotal > 0
                              ? `${formatSyncBytes(fileBytesDone)} / ${formatSyncBytes(fileBytesTotal)} (${filePercent}%)`
                              : `${filePercent}%`}
                          </Text>
                        </View>
                        <Text style={styles.progressPath} numberOfLines={1}>
                          {syncProgress.currentPath}
                        </Text>
                        <View style={styles.progressSubTrack}>
                          <View
                            style={[
                              styles.progressSubFill,
                              { width: `${Math.max(2, filePercent)}%` },
                            ]}
                          />
                        </View>
                      </View>
                    ) : (
                      <Text style={styles.progressPath} numberOfLines={1}>
                        {syncProgress?.message || 'Đang hoàn tất đồng bộ...'}
                      </Text>
                    )}
                  </>
                ) : (
                  <>
                    <View style={styles.progressMetaRow}>
                      <Text style={styles.progressText} numberOfLines={1}>
                        {syncProgress?.message || 'Đang xử lý đồng bộ...'}
                      </Text>
                      <Text style={styles.progressPercent}>
                        {overallTotal > 0
                          ? fileBytesTotal > 0
                            ? `${formatSyncBytes(fileBytesDone)} / ${formatSyncBytes(fileBytesTotal)} (${filePercent}%)`
                            : `${overallCurrent}/${overallTotal} (${overallPercent}%)`
                          : syncProgress?.phase === 'SCANNING'
                            ? 'Quét...'
                            : '...'}
                      </Text>
                    </View>
                    {syncProgress?.currentPath ? (
                      <Text style={styles.progressPath} numberOfLines={1}>
                        {syncProgress.currentPath}
                      </Text>
                    ) : null}
                    <View style={styles.progressTrack}>
                      <View
                        style={[
                          styles.progressFill,
                          {
                            width: `${
                              overallTotal > 0
                                ? Math.max(2, fileBytesTotal > 0 ? filePercent : overallPercent)
                                : syncing
                                  ? 100
                                  : 0
                            }%`,
                            opacity: overallTotal > 0 ? 1 : syncing ? 0.35 : 0,
                          },
                        ]}
                      />
                    </View>
                  </>
                )}
              </View>
            );
          })()}

        <View style={styles.rowGap}>
          <TouchableOpacity
            style={[styles.secondaryBtn, { flex: 1 }]}
            onPress={openZonesModal}
          >
            <Text style={styles.secondaryBtnText}>🌐 Quản lý vùng</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={[styles.secondaryBtn, { flex: 1 }]}
            onPress={() => setSwitchModalVisible(true)}
          >
            <Text style={styles.secondaryBtnText}>📂 Đổi thư mục</Text>
          </TouchableOpacity>
        </View>

        {statusMessage ? (
          <View style={[styles.statusBanner, statusBannerStyle]}>
            <Text style={styles.statusText}>{statusMessage}</Text>
          </View>
        ) : null}
      </View>

      {/* Thẻ cảnh báo Safety Guard khi mất thư mục cục bộ hoặc phát hiện xóa hàng loạt bất thường */}
      {/* Safety Alert Card when Missing Local Folder or Mass Delete Guard is triggered */}
      {activeSafetyAlert ? (
        <View style={styles.safetyAlertCard}>
          <Text style={styles.safetyAlertTitle}>
            {activeSafetyAlert.kind === 'MISSING_LOCAL_FOLDER'
              ? `⚠️ Mất thư mục vùng "${activeSafetyAlert.zoneName}"`
              : activeSafetyAlert.kind === 'LOW_DISK_SPACE'
                ? `💾 Đầy bộ nhớ — "${activeSafetyAlert.zoneName}"`
                : `🛡️ Chặn xóa hàng loạt — "${activeSafetyAlert.zoneName}"`}
          </Text>
          <Text style={styles.safetyAlertBody}>{activeSafetyAlert.message}</Text>
          {activeSafetyAlert.kind === 'LOW_DISK_SPACE' ? (
            <Text style={[styles.fileMeta, { color: '#fcd34d', marginBottom: 4 }]}>
              Còn trống: {formatDiskBytes(activeSafetyAlert.availableBytes)} · Cần tối thiểu:{' '}
              {formatDiskBytes(activeSafetyAlert.requiredBytes)}
            </Text>
          ) : null}
          {activeSafetyAlert.kind === 'LOW_DISK_SPACE' &&
          (activeSafetyAlert.blockedPaths?.length ?? 0) > 0 ? (
            <Text style={[styles.fileMeta, { color: '#fde68a', marginBottom: 4 }]} numberOfLines={2}>
              Chờ tải ({activeSafetyAlert.blockedPaths!.length}):{' '}
              {activeSafetyAlert.blockedPaths!.slice(0, 4).join(', ')}
            </Text>
          ) : null}
          {activeSafetyAlert.sampleMissingPaths.length > 0 ? (
            <Text style={[styles.fileMeta, { color: '#fcd34d', marginBottom: 4 }]} numberOfLines={2}>
              Đã mất ({activeSafetyAlert.missingCount}):{' '}
              {activeSafetyAlert.sampleMissingPaths.slice(0, 4).join(', ')}
            </Text>
          ) : null}
          {activeSafetyAlert.sampleAddedPaths.length > 0 ? (
            <Text style={[styles.fileMeta, { color: '#6ee7b7', marginBottom: 6 }]} numberOfLines={2}>
              Mới thêm ({activeSafetyAlert.addedCount}):{' '}
              {activeSafetyAlert.sampleAddedPaths.slice(0, 4).join(', ')}
            </Text>
          ) : null}

          {confirmSafetyAction === 'CONFIRM_REPLACE_DELETE' ? (
            <View style={[styles.confirmBox, { marginTop: 6, marginBottom: 4 }]}>
              <Text style={styles.confirmTitle}>
                Xác nhận xóa {activeSafetyAlert.missingCount} file cũ trên Cloud & mọi máy khác?
              </Text>
              <View style={styles.rowGap}>
                <TouchableOpacity
                  style={[styles.secondaryBtn, { flex: 1, paddingVertical: 8 }]}
                  disabled={resolvingSafetyAction}
                  onPress={() => setConfirmSafetyAction(null)}
                >
                  <Text style={styles.secondaryBtnText}>Hủy</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.dangerSolidBtn, { flex: 1, paddingVertical: 8 }]}
                  disabled={resolvingSafetyAction}
                  onPress={() =>
                    void handleResolveSafetyAlert(activeSafetyAlert, 'CONFIRM_REPLACE_DELETE')
                  }
                >
                  <Text style={styles.primaryBtnText}>
                    {resolvingSafetyAction ? 'Đang xử lý...' : 'Đồng bộ xóa'}
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          ) : null}

          {confirmSafetyAction === 'LEAVE_ZONE' ? (
            <View style={[styles.confirmBox, { marginTop: 6, marginBottom: 4 }]}>
              <Text style={styles.confirmTitle}>
                Rời khỏi vùng &ldquo;{activeSafetyAlert.zoneName}&rdquo;?
              </Text>
              <View style={styles.rowGap}>
                <TouchableOpacity
                  style={[styles.secondaryBtn, { flex: 1, paddingVertical: 8 }]}
                  disabled={resolvingSafetyAction}
                  onPress={() => setConfirmSafetyAction(null)}
                >
                  <Text style={styles.secondaryBtnText}>Hủy</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.zoneLeaveBtn, { flex: 1, paddingVertical: 8 }]}
                  disabled={resolvingSafetyAction}
                  onPress={() => void handleResolveSafetyAlert(activeSafetyAlert, 'LEAVE_ZONE')}
                >
                  <Text style={styles.primaryBtnText}>
                    {resolvingSafetyAction ? 'Đang rời...' : 'Xác nhận rời'}
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          ) : null}

          {activeSafetyAlert.kind === 'MISSING_LOCAL_FOLDER' ? (
            <View style={[styles.rowGap, { marginTop: 6 }]}>
              <TouchableOpacity
                style={[styles.primaryBtn, { flex: 1, paddingVertical: 8 }]}
                disabled={resolvingSafetyAction}
                onPress={() =>
                  void handleResolveSafetyAlert(activeSafetyAlert, 'RECREATE_AND_RESTORE')
                }
              >
                <Text style={[styles.primaryBtnText, { fontSize: 11 }]} numberOfLines={1}>
                  {isWebSimulator() ? '🔄 Tạo lại & Khôi phục' : '📂 Chọn lại & Khôi phục'}
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.secondaryBtn, { paddingVertical: 8, paddingHorizontal: 10 }]}
                disabled={resolvingSafetyAction}
                onPress={() => void handleResolveSafetyAlert(activeSafetyAlert, 'REBIND_FOLDER')}
              >
                <Text style={[styles.secondaryBtnText, { fontSize: 11 }]} numberOfLines={1}>
                  Đổi thư mục
                </Text>
              </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.dangerOutlineBtn, { paddingVertical: 8, paddingHorizontal: 10 }]}
                  disabled={resolvingSafetyAction}
                  onPress={() => setConfirmSafetyAction('LEAVE_ZONE')}
                >
                  <Text style={[styles.dangerBtnText, { fontSize: 11 }]} numberOfLines={1}>
                    Rời vùng
                  </Text>
                </TouchableOpacity>
              </View>
            ) : activeSafetyAlert.kind === 'LOW_DISK_SPACE' ? (
              <View style={[styles.rowGap, { marginTop: 6 }]}>
                <TouchableOpacity
                  style={[styles.primaryBtn, { flex: 1, paddingVertical: 8 }]}
                  disabled={resolvingSafetyAction}
                  onPress={() =>
                    void handleResolveSafetyAlert(activeSafetyAlert, 'RETRY_AFTER_FREE_SPACE')
                  }
                >
                  <Text style={[styles.primaryBtnText, { fontSize: 11 }]} numberOfLines={1}>
                    {resolvingSafetyAction ? 'Đang kiểm tra...' : '🔄 Thử lại'}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.secondaryBtn, { paddingVertical: 8, paddingHorizontal: 10 }]}
                  disabled={resolvingSafetyAction}
                  onPress={() => void handleResolveSafetyAlert(activeSafetyAlert, 'REBIND_FOLDER')}
                >
                  <Text style={[styles.secondaryBtnText, { fontSize: 11 }]} numberOfLines={1}>
                    Đổi thư mục
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.dangerOutlineBtn, { paddingVertical: 8, paddingHorizontal: 10 }]}
                  disabled={resolvingSafetyAction}
                  onPress={() => setConfirmSafetyAction('LEAVE_ZONE')}
                >
                  <Text style={[styles.dangerBtnText, { fontSize: 11 }]} numberOfLines={1}>
                    Rời vùng
                  </Text>
                </TouchableOpacity>
              </View>
            ) : (
            <View style={[styles.rowGap, { marginTop: 6 }]}>
              <TouchableOpacity
                style={[styles.primaryBtn, { flex: 1, paddingVertical: 8 }]}
                disabled={resolvingSafetyAction}
                onPress={() =>
                  void handleResolveSafetyAlert(activeSafetyAlert, 'RESTORE_MISSING_KEEP_NEW')
                }
              >
                <Text style={[styles.primaryBtnText, { fontSize: 11 }]} numberOfLines={1}>
                  🔀 Khôi phục file cũ & Giữ file mới
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.dangerSolidBtn, { paddingVertical: 8, paddingHorizontal: 10 }]}
                disabled={resolvingSafetyAction}
                onPress={() => setConfirmSafetyAction('CONFIRM_REPLACE_DELETE')}
              >
                <Text style={[styles.primaryBtnText, { fontSize: 11 }]} numberOfLines={1}>
                  🗑️ Xóa thay thế
                </Text>
              </TouchableOpacity>
            </View>
          )}
        </View>
      ) : null}

      {/* list-file.md File Explorer */}
      <View style={[styles.card, { flex: 1, marginBottom: 0 }]}>
        <View style={styles.explorerHeaderRow}>
          <Text style={styles.sectionLabel} numberOfLines={1}>
            TỆP · {activeZoneTitle.toUpperCase()} ({filteredEntries.length})
          </Text>
          <View style={styles.explorerActionsRow}>
            <TouchableOpacity
              style={styles.miniChipBtn}
              onPress={() => {
                setBrowseMode((prev) => (prev === 'ALL' ? 'FOLDER' : 'ALL'));
                setCurrentSubDir('');
              }}
            >
              <Text style={styles.miniChipText}>
                {browseMode === 'FOLDER' ? '📋 Tất cả' : '📁 Thư mục'}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.miniChipBtn}
              onPress={() => {
                setNewFileName('');
                setNewFileContent('');
                setCreateFileModalVisible(true);
              }}
            >
              <Text style={styles.miniChipText}>+ Tạo file</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.miniChipBtn, styles.miniChipPrimary]}
              disabled={uploadingLocal}
              onPress={() => setUploadPickerVisible(true)}
            >
              <Text style={styles.miniChipPrimaryText}>
                {uploadingLocal ? '⏳ Đang thêm...' : '📤 Tải lên'}
              </Text>
            </TouchableOpacity>
          </View>
        </View>

        {browseMode === 'FOLDER' && !searchQuery.trim() && currentSubDir ? (
          <View style={styles.breadcrumbBar}>
            <TouchableOpacity
              style={styles.breadcrumbChip}
              onPress={() => setCurrentSubDir('')}
            >
              <Text style={styles.breadcrumbText}>🏠 Gốc</Text>
            </TouchableOpacity>
            {currentSubDir.split('/').map((seg, idx, arr) => {
              const targetPath = arr.slice(0, idx + 1).join('/');
              const isLast = idx === arr.length - 1;
              return (
                <React.Fragment key={targetPath}>
                  <Text style={styles.breadcrumbSep}>/</Text>
                  <TouchableOpacity
                    style={[styles.breadcrumbChip, isLast && styles.breadcrumbChipActive]}
                    onPress={() => setCurrentSubDir(targetPath)}
                  >
                    <Text style={styles.breadcrumbText}>{seg}</Text>
                  </TouchableOpacity>
                </React.Fragment>
              );
            })}
          </View>
        ) : null}

        {activeEntries.length > 0 && (
          <View style={styles.searchBox}>
            <TextInput
              style={styles.searchInput}
              value={searchQuery}
              onChangeText={setSearchQuery}
              placeholder="🔍 Tìm nhanh tên file..."
              placeholderTextColor="#64748b"
            />
            {searchQuery.length > 0 && (
              <TouchableOpacity
                style={styles.searchClearBtn}
                onPress={() => setSearchQuery('')}
              >
                <Text style={styles.searchClearText}>✕</Text>
              </TouchableOpacity>
            )}
          </View>
        )}

        <FlatList
          data={explorerItems}
          keyExtractor={(item) =>
            item.type === 'DIR' ? `dir:${item.fullPath}` : `file:${item.entry.relativePath}`
          }
          refreshing={pullRefreshing}
          onRefresh={() => {
            setPullRefreshing(true);
            void handleSyncNow('PULL_TO_REFRESH');
            setTimeout(() => setPullRefreshing(false), 300);
          }}
          ListEmptyComponent={
            <Text style={styles.emptyText}>
              {searchQuery.trim()
                ? 'Không tìm thấy file nào khớp từ khóa.'
                : 'Chưa có file nào trong vùng này. Kéo xuống hoặc bấm "+ Tạo file"!'}
            </Text>
          }
          renderItem={({ item }) => {
            if (item.type === 'DIR') {
              return (
                <TouchableOpacity
                  style={styles.fileRow}
                  onPress={() => setCurrentSubDir(item.fullPath)}
                >
                  <View style={[styles.fileIconBadge, styles.dirIconBadge]}>
                    <Text style={styles.fileIconText}>📁</Text>
                  </View>
                  <View style={{ flex: 1, marginRight: 8 }}>
                    <Text style={styles.fileName} numberOfLines={1}>
                      {item.name}
                    </Text>
                    <Text style={styles.fileMeta}>{item.count} tệp bên trong</Text>
                  </View>
                  <Text style={styles.dirChevron}>›</Text>
                </TouchableOpacity>
              );
            }

            const entry = item.entry;
            const displayName =
              browseMode === 'FOLDER' && currentSubDir && !searchQuery.trim()
                ? entry.relativePath.slice(currentSubDir.length + 1)
                : entry.relativePath;

            return (
              <TouchableOpacity
                style={styles.fileRow}
                onPress={() => void handleOpenFile(entry)}
                onLongPress={() => {
                  setActionFile(entry);
                  setRenameInput(entry.relativePath);
                  setConfirmDeleteFile(false);
                }}
              >
                <View style={styles.fileIconBadge}>
                  <Text style={styles.fileIconText}>{getFileEmoji(entry.relativePath)}</Text>
                </View>
                <View style={{ flex: 1, marginRight: 8 }}>
                  <Text style={styles.fileName} numberOfLines={2}>
                    {displayName}
                  </Text>
                  <Text style={styles.fileMeta} numberOfLines={1}>
                    {formatBytes(entry.size)} · Bởi {entry.updatedBy}
                    {!localAvailablePaths.has(entry.relativePath) ? ' · ☁️ Chờ tải' : ''}
                  </Text>
                </View>
                <TouchableOpacity
                  style={styles.fileMoreBtn}
                  onPress={() => {
                    setActionFile(entry);
                    setRenameInput(entry.relativePath);
                    setConfirmDeleteFile(false);
                  }}
                >
                  <Text style={styles.fileMoreText}>⋮</Text>
                </TouchableOpacity>
              </TouchableOpacity>
            );
          }}
        />
      </View>

      {/* Multi-Zone Sync Network Modal */}
      <Modal
        visible={zonesModalVisible}
        transparent
        animationType="slide"
        onRequestClose={() => {
          if (managingMembersZoneId) {
            setManagingMembersZoneId(null);
            setMemberSearchQuery('');
            setSelectedMembersToRemove([]);
            setConfirmRemoveMembers(null);
            setEditingZoneName(false);
            setConfirmZoneAction(null);
            return;
          }
          closeZonesModal();
        }}
      >
        <View style={styles.modalBackdrop}>
          <ScrollView style={styles.modalScroll} contentContainerStyle={styles.modalCard}>
            {managingZoneObj ? (
              <>
                {/* Top Navigation Bar */}
                <View style={styles.modalHeaderRow}>
                  <TouchableOpacity
                    style={styles.miniChipBtn}
                    onPress={() => {
                      setManagingMembersZoneId(null);
                      setMemberSearchQuery('');
                      setSelectedMembersToRemove([]);
                      setConfirmRemoveMembers(null);
                      setEditingZoneName(false);
                      setConfirmZoneAction(null);
                    }}
                  >
                    <Text style={styles.miniChipText}>← Danh sách vùng</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.modalCloseBtn} onPress={closeZonesModal}>
                    <Text style={styles.modalCloseText}>✕</Text>
                  </TouchableOpacity>
                </View>

                {/* Clickable Zone Title -> Inline Rename */}
                {editingZoneName ? (
                  <View style={styles.zoneRenameBox}>
                    <TextInput
                      style={[styles.input, { marginBottom: 8 }]}
                      value={renameZoneDraft}
                      onChangeText={setRenameZoneDraft}
                      placeholder="Nhập tên vùng mới..."
                      placeholderTextColor="#64748b"
                    />
                    <View style={styles.rowGap}>
                      <TouchableOpacity
                        style={[styles.secondaryBtn, { flex: 1, paddingVertical: 8 }]}
                        disabled={renamingZone}
                        onPress={() => setEditingZoneName(false)}
                      >
                        <Text style={styles.secondaryBtnText}>Hủy</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        style={[styles.primaryBtn, { flex: 1, paddingVertical: 8 }]}
                        disabled={renamingZone || !renameZoneDraft.trim()}
                        onPress={() => void handleSaveZoneRename()}
                      >
                        <Text style={styles.primaryBtnText}>
                          {renamingZone ? 'Đang lưu...' : '💾 Lưu tên vùng'}
                        </Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                ) : (
                  <TouchableOpacity
                    style={styles.zoneTitleTapBtn}
                    onPress={() => {
                      setRenameZoneDraft(managingZoneObj.zoneName);
                      setEditingZoneName(true);
                    }}
                  >
                    <View style={styles.rowGap}>
                      <Text style={[styles.modalTitle, { flex: 1, marginBottom: 0 }]} numberOfLines={2}>
                        {managingZoneObj.zoneName}
                      </Text>
                      <Text style={{ fontSize: 15 }}>✏️</Text>
                    </View>
                    <Text style={styles.fileMeta}>
                      Nhấn vào tên vùng để đổi tên · Mã: {managingZoneObj.zoneId}
                    </Text>
                  </TouchableOpacity>
                )}

                <Text style={[styles.label, { marginTop: 12, marginBottom: 6 }]}>
                  Thành viên ({sortedManagingMembers.length}):
                </Text>

                <View style={[styles.searchBox, { marginTop: 0, marginBottom: 8 }]}>
                  <TextInput
                    style={styles.searchInput}
                    value={memberSearchQuery}
                    onChangeText={setMemberSearchQuery}
                    placeholder="🔍 Tìm tên thiết bị..."
                    placeholderTextColor="#64748b"
                  />
                  {memberSearchQuery ? (
                    <TouchableOpacity
                      style={styles.searchClearBtn}
                      onPress={() => setMemberSearchQuery('')}
                    >
                      <Text style={styles.searchClearText}>✕</Text>
                    </TouchableOpacity>
                  ) : null}
                </View>

                {removableFilteredMembers.length > 0 ? (
                  <View style={[styles.rowGap, { marginBottom: 10 }]}>
                    <TouchableOpacity
                      style={styles.miniChipBtn}
                      onPress={() => {
                        if (allFilteredMembersSelected) {
                          setSelectedMembersToRemove((prev) =>
                            prev.filter((d) => !removableFilteredMembers.includes(d)),
                          );
                        } else {
                          setSelectedMembersToRemove((prev) =>
                            Array.from(new Set([...prev, ...removableFilteredMembers])),
                          );
                        }
                      }}
                    >
                      <Text style={styles.miniChipText}>
                        {allFilteredMembersSelected
                          ? '☑️ Bỏ chọn lọc'
                          : `☐ Chọn tất cả lọc (${removableFilteredMembers.length})`}
                      </Text>
                    </TouchableOpacity>
                    {selectedMembersToRemove.length > 0 ? (
                      <TouchableOpacity
                        style={[
                          styles.dangerOutlineBtn,
                          { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 8 },
                        ]}
                        disabled={removingMembers}
                        onPress={() => setConfirmRemoveMembers([...selectedMembersToRemove])}
                      >
                        <Text style={[styles.dangerBtnText, { fontSize: 11 }]}>
                          🗑️ Gỡ đã chọn ({selectedMembersToRemove.length})
                        </Text>
                      </TouchableOpacity>
                    ) : null}
                  </View>
                ) : null}

                {confirmRemoveMembers && confirmRemoveMembers.length > 0 ? (
                  <View style={styles.confirmBox}>
                    <Text style={styles.confirmTitle}>
                      Xác nhận gỡ {confirmRemoveMembers.length} thiết bị khỏi &ldquo;
                      {managingZoneObj.zoneName}&rdquo;?
                    </Text>
                    <Text style={styles.fileMeta} numberOfLines={3}>
                      {confirmRemoveMembers.slice(0, 6).join(', ')}
                      {confirmRemoveMembers.length > 6
                        ? ` và ${confirmRemoveMembers.length - 6} máy khác`
                        : ''}
                    </Text>
                    <View style={[styles.rowGap, { marginTop: 10 }]}>
                      <TouchableOpacity
                        style={[styles.secondaryBtn, { flex: 1, paddingVertical: 8 }]}
                        disabled={removingMembers}
                        onPress={() => setConfirmRemoveMembers(null)}
                      >
                        <Text style={styles.secondaryBtnText}>Hủy</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        style={[styles.dangerSolidBtn, { flex: 1, paddingVertical: 8 }]}
                        disabled={removingMembers}
                        onPress={() => void handleConfirmRemoveMembers()}
                      >
                        <Text style={styles.primaryBtnText}>
                          {removingMembers ? 'Đang gỡ...' : 'Xác nhận gỡ'}
                        </Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                ) : null}

                {filteredManagingMembers.length === 0 ? (
                  <View style={styles.zoneEmptyBox}>
                    <Text style={styles.fileMeta}>Không có thiết bị nào khớp bộ lọc.</Text>
                  </View>
                ) : (
                  filteredManagingMembers.map((dev) => {
                    const isSelf = dev === state.deviceName;
                    const checked = selectedMembersToRemove.includes(dev);
                    const votedDelete = (managingZoneObj.deleteVotes ?? []).includes(dev);
                    return (
                      <View
                        key={dev}
                        style={[
                          styles.memberRowCard,
                          isSelf && styles.modeOptionSelected,
                          checked && styles.memberRowSelected,
                        ]}
                      >
                        <TouchableOpacity
                          style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8 }}
                          disabled={isSelf || removingMembers}
                          onPress={() => {
                            setSelectedMembersToRemove((prev) =>
                              checked ? prev.filter((x) => x !== dev) : [...prev, dev],
                            );
                          }}
                        >
                          <Text style={{ fontSize: 14 }}>
                            {isSelf ? '📱' : checked ? '☑️' : '☐'}
                          </Text>
                          <View style={{ flex: 1 }}>
                            <Text style={styles.modeTitle} numberOfLines={1}>
                              {dev}
                            </Text>
                            {votedDelete ? (
                              <Text style={{ color: '#fbbf24', fontSize: 10, fontWeight: '600' }}>
                                🗳️ Đồng ý xóa vùng
                              </Text>
                            ) : null}
                          </View>
                          {isSelf ? (
                            <Text style={styles.selfBadgeText}>Máy này</Text>
                          ) : null}
                        </TouchableOpacity>
                        {!isSelf ? (
                          <TouchableOpacity
                            style={styles.memberRemoveSolidBtn}
                            disabled={removingMembers}
                            onPress={() => setConfirmRemoveMembers([dev])}
                          >
                            <Text style={styles.memberRemoveSolidText}>Gỡ</Text>
                          </TouchableOpacity>
                        ) : null}
                      </View>
                    );
                  })
                )}

                {/* Hai nút đáy đúng wireframe: Xóa vùng (>= 2/3) & Rời vùng */}
                {(() => {
                  const isDefault = managingZoneObj.zoneId === DEFAULT_ZONE_ID;
                  const quorum = computeZoneDeleteQuorum(
                    managingZoneObj.memberDevices ?? [],
                    managingZoneObj.deleteVotes,
                  );
                  const hasVoted = quorum.validVotes.includes(state.deviceName);
                  return (
                    <View style={styles.zoneManageFooter}>
                      {!isDefault ? (
                        <Text style={[styles.fileMeta, { marginBottom: 8 }]}>
                          🗳️ Xóa vùng cần tối thiểu 2/3 thành viên đồng ý (hiện có {quorum.voteCount}/
                          {quorum.requiredVotes} phiếu). File trên điện thoại vẫn được giữ nguyên.
                        </Text>
                      ) : (
                        <Text style={[styles.fileMeta, { marginBottom: 8 }]}>
                          🔒 Vùng Mặc Định (Default) chỉ hỗ trợ đổi tên & rời vùng, không xóa khỏi hệ thống.
                        </Text>
                      )}

                      {confirmZoneAction === 'VOTE_DELETE' ? (
                        <View style={styles.confirmBox}>
                          <Text style={styles.confirmTitle}>
                            {quorum.voteCount + 1 >= quorum.requiredVotes
                              ? `Xác nhận đồng ý XÓA VÙNG "${managingZoneObj.zoneName}"? (${quorum.voteCount + 1}/${quorum.requiredVotes})`
                              : `Gửi phiếu đồng ý xóa "${managingZoneObj.zoneName}"? (cần ${quorum.requiredVotes} phiếu)`}
                          </Text>
                          <Text style={styles.fileMeta}>
                            Khi đạt đủ &ge; 2/3 thành viên, vùng sẽ xóa khỏi Cloud (file trên máy vẫn giữ an toàn).
                          </Text>
                          <View style={[styles.rowGap, { marginTop: 10 }]}>
                            <TouchableOpacity
                              style={[styles.secondaryBtn, { flex: 1, paddingVertical: 8 }]}
                              disabled={zoneActionBusy}
                              onPress={() => setConfirmZoneAction(null)}
                            >
                              <Text style={styles.secondaryBtnText}>Hủy</Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                              style={[styles.dangerSolidBtn, { flex: 1, paddingVertical: 8 }]}
                              disabled={zoneActionBusy}
                              onPress={() => void handleConfirmZoneDeleteVote(true)}
                            >
                              <Text style={styles.primaryBtnText}>
                                {zoneActionBusy ? 'Đang gửi...' : 'Đồng ý xóa'}
                              </Text>
                            </TouchableOpacity>
                          </View>
                        </View>
                      ) : null}

                      {confirmZoneAction === 'LEAVE' ? (
                        <View style={styles.confirmBox}>
                          <Text style={styles.confirmTitle}>
                            Xác nhận rời khỏi vùng &ldquo;{managingZoneObj.zoneName}&rdquo;?
                          </Text>
                          <Text style={styles.fileMeta}>
                            Thư mục trên điện thoại vẫn giữ nguyên, thiết bị sẽ rút tên khỏi vùng trên Cloud.
                          </Text>
                          <View style={[styles.rowGap, { marginTop: 10 }]}>
                            <TouchableOpacity
                              style={[styles.secondaryBtn, { flex: 1, paddingVertical: 8 }]}
                              disabled={zoneActionBusy}
                              onPress={() => setConfirmZoneAction(null)}
                            >
                              <Text style={styles.secondaryBtnText}>Hủy</Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                              style={[styles.zoneLeaveBtn, { flex: 1, paddingVertical: 8 }]}
                              disabled={zoneActionBusy}
                              onPress={() => void handleConfirmLeaveZone()}
                            >
                              <Text style={styles.primaryBtnText}>
                                {zoneActionBusy ? 'Đang rời...' : 'Xác nhận rời'}
                              </Text>
                            </TouchableOpacity>
                          </View>
                        </View>
                      ) : null}

                      <View style={styles.rowGap}>
                        <TouchableOpacity
                          style={[
                            hasVoted ? styles.zoneWithdrawVoteBtn : styles.zoneDeleteVoteBtn,
                            { flex: 1, opacity: isDefault ? 0.45 : 1 },
                          ]}
                          disabled={isDefault || zoneActionBusy}
                          onPress={() => {
                            if (hasVoted) {
                              void handleConfirmZoneDeleteVote(false);
                            } else {
                              setConfirmZoneAction('VOTE_DELETE');
                            }
                          }}
                        >
                          <Text style={styles.primaryBtnText}>
                            {isDefault
                              ? 'Vùng mặc định'
                              : hasVoted
                                ? `↩️ Hủy xóa (${quorum.voteCount}/${quorum.requiredVotes})`
                                : `🗑️ Xóa vùng (${quorum.voteCount}/${quorum.requiredVotes})`}
                          </Text>
                        </TouchableOpacity>

                        {managingZoneObj.joined ? (
                          <TouchableOpacity
                            style={[styles.zoneLeaveBtn, { flex: 1 }]}
                            disabled={zoneActionBusy}
                            onPress={() => setConfirmZoneAction('LEAVE')}
                          >
                            <Text style={styles.primaryBtnText}>👋 Rời vùng</Text>
                          </TouchableOpacity>
                        ) : (
                          <TouchableOpacity
                            style={[styles.primaryBtn, { flex: 1 }]}
                            disabled={zoneActionBusy}
                            onPress={async () => {
                              const z = managingZoneObj;
                              suppressForegroundSyncRef.current = true;
                              let joinedOk = false;
                              try {
                                const updated = await joinOrCreateAndroidZone({
                                  zoneId: z.zoneId,
                                  zoneName: z.zoneName,
                                  description: z.description,
                                });
                                if (updated) {
                                  setState(updated);
                                  await reloadLocalState(updated);
                                  closeZonesModal();
                                  joinedOk = true;
                                }
                              } catch (err) {
                                closeZonesModal();
                                setStatusMessage(
                                  `❌ ${err instanceof Error ? err.message : 'Lỗi tham gia vùng'}`,
                                );
                              } finally {
                                suppressForegroundSyncRef.current = false;
                              }
                              if (joinedOk) {
                                void handleSyncNow('ZONE_JOINED');
                              }
                            }}
                          >
                            <Text style={styles.primaryBtnText}>🤝 Tham gia</Text>
                          </TouchableOpacity>
                        )}
                      </View>
                    </View>
                  );
                })()}
              </>
            ) : (
              <>
            <View style={styles.modalHeaderRow}>
              <Text style={styles.modalTitle}>🌐 Mạng Lưới Vùng Đồng Bộ</Text>
              <TouchableOpacity
                style={styles.modalCloseBtn}
                onPress={closeZonesModal}
              >
                <Text style={styles.modalCloseText}>✕</Text>
              </TouchableOpacity>
            </View>
              <Text style={styles.subtitle}>
                Mỗi vùng là 1 thư mục đồng bộ riêng. Điện thoại có thể chọn tham gia hoặc rời khỏi bất kỳ vùng nào.
              </Text>

              <TouchableOpacity
                style={[styles.secondaryBtn, { marginBottom: 10, alignItems: 'center' }]}
                onPress={async () => {
                  try {
                    const updated = await discoverAndroidZones();
                    setState(updated);
                    setStatusMessage(`✅ Đã quét thấy ${updated.zones.length} vùng đồng bộ từ Cloud.`);
                  } catch (err) {
                    setStatusMessage(`❌ ${err instanceof Error ? err.message : 'Lỗi quét vùng'}`);
                  }
                }}
              >
                <Text style={styles.secondaryBtnText}>🔍 Quét Danh Sách Vùng Từ Cloud</Text>
              </TouchableOpacity>

              {/* Thanh tìm kiếm & lọc vùng */}
              <View style={[styles.searchBox, { marginTop: 0, marginBottom: 8 }]}>
                <TextInput
                  style={styles.searchInput}
                  value={zoneSearchQuery}
                  onChangeText={setZoneSearchQuery}
                  placeholder="🔍 Tìm vùng theo tên, ID, thư mục, máy..."
                  placeholderTextColor="#64748b"
                />
                {zoneSearchQuery ? (
                  <TouchableOpacity
                    style={styles.searchClearBtn}
                    onPress={() => setZoneSearchQuery('')}
                  >
                    <Text style={styles.searchClearText}>✕</Text>
                  </TouchableOpacity>
                ) : null}
              </View>

              <View style={styles.zoneFilterRow}>
                {(
                  [
                    { key: 'ALL', label: `Tất cả (${allZonesCount})` },
                    { key: 'JOINED', label: `Đã tham gia (${joinedZonesCount})` },
                    { key: 'AVAILABLE', label: `Chưa tham gia (${availableZonesCount})` },
                  ] as const
                ).map((item) => {
                  const selected = zoneFilter === item.key;
                  return (
                    <TouchableOpacity
                      key={item.key}
                      style={[styles.zoneFilterChip, selected && styles.zoneFilterChipActive]}
                      onPress={() => setZoneFilter(item.key)}
                    >
                      <Text
                        style={[
                          styles.zoneFilterChipText,
                          selected && styles.zoneFilterChipTextActive,
                        ]}
                      >
                        {item.label}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>

              {filteredModalZones.length === 0 ? (
                <View style={styles.zoneEmptyBox}>
                  <Text style={styles.fileMeta}>
                    Không tìm thấy vùng đồng bộ phù hợp.
                  </Text>
                  {(zoneSearchQuery || zoneFilter !== 'ALL') ? (
                    <TouchableOpacity
                      style={[styles.miniChipBtn, { marginTop: 8 }]}
                      onPress={() => {
                        setZoneSearchQuery('');
                        setZoneFilter('ALL');
                      }}
                    >
                      <Text style={styles.miniChipText}>Xóa bộ lọc</Text>
                    </TouchableOpacity>
                  ) : null}
                </View>
              ) : null}

              {filteredModalZones.map((z) => {
                const isActive = z.zoneId === state.activeZoneId && z.joined;
                const hasZoneAlert = Boolean(state.safetyAlerts?.[z.zoneId]);
                return (
                  <View
                    key={z.zoneId}
                    style={[
                      styles.modeOption,
                      isActive && styles.modeOptionSelected,
                      { marginBottom: 10 },
                    ]}
                  >
                    <Text style={styles.modeTitle}>
                      {z.zoneName} ({z.zoneId}){' '}
                      {hasZoneAlert
                        ? '⚠️ Tạm dừng'
                        : isActive
                          ? '✨ Đang chọn'
                          : z.joined
                            ? '✅ Đã tham gia'
                            : '⚪ Chưa tham gia'}
                    </Text>
                    <View style={styles.memberSummaryRow}>
                      <Text style={[styles.fileMeta, { flex: 1 }]} numberOfLines={1}>
                        Thành viên ({z.memberDevices?.length || 0}):{' '}
                        {z.memberDevices && z.memberDevices.length > 0
                          ? z.memberDevices.length <= 3
                            ? z.memberDevices.join(', ')
                            : `${z.memberDevices.slice(0, 3).join(', ')} +${z.memberDevices.length - 3}`
                          : 'Chưa có'}
                      </Text>
                      {(() => {
                        const q = computeZoneDeleteQuorum(z.memberDevices ?? [], z.deleteVotes);
                        if (q.voteCount === 0) return null;
                        return (
                          <Text style={styles.zoneVoteBadgeText}>
                            🗳️ Xóa {q.voteCount}/{q.requiredVotes}
                          </Text>
                        );
                      })()}
                    </View>
                    {z.joined && z.localFolderPath ? (
                      <Text style={styles.fileMeta} numberOfLines={2}>
                        📂 {formatDisplayFolderPath(z.localFolderPath)}
                      </Text>
                    ) : null}

                    {/* Card vùng gọn 2 nút: Xem/Tham gia + Quản lý */}
                    <View style={[styles.rowGap, { marginTop: 10 }]}>
                      {z.joined ? (
                        <TouchableOpacity
                          style={[
                            styles.primaryBtn,
                            {
                              flex: 1,
                              paddingVertical: 9,
                              backgroundColor: isActive ? '#312e81' : '#4f46e5',
                              opacity: isActive ? 0.85 : 1,
                            },
                          ]}
                          disabled={isActive}
                          onPress={() => {
                            closeZonesModal();
                            void handleSwitchActiveZone(z.zoneId, z.zoneName);
                          }}
                        >
                          <Text style={styles.primaryBtnText} numberOfLines={1}>
                            {isActive ? '✨ Đang xem' : '👁️ Xem vùng'}
                          </Text>
                        </TouchableOpacity>
                      ) : (
                        <TouchableOpacity
                          style={[
                            styles.primaryBtn,
                            { flex: 1, paddingVertical: 9, backgroundColor: '#059669' },
                          ]}
                          onPress={async () => {
                            suppressForegroundSyncRef.current = true;
                            let joinedOk = false;
                            try {
                              const updated = await joinOrCreateAndroidZone({
                                zoneId: z.zoneId,
                                zoneName: z.zoneName,
                                description: z.description,
                              });
                              if (updated) {
                                setState(updated);
                                await reloadLocalState(updated);
                                closeZonesModal();
                                joinedOk = true;
                              }
                            } catch (err) {
                              closeZonesModal();
                              setStatusMessage(
                                `❌ ${err instanceof Error ? err.message : 'Lỗi tham gia vùng'}`,
                              );
                            } finally {
                              suppressForegroundSyncRef.current = false;
                            }
                            if (joinedOk) {
                              void handleSyncNow('ZONE_JOINED');
                            }
                          }}
                        >
                          <Text style={styles.primaryBtnText} numberOfLines={1}>
                            🤝 Tham gia
                          </Text>
                        </TouchableOpacity>
                      )}

                      <TouchableOpacity
                        style={[styles.secondaryBtn, { flex: 1, paddingVertical: 9 }]}
                        onPress={() => openManageZoneScreen(z)}
                      >
                        <Text style={styles.secondaryBtnText} numberOfLines={1}>
                          ⚙️ Quản lý
                        </Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                );
              })}

              <Text style={styles.label}>➕ Tạo Vùng Sync Mới Từ Điện Thoại</Text>
              <TextInput
                style={styles.input}
                value={newZoneName}
                onChangeText={setNewZoneName}
                placeholder="VD: Ảnh Điện Thoại, Ghi Chú..."
                placeholderTextColor="#64748b"
              />
              <TouchableOpacity
                style={[styles.primaryBtn, { marginTop: 8 }]}
                disabled={!newZoneName.trim()}
                onPress={async () => {
                  const name = newZoneName.trim();
                  if (!name) return;
                  suppressForegroundSyncRef.current = true;
                  let createdOk = false;
                  try {
                    const updated = await joinOrCreateAndroidZone({ zoneName: name });
                    if (updated) {
                      setNewZoneName('');
                      setState(updated);
                      await reloadLocalState();
                      closeZonesModal();
                      createdOk = true;
                    }
                  } catch (err) {
                    closeZonesModal();
                    setStatusMessage(
                      `❌ ${err instanceof Error ? err.message : 'Lỗi tạo vùng mới'}`,
                    );
                  } finally {
                    suppressForegroundSyncRef.current = false;
                  }
                  if (createdOk) {
                    void handleSyncNow('ZONE_CREATED');
                  }
                }}
              >
                <Text style={styles.primaryBtnText}>✨ Chọn thư mục & Tạo vùng mới</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.secondaryBtn, { marginTop: 14, alignItems: 'center' }]}
                onPress={closeZonesModal}
              >
                <Text style={styles.secondaryBtnText}>Đóng</Text>
              </TouchableOpacity>
              </>
            )}
          </ScrollView>
        </View>
      </Modal>

      {/* Switch Sync Folder Modal (2 Modes) */}
      <Modal
        visible={switchModalVisible}
        transparent
        animationType="slide"
        onRequestClose={() => setSwitchModalVisible(false)}
      >
        <View style={styles.modalBackdrop}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => setSwitchModalVisible(false)}
          />
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Đổi Thư Mục Đồng Bộ</Text>
            <Text style={styles.subtitle}>Chọn cách xử lý dữ liệu ở thư mục cũ:</Text>

            <TouchableOpacity
              style={[
                styles.modeOption,
                switchMode === 'POINT_ONLY' && styles.modeOptionSelected,
              ]}
              onPress={() => setSwitchMode('POINT_ONLY')}
            >
              <Text style={styles.modeTitle}>1. Chỉ trỏ sang thư mục mới và đồng bộ lại</Text>
              <Text style={styles.fileMeta}>Giữ nguyên thư mục cũ không đụng tới.</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[
                styles.modeOption,
                switchMode === 'COPY_EXISTING' && styles.modeOptionSelected,
              ]}
              onPress={() => setSwitchMode('COPY_EXISTING')}
            >
              <Text style={styles.modeTitle}>
                2. Tự động copy toàn bộ file từ thư mục cũ sang thư mục mới
              </Text>
              <Text style={styles.fileMeta}>Chép sẵn file sang thư mục mới để đỡ tải lại.</Text>
            </TouchableOpacity>

            <View style={styles.rowGap}>
              <TouchableOpacity
                style={styles.secondaryBtn}
                onPress={() => setSwitchModalVisible(false)}
              >
                <Text style={styles.secondaryBtnText}>Hủy</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.primaryBtn, { flex: 1 }]}
                onPress={() => void handleConfirmSwitchFolder()}
              >
                <Text style={styles.primaryBtnText}>Chọn thư mục mới</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* Settings Modal (Google Auth & Telegram Bot) */}
      <Modal
        visible={settingsModalVisible}
        transparent
        animationType="slide"
        onRequestClose={() => setSettingsModalVisible(false)}
      >
        <View style={styles.modalBackdrop}>
          <ScrollView style={styles.modalScroll} contentContainerStyle={styles.modalCard}>
            <View style={styles.modalHeaderRow}>
              <Text style={styles.modalTitle}>⚙️ Cài Đặt Google & Telegram</Text>
              <TouchableOpacity
                style={styles.modalCloseBtn}
                onPress={() => setSettingsModalVisible(false)}
              >
                <Text style={styles.modalCloseText}>✕</Text>
              </TouchableOpacity>
            </View>

            {isGoogleConnected ? (
              <View style={styles.connectedBanner}>
                <Text style={styles.connectedText}>
                  ✅ Đã kết nối Google: {state.googleAuth.email || 'Sẵn sàng đồng bộ (4G/5G/Wi-Fi)'}
                </Text>
              </View>
            ) : null}

            {/* Option 1: 1-Tap Permanent RefreshToken Sync from PC */}
            <Text style={styles.label}>
              Cách 1: Nhận khóa vĩnh viễn 1-chạm từ PC (Nhận 1 lần, dùng 4G/5G trọn đời)
            </Text>
            <TextInput
              style={styles.input}
              value={state.desktopBridgeUrl}
              onChangeText={(txt) => setState({ ...state, desktopBridgeUrl: txt })}
              placeholder="http://10.10.10.66:8384"
              placeholderTextColor="#64748b"
            />
            <TextInput
              style={[styles.input, { marginTop: 8 }]}
              value={pairCodeInput}
              onChangeText={setPairCodeInput}
              placeholder="Mã ghép nối 6 số trên Web UI PC (nếu qua Wi-Fi)"
              placeholderTextColor="#64748b"
              keyboardType="numeric"
            />
            <TouchableOpacity
              style={[styles.googleBtn, { marginTop: 8 }]}
              disabled={authLoading}
              onPress={() => void handleSyncAuthFromPc()}
            >
              <Text style={styles.googleBtnText}>
                {authLoading
                  ? '⏳ Đang lấy khóa từ PC...'
                  : '⚡ Nhận tài khoản Google & Telegram từ PC'}
              </Text>
            </TouchableOpacity>

            {/* Option 2: 100% Standalone 4G/5G Browser Login */}
            <Text style={styles.label}>
              Cách 2: Đăng nhập độc lập trên 4G/5G (Không cần PC)
            </Text>
            <TouchableOpacity
              style={styles.secondaryBtn}
              onPress={() => void handleOpenStandaloneBrowserAuth()}
            >
              <Text style={styles.secondaryBtnText}>
                🌐 Mở trình duyệt đăng nhập Google (4G/5G)
              </Text>
            </TouchableOpacity>

            {showStandaloneBox && (
              <View style={{ marginTop: 8 }}>
                <Text style={styles.fileMeta}>
                  Sau khi bấm Cho phép trên trình duyệt, copy toàn bộ thanh địa chỉ (chứa ?code=...) dán vào đây:
                </Text>
                <TextInput
                  style={[styles.input, { marginTop: 6 }]}
                  value={standaloneCodeInput}
                  onChangeText={setStandaloneCodeInput}
                  placeholder="Dán link http://localhost:8384/...?code=... vào đây"
                  placeholderTextColor="#64748b"
                />
                <TouchableOpacity
                  style={[styles.primaryBtn, { marginTop: 8 }]}
                  disabled={authLoading || !standaloneCodeInput.trim()}
                  onPress={() => void handleExchangeStandaloneCode()}
                >
                  <Text style={styles.primaryBtnText}>Xác nhận mã đăng nhập Google</Text>
                </TouchableOpacity>
              </View>
            )}

            <Text style={styles.label}>⚡ Kênh Truyền Tải (Mạng LAN / Google Drive)</Text>
            <View style={styles.transferBox}>
              <View style={styles.transferStatusRow}>
                <Text style={styles.transferStatusTitle} numberOfLines={1}>
                  {state.lastTransferStatus?.activeTransport === 'LAN'
                    ? '⚡ Đang dùng mạng LAN nội bộ'
                    : state.lastTransferStatus?.activeTransport === 'MIXED'
                      ? '⚡+☁️ Kết hợp LAN & Drive'
                      : (state.transferMode ?? 'AUTO') === 'LAN_ONLY'
                        ? '📡 Chỉ mạng LAN (chờ thiết bị)'
                        : '☁️ Đang dùng Google Drive'}
                </Text>
                <TouchableOpacity
                  style={styles.miniChipBtn}
                  disabled={probingLan}
                  onPress={async () => {
                    setProbingLan(true);
                    try {
                      const res = await probeAndroidLanPeers();
                      setState(res.updatedState);
                    } finally {
                      setProbingLan(false);
                    }
                  }}
                >
                  <Text style={styles.miniChipText}>
                    {probingLan ? '⏳ Đang dò...' : '🔍 Dò LAN'}
                  </Text>
                </TouchableOpacity>
              </View>

              <View style={[styles.rowGap, { marginTop: 8 }]}>
                {(
                  [
                    { value: 'AUTO', label: '⚡ Tự động' },
                    { value: 'LAN_ONLY', label: '📡 Chỉ LAN' },
                    { value: 'CLOUD_ONLY', label: '☁️ Chỉ Drive' },
                  ] as Array<{ value: TransferModePreference; label: string }>
                ).map((opt) => {
                  const selected = (state.transferMode ?? 'AUTO') === opt.value;
                  return (
                    <TouchableOpacity
                      key={opt.value}
                      style={[
                        styles.transferModeChip,
                        selected && styles.transferModeChipActive,
                      ]}
                      onPress={async () => {
                        const updated = await patchMobileConfig((latest) => ({
                          ...latest,
                          transferMode: opt.value,
                        }));
                        setState(updated);
                        setProbingLan(true);
                        try {
                          const res = await probeAndroidLanPeers();
                          setState(res.updatedState);
                        } finally {
                          setProbingLan(false);
                        }
                      }}
                    >
                      <Text
                        style={[
                          styles.transferModeChipText,
                          selected && styles.transferModeChipTextActive,
                        ]}
                      >
                        {opt.label}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>

              {(state.lastTransferStatus?.reachablePeers?.length ?? 0) > 0 ? (
                <View style={{ marginTop: 8, gap: 4 }}>
                  {state.lastTransferStatus!.reachablePeers.map((peer) => (
                    <Text key={peer.deviceName} style={styles.transferPeerText} numberOfLines={1}>
                      🟢 {peer.deviceName} · {peer.endpoint} ({peer.latencyMs} ms)
                    </Text>
                  ))}
                </View>
              ) : (
                <Text style={[styles.fileMeta, { marginTop: 6 }]}>
                  {state.lastTransferStatus?.lastMessage ||
                    'Bấm "Dò LAN" khi cùng Wi-Fi để kiểm tra thiết bị gần đây.'}
                </Text>
              )}
            </View>

            <View style={styles.switchRow}>
              <Text style={styles.label}>Bật thông báo Telegram Bot</Text>
              <Switch
                value={state.telegramBot.enabled}
                onValueChange={(val) =>
                  setState({
                    ...state,
                    telegramBot: {
                      ...state.telegramBot,
                      enabled: val,
                      pausedByUser: !val,
                    },
                  })
                }
              />
            </View>

            <TextInput
              style={styles.input}
              value={state.telegramBot.botToken}
              onChangeText={(txt) =>
                setState({
                  ...state,
                  telegramBot: { ...state.telegramBot, botToken: txt },
                })
              }
              placeholder="Telegram Bot Token"
              placeholderTextColor="#64748b"
              secureTextEntry
            />

            <TextInput
              style={[styles.input, { marginTop: 8 }]}
              value={state.telegramBot.chatId}
              onChangeText={(txt) =>
                setState({
                  ...state,
                  telegramBot: { ...state.telegramBot, chatId: txt },
                })
              }
              placeholder="Telegram Chat ID"
              placeholderTextColor="#64748b"
            />

            <View style={styles.rowGap}>
              <TouchableOpacity
                style={[styles.secondaryBtn, { marginTop: 16 }]}
                onPress={() => setSettingsModalVisible(false)}
              >
                <Text style={styles.secondaryBtnText}>Đóng</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.primaryBtn, { flex: 1, marginTop: 16 }]}
                onPress={async () => {
                  const saved = await patchMobileConfig((latest) => ({
                    ...latest,
                    desktopBridgeUrl: state.desktopBridgeUrl,
                    transferMode: state.transferMode,
                    telegramBot: state.telegramBot,
                  }));
                  setState(saved);
                  setSettingsModalVisible(false);
                }}
              >
                <Text style={styles.primaryBtnText}>Lưu cài đặt</Text>
              </TouchableOpacity>
            </View>
          </ScrollView>
        </View>
      </Modal>

      {/* In-App File Viewer / Editor Modal */}
      <Modal
        visible={previewFile !== null}
        transparent
        animationType="slide"
        onRequestClose={() => setPreviewFile(null)}
      >
        <View style={styles.modalBackdrop}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => {
              if (previewFile?.kind !== 'TEXT') {
                setPreviewFile(null);
              }
            }}
          />
          <View style={[styles.modalCard, { maxHeight: '88%' }]}>
            <View style={styles.modalHeaderRow}>
              <Text style={[styles.modalTitle, { flex: 1, marginRight: 8 }]} numberOfLines={1}>
                {previewFile ? `${getFileEmoji(previewFile.entry.relativePath)} ${previewFile.entry.relativePath}` : ''}
              </Text>
              <TouchableOpacity
                style={styles.modalCloseBtn}
                onPress={() => setPreviewFile(null)}
              >
                <Text style={styles.modalCloseText}>✕</Text>
              </TouchableOpacity>
            </View>

            {previewLoading ? (
              <View style={{ paddingVertical: 40, alignItems: 'center' }}>
                <ActivityIndicator color="#6366f1" size="large" />
                <Text style={[styles.fileMeta, { marginTop: 10 }]}>Đang mở file...</Text>
              </View>
            ) : previewFile?.kind === 'IMAGE' && previewFile.dataUri ? (
              <View style={styles.previewImageWrap}>
                <Image
                  source={{ uri: previewFile.dataUri }}
                  style={styles.previewImage}
                  resizeMode="contain"
                />
              </View>
            ) : previewFile?.kind === 'TEXT' ? (
              <TextInput
                style={styles.previewTextEditor}
                value={previewTextDraft}
                onChangeText={setPreviewTextDraft}
                multiline
                numberOfLines={12}
                textAlignVertical="top"
                placeholder="(File trống)"
                placeholderTextColor="#64748b"
              />
            ) : null}

            <View style={[styles.rowGap, { marginTop: 12 }]}>
              {previewFile && (
                <TouchableOpacity
                  style={[styles.secondaryBtn, { flex: 1 }]}
                  onPress={() => void handleOpenExternal(previewFile.entry)}
                >
                  <Text style={styles.secondaryBtnText}>🚀 Mở app ngoài</Text>
                </TouchableOpacity>
              )}
              {previewFile?.kind === 'TEXT' && (
                <TouchableOpacity
                  style={[styles.primaryBtn, { flex: 1 }]}
                  disabled={previewSaving}
                  onPress={() => void handleSavePreviewText()}
                >
                  <Text style={styles.primaryBtnText}>
                    {previewSaving ? 'Đang lưu...' : '💾 Lưu thay đổi'}
                  </Text>
                </TouchableOpacity>
              )}
            </View>
          </View>
        </View>
      </Modal>

      {/* File Action Menu Modal (Open / Rename / Delete) */}
      <Modal
        visible={actionFile !== null}
        transparent
        animationType="fade"
        onRequestClose={() => {
          setActionFile(null);
          setConfirmDeleteFile(false);
        }}
      >
        <View style={styles.modalBackdrop}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => {
              setActionFile(null);
              setConfirmDeleteFile(false);
            }}
          />
          <View style={styles.modalCard}>
            <View style={styles.modalHeaderRow}>
              <Text style={[styles.modalTitle, { flex: 1, marginRight: 8 }]} numberOfLines={2}>
                {actionFile ? `${getFileEmoji(actionFile.relativePath)} ${actionFile.relativePath}` : ''}
              </Text>
              <TouchableOpacity
                style={styles.modalCloseBtn}
                onPress={() => {
                  setActionFile(null);
                  setConfirmDeleteFile(false);
                }}
              >
                <Text style={styles.modalCloseText}>✕</Text>
              </TouchableOpacity>
            </View>
            {actionFile && (
              <Text style={[styles.fileMeta, { marginBottom: 12 }]}>
                {formatBytes(actionFile.size)} · Cập nhật bởi {actionFile.updatedBy}
              </Text>
            )}

            <View style={styles.rowGap}>
              <TouchableOpacity
                style={[styles.primaryBtn, { flex: 1 }]}
                onPress={() => {
                  const target = actionFile;
                  setActionFile(null);
                  if (target) void handleOpenFile(target);
                }}
              >
                <Text style={styles.primaryBtnText}>👁️ Mở xem</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.secondaryBtn, { flex: 1 }]}
                onPress={() => {
                  const target = actionFile;
                  setActionFile(null);
                  if (target) void handleOpenExternal(target);
                }}
              >
                <Text style={styles.secondaryBtnText}>🚀 App ngoài</Text>
              </TouchableOpacity>
            </View>

            <Text style={styles.label}>✏️ Đổi tên / Di chuyển đường dẫn</Text>
            <View style={styles.rowGap}>
              <TextInput
                style={[styles.input, { flex: 1 }]}
                value={renameInput}
                onChangeText={setRenameInput}
                placeholder="ten-file-moi.md"
                placeholderTextColor="#64748b"
              />
              <TouchableOpacity
                style={styles.secondaryBtn}
                onPress={() => void handleRenameActionFile()}
              >
                <Text style={styles.secondaryBtnText}>Đổi tên</Text>
              </TouchableOpacity>
            </View>

            <View style={{ marginTop: 16 }}>
              {!confirmDeleteFile ? (
                <TouchableOpacity
                  style={styles.dangerOutlineBtn}
                  onPress={() => setConfirmDeleteFile(true)}
                >
                  <Text style={styles.dangerBtnText}>🗑️ Xóa file này</Text>
                </TouchableOpacity>
              ) : (
                <View style={styles.rowGap}>
                  <TouchableOpacity
                    style={[styles.secondaryBtn, { flex: 1 }]}
                    onPress={() => setConfirmDeleteFile(false)}
                  >
                    <Text style={styles.secondaryBtnText}>Hủy</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[styles.dangerSolidBtn, { flex: 1 }]}
                    onPress={() => void handleDeleteActionFile()}
                  >
                    <Text style={styles.primaryBtnText}>Xác nhận xóa</Text>
                  </TouchableOpacity>
                </View>
              )}
            </View>
          </View>
        </View>
      </Modal>

      {/* Create New File Modal */}
      <Modal
        visible={createFileModalVisible}
        transparent
        animationType="slide"
        onRequestClose={() => setCreateFileModalVisible(false)}
      >
        <View style={styles.modalBackdrop}>
          <ScrollView style={styles.modalScroll} contentContainerStyle={styles.modalCard}>
            <View style={styles.modalHeaderRow}>
              <Text style={styles.modalTitle}>📝 Tạo File Mới</Text>
              <TouchableOpacity
                style={styles.modalCloseBtn}
                onPress={() => setCreateFileModalVisible(false)}
              >
                <Text style={styles.modalCloseText}>✕</Text>
              </TouchableOpacity>
            </View>
            <Text style={styles.label}>Tên file (VD: ghi-chu.md hoặc notes/todo.txt)</Text>
            <TextInput
              style={styles.input}
              value={newFileName}
              onChangeText={setNewFileName}
              placeholder="ghi-chu.md"
              placeholderTextColor="#64748b"
            />
            <Text style={styles.label}>Nội dung</Text>
            <TextInput
              style={styles.previewTextEditor}
              value={newFileContent}
              onChangeText={setNewFileContent}
              multiline
              numberOfLines={8}
              textAlignVertical="top"
              placeholder="Nhập nội dung ghi chú..."
              placeholderTextColor="#64748b"
            />
            <View style={[styles.rowGap, { marginTop: 14 }]}>
              <TouchableOpacity
                style={styles.secondaryBtn}
                onPress={() => setCreateFileModalVisible(false)}
              >
                <Text style={styles.secondaryBtnText}>Hủy</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.primaryBtn, { flex: 1 }]}
                disabled={!newFileName.trim()}
                onPress={() => void handleCreateNewFile()}
              >
                <Text style={styles.primaryBtnText}>💾 Tạo & Lưu file</Text>
              </TouchableOpacity>
            </View>
          </ScrollView>
        </View>
      </Modal>

      {/* Messenger-Style Upload Media & File Picker Sheet */}
      <Modal
        visible={uploadPickerVisible}
        transparent
        animationType="slide"
        onRequestClose={() => setUploadPickerVisible(false)}
      >
        <View style={styles.sheetBackdrop}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => setUploadPickerVisible(false)}
          />
          <View style={styles.sheetCard}>
            <View style={styles.modalHeaderRow}>
              <Text style={styles.modalTitle}>📤 Chọn File Để Đồng Bộ</Text>
              <TouchableOpacity
                style={styles.modalCloseBtn}
                onPress={() => setUploadPickerVisible(false)}
              >
                <Text style={styles.modalCloseText}>✕</Text>
              </TouchableOpacity>
            </View>
            <Text style={[styles.fileMeta, { marginBottom: 14 }]}>
              Chọn ảnh, video hoặc tài liệu trên máy — FolderSync sẽ tự chép vào vùng{' '}
              {activeZoneTitle} và đồng bộ ngay cho các máy khác.
            </Text>

            <View style={styles.uploadGridRow}>
              <TouchableOpacity
                style={[styles.uploadTile, styles.uploadTileImage]}
                onPress={() => void handlePickUploadFiles('IMAGE')}
              >
                <Text style={styles.uploadTileIcon}>🖼️</Text>
                <Text style={styles.uploadTileTitle}>Chọn Ảnh</Text>
                <Text style={styles.uploadTileSub}>Thư viện ảnh (chọn nhiều)</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.uploadTile, styles.uploadTileVideo]}
                onPress={() => void handlePickUploadFiles('VIDEO')}
              >
                <Text style={styles.uploadTileIcon}>🎬</Text>
                <Text style={styles.uploadTileTitle}>Chọn Video</Text>
                <Text style={styles.uploadTileSub}>Clip MP4 / MOV từ máy</Text>
              </TouchableOpacity>
            </View>

            <View style={[styles.uploadGridRow, { marginTop: 10 }]}>
              <TouchableOpacity
                style={[styles.uploadTile, styles.uploadTileMedia]}
                onPress={() => void handlePickUploadFiles('MEDIA')}
              >
                <Text style={styles.uploadTileIcon}>✨</Text>
                <Text style={styles.uploadTileTitle}>Ảnh & Video</Text>
                <Text style={styles.uploadTileSub}>Chọn lẫn ảnh và video</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.uploadTile, styles.uploadTileDoc]}
                onPress={() => void handlePickUploadFiles('DOCUMENT')}
              >
                <Text style={styles.uploadTileIcon}>📄</Text>
                <Text style={styles.uploadTileTitle}>Tài Liệu / File</Text>
                <Text style={styles.uploadTileSub}>PDF, Word, Zip, APK...</Text>
              </TouchableOpacity>
            </View>

            <TouchableOpacity
              style={[styles.secondaryBtn, { marginTop: 14 }]}
              onPress={() => setUploadPickerVisible(false)}
            >
              <Text style={styles.secondaryBtnText}>Đóng</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const ANDROID_TOP_INSET =
  Platform.OS === 'android' ? (RNStatusBar.currentHeight ?? 36) + 12 : 14;
const ANDROID_BOTTOM_INSET = Platform.OS === 'android' ? 16 : 12;

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#020617',
    paddingHorizontal: 16,
    paddingTop: ANDROID_TOP_INSET,
    paddingBottom: ANDROID_BOTTOM_INSET,
  },
  centered: {
    flex: 1,
    backgroundColor: '#020617',
    alignItems: 'center',
    justifyContent: 'center',
  },
  onboardingCard: {
    marginTop: 48,
    backgroundColor: '#0f172a',
    borderRadius: 24,
    padding: 24,
    borderWidth: 1,
    borderColor: '#1e293b',
  },
  badge: {
    color: '#818cf8',
    fontSize: 12,
    fontWeight: '700',
    marginBottom: 6,
  },
  title: {
    color: '#f8fafc',
    fontSize: 24,
    fontWeight: '800',
  },
  subtitle: {
    color: '#94a3b8',
    fontSize: 13,
    marginTop: 6,
    marginBottom: 16,
  },
  label: {
    color: '#e2e8f0',
    fontSize: 12,
    fontWeight: '600',
    marginTop: 12,
    marginBottom: 6,
  },
  input: {
    backgroundColor: '#020617',
    borderColor: '#1e293b',
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    color: '#f8fafc',
    fontSize: 13,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 10,
  },
  headerInfo: {
    flex: 1,
    marginRight: 10,
  },
  headerTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  statusBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: 1,
  },
  statusBadgeOk: {
    backgroundColor: 'rgba(16,185,129,0.12)',
    borderColor: 'rgba(16,185,129,0.35)',
  },
  statusBadgeWarn: {
    backgroundColor: 'rgba(245,158,11,0.12)',
    borderColor: 'rgba(245,158,11,0.35)',
  },
  statusBadgeTextOk: {
    color: '#34d399',
    fontSize: 10,
    fontWeight: '700',
  },
  statusBadgeTextWarn: {
    color: '#fbbf24',
    fontSize: 10,
    fontWeight: '700',
  },
  headerSettingsBtn: {
    backgroundColor: '#1e293b',
    borderWidth: 1,
    borderColor: '#334155',
    borderRadius: 14,
    paddingVertical: 10,
    paddingHorizontal: 13,
    alignItems: 'center',
    flexShrink: 0,
  },
  headerTitle: {
    color: '#f8fafc',
    fontSize: 21,
    fontWeight: '800',
  },
  headerSub: {
    color: '#94a3b8',
    fontSize: 11,
    marginTop: 3,
  },
  zonePillsBar: {
    marginBottom: 12,
  },
  zonePillsScroll: {
    gap: 8,
    paddingVertical: 2,
  },
  zonePill: {
    backgroundColor: '#0f172a',
    borderWidth: 1,
    borderColor: '#1e293b',
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  zonePillActive: {
    backgroundColor: 'rgba(99,102,241,0.2)',
    borderColor: '#6366f1',
  },
  zonePillText: {
    color: '#94a3b8',
    fontSize: 12,
    fontWeight: '600',
  },
  zonePillTextActive: {
    color: '#e0e7ff',
    fontWeight: '700',
  },
  zonePillAdd: {
    backgroundColor: '#1e293b',
    borderWidth: 1,
    borderColor: '#334155',
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  zonePillAddText: {
    color: '#c7d2fe',
    fontSize: 12,
    fontWeight: '600',
  },
  card: {
    backgroundColor: '#0f172a',
    borderRadius: 20,
    padding: 15,
    borderWidth: 1,
    borderColor: '#1e293b',
    marginBottom: 12,
  },
  cardHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 4,
  },
  fileCountPill: {
    color: '#a5b4fc',
    fontSize: 11,
    fontWeight: '700',
    backgroundColor: 'rgba(99,102,241,0.14)',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
  },
  sectionLabel: {
    color: '#94a3b8',
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.6,
  },
  folderUri: {
    color: '#e2e8f0',
    fontSize: 13,
    fontWeight: '600',
    marginBottom: 12,
  },
  rowGap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 8,
  },
  primaryBtn: {
    backgroundColor: '#4f46e5',
    borderRadius: 14,
    paddingVertical: 12,
    paddingHorizontal: 16,
    alignItems: 'center',
  },
  fullWidthPrimaryBtn: {
    width: '100%',
    backgroundColor: '#4f46e5',
    borderRadius: 14,
    paddingVertical: 12,
    paddingHorizontal: 16,
    alignItems: 'center',
  },
  primaryBtnText: {
    color: '#ffffff',
    fontWeight: '700',
    fontSize: 13,
  },
  secondaryBtn: {
    backgroundColor: '#1e293b',
    borderRadius: 14,
    paddingVertical: 12,
    paddingHorizontal: 14,
    alignItems: 'center',
  },
  secondaryBtnText: {
    color: '#e2e8f0',
    fontWeight: '600',
    fontSize: 13,
  },
  googleBtn: {
    backgroundColor: '#f8fafc',
    borderRadius: 14,
    paddingVertical: 12,
    alignItems: 'center',
  },
  googleBtnText: {
    color: '#0f172a',
    fontWeight: '700',
    fontSize: 13,
  },
  connectedBanner: {
    backgroundColor: 'rgba(16,185,129,0.12)',
    borderColor: 'rgba(16,185,129,0.35)',
    borderWidth: 1,
    borderRadius: 12,
    padding: 10,
    marginBottom: 4,
  },
  connectedText: {
    color: '#6ee7b7',
    fontSize: 12,
    fontWeight: '600',
  },
  statusBanner: {
    marginTop: 10,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderWidth: 1,
  },
  statusBannerInfo: {
    backgroundColor: 'rgba(99,102,241,0.1)',
    borderColor: 'rgba(99,102,241,0.3)',
  },
  statusBannerSuccess: {
    backgroundColor: 'rgba(16,185,129,0.1)',
    borderColor: 'rgba(16,185,129,0.3)',
  },
  statusBannerError: {
    backgroundColor: 'rgba(244,63,94,0.12)',
    borderColor: 'rgba(244,63,94,0.35)',
  },
  statusText: {
    color: '#e2e8f0',
    fontSize: 12,
    fontWeight: '500',
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#020617',
    borderColor: '#1e293b',
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 12,
    marginTop: 6,
    marginBottom: 8,
  },
  searchInput: {
    flex: 1,
    paddingVertical: 8,
    color: '#f8fafc',
    fontSize: 13,
  },
  searchClearBtn: {
    padding: 4,
  },
  searchClearText: {
    color: '#94a3b8',
    fontSize: 13,
    fontWeight: '700',
  },
  progressWrap: {
    marginTop: 10,
    marginBottom: 2,
    gap: 6,
  },
  progressMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  progressText: {
    flex: 1,
    color: '#e2e8f0',
    fontSize: 12,
    fontWeight: '600',
  },
  progressPercent: {
    color: '#a5b4fc',
    fontSize: 11,
    fontWeight: '700',
  },
  progressPath: {
    color: '#64748b',
    fontSize: 11,
    fontFamily: 'monospace',
  },
  progressTrack: {
    height: 8,
    width: '100%',
    borderRadius: 999,
    backgroundColor: '#1e293b',
    borderWidth: 1,
    borderColor: '#334155',
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    backgroundColor: '#6366f1',
    borderRadius: 999,
  },
  progressBadgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
  },
  progressBadgeWrap: {
    backgroundColor: 'rgba(99,102,241,0.22)',
    borderColor: 'rgba(99,102,241,0.45)',
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  progressBadgeText: {
    color: '#c7d2fe',
    fontSize: 10,
    fontWeight: '700',
  },
  progressDivider: {
    marginTop: 4,
    paddingTop: 6,
    borderTopWidth: 1,
    borderTopColor: '#1e293b',
    gap: 4,
  },
  progressFileTitle: {
    flex: 1,
    color: '#cbd5e1',
    fontSize: 11,
    fontWeight: '500',
  },
  progressFilePercent: {
    color: '#38bdf8',
    fontSize: 11,
    fontWeight: '700',
  },
  progressSubTrack: {
    height: 6,
    width: '100%',
    borderRadius: 999,
    backgroundColor: '#1e293b',
    borderWidth: 1,
    borderColor: '#334155',
    overflow: 'hidden',
  },
  progressSubFill: {
    height: '100%',
    backgroundColor: '#38bdf8',
    borderRadius: 999,
  },
  emptyText: {
    color: '#64748b',
    fontSize: 13,
    textAlign: 'center',
    marginTop: 24,
  },
  fileRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#1e293b',
  },
  fileIconBadge: {
    width: 36,
    height: 36,
    borderRadius: 10,
    backgroundColor: '#1e293b',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 10,
  },
  fileIconText: {
    fontSize: 17,
  },
  fileName: {
    color: '#f1f5f9',
    fontSize: 13,
    fontWeight: '600',
  },
  fileMeta: {
    color: '#94a3b8',
    fontSize: 11,
    marginTop: 2,
  },
  modalHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  modalCloseBtn: {
    width: 32,
    height: 32,
    borderRadius: 999,
    backgroundColor: '#1e293b',
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalCloseText: {
    color: '#cbd5e1',
    fontSize: 14,
    fontWeight: '700',
  },
  modalBackdrop: {
    flex: 1,
    position: 'relative',
    backgroundColor: 'rgba(2,6,23,0.85)',
    justifyContent: 'center',
    padding: 16,
  },
  modalScroll: {
    maxHeight: '88%',
    zIndex: 1,
  },
  modalCard: {
    zIndex: 1,
    backgroundColor: '#0f172a',
    borderRadius: 22,
    padding: 20,
    borderWidth: 1,
    borderColor: '#1e293b',
  },
  modalTitle: {
    color: '#f8fafc',
    fontSize: 18,
    fontWeight: '700',
    marginBottom: 6,
  },
  modeOption: {
    padding: 14,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#1e293b',
    marginBottom: 10,
  },
  modeOptionSelected: {
    borderColor: '#6366f1',
    backgroundColor: 'rgba(99,102,241,0.12)',
  },
  modeTitle: {
    color: '#f8fafc',
    fontSize: 13,
    fontWeight: '600',
  },
  switchRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginVertical: 10,
  },
  explorerHeaderRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: 8,
  },
  explorerActionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
  },
  miniChipBtn: {
    backgroundColor: '#1e293b',
    borderWidth: 1,
    borderColor: '#334155',
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  miniChipText: {
    color: '#e2e8f0',
    fontSize: 11,
    fontWeight: '600',
  },
  miniChipPrimary: {
    backgroundColor: 'rgba(99,102,241,0.2)',
    borderColor: '#6366f1',
  },
  miniChipPrimaryText: {
    color: '#c7d2fe',
    fontSize: 11,
    fontWeight: '700',
  },
  breadcrumbBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 4,
    marginBottom: 6,
  },
  breadcrumbChip: {
    backgroundColor: '#1e293b',
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  breadcrumbChipActive: {
    backgroundColor: 'rgba(99,102,241,0.2)',
  },
  breadcrumbText: {
    color: '#cbd5e1',
    fontSize: 11,
    fontWeight: '600',
  },
  breadcrumbSep: {
    color: '#64748b',
    fontSize: 11,
  },
  dirIconBadge: {
    backgroundColor: 'rgba(245,158,11,0.15)',
  },
  dirChevron: {
    color: '#94a3b8',
    fontSize: 20,
    fontWeight: '600',
    paddingHorizontal: 6,
  },
  fileMoreBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 10,
  },
  fileMoreText: {
    color: '#94a3b8',
    fontSize: 18,
    fontWeight: '700',
  },
  previewImageWrap: {
    backgroundColor: '#020617',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#1e293b',
    padding: 8,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 220,
    maxHeight: 380,
  },
  previewImage: {
    width: '100%',
    height: 300,
  },
  previewTextEditor: {
    backgroundColor: '#020617',
    borderColor: '#1e293b',
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    color: '#f8fafc',
    fontSize: 13,
    minHeight: 180,
    maxHeight: 320,
  },
  dangerOutlineBtn: {
    backgroundColor: 'rgba(244,63,94,0.1)',
    borderColor: 'rgba(244,63,94,0.35)',
    borderWidth: 1,
    borderRadius: 14,
    paddingVertical: 11,
    alignItems: 'center',
  },
  dangerSolidBtn: {
    backgroundColor: '#e11d48',
    borderRadius: 14,
    paddingVertical: 12,
    alignItems: 'center',
  },
  dangerBtnText: {
    color: '#fda4af',
    fontWeight: '700',
    fontSize: 13,
  },
  sheetBackdrop: {
    flex: 1,
    position: 'relative',
    backgroundColor: 'rgba(2,6,23,0.78)',
    justifyContent: 'flex-end',
  },
  sheetCard: {
    zIndex: 1,
    backgroundColor: '#0f172a',
    borderTopLeftRadius: 26,
    borderTopRightRadius: 26,
    padding: 20,
    paddingBottom: ANDROID_BOTTOM_INSET + 12,
    borderTopWidth: 1,
    borderColor: '#1e293b',
  },
  uploadGridRow: {
    flexDirection: 'row',
    gap: 10,
  },
  uploadTile: {
    flex: 1,
    borderRadius: 16,
    padding: 14,
    borderWidth: 1,
    alignItems: 'flex-start',
  },
  uploadTileImage: {
    backgroundColor: 'rgba(16,185,129,0.1)',
    borderColor: 'rgba(16,185,129,0.3)',
  },
  uploadTileVideo: {
    backgroundColor: 'rgba(99,102,241,0.12)',
    borderColor: 'rgba(99,102,241,0.35)',
  },
  uploadTileMedia: {
    backgroundColor: 'rgba(236,72,153,0.1)',
    borderColor: 'rgba(236,72,153,0.3)',
  },
  uploadTileDoc: {
    backgroundColor: 'rgba(245,158,11,0.1)',
    borderColor: 'rgba(245,158,11,0.3)',
  },
  uploadTileIcon: {
    fontSize: 22,
    marginBottom: 6,
  },
  uploadTileTitle: {
    color: '#f8fafc',
    fontSize: 13,
    fontWeight: '700',
  },
  uploadTileSub: {
    color: '#94a3b8',
    fontSize: 11,
    marginTop: 2,
  },
  zoneFilterRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginBottom: 12,
  },
  zoneFilterChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    backgroundColor: '#020617',
    borderWidth: 1,
    borderColor: '#1e293b',
  },
  zoneFilterChipActive: {
    backgroundColor: 'rgba(99,102,241,0.2)',
    borderColor: '#6366f1',
  },
  zoneFilterChipText: {
    color: '#94a3b8',
    fontSize: 11,
    fontWeight: '600',
  },
  zoneFilterChipTextActive: {
    color: '#e0e7ff',
  },
  zoneEmptyBox: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 14,
    paddingHorizontal: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#1e293b',
    backgroundColor: '#020617',
    marginBottom: 12,
  },
  memberSummaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginTop: 4,
  },
  confirmBox: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(244,63,94,0.4)',
    backgroundColor: 'rgba(244,63,94,0.1)',
    padding: 12,
    marginBottom: 10,
  },
  confirmTitle: {
    color: '#fecdd3',
    fontSize: 12,
    fontWeight: '700',
    marginBottom: 4,
  },
  memberRowCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#1e293b',
    backgroundColor: '#020617',
    paddingHorizontal: 12,
    paddingVertical: 9,
    marginBottom: 8,
  },
  memberRowSelected: {
    borderColor: 'rgba(244,63,94,0.45)',
    backgroundColor: 'rgba(244,63,94,0.08)',
  },
  selfBadgeText: {
    color: '#a5b4fc',
    fontSize: 10,
    fontWeight: '700',
    backgroundColor: 'rgba(99,102,241,0.2)',
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
  },
  memberRemoveMiniBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    backgroundColor: 'rgba(244,63,94,0.14)',
    borderWidth: 1,
    borderColor: 'rgba(244,63,94,0.35)',
  },
  memberRemoveMiniText: {
    color: '#fda4af',
    fontSize: 11,
    fontWeight: '700',
  },
  zoneTitleTapBtn: {
    marginTop: 10,
    padding: 10,
    borderRadius: 12,
    backgroundColor: '#020617',
    borderWidth: 1,
    borderColor: '#1e293b',
  },
  zoneRenameBox: {
    marginTop: 10,
    padding: 10,
    borderRadius: 12,
    backgroundColor: '#020617',
    borderWidth: 1,
    borderColor: '#4f46e5',
  },
  memberRemoveSolidBtn: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: '#dc2626',
  },
  memberRemoveSolidText: {
    color: '#ffffff',
    fontSize: 12,
    fontWeight: '700',
  },
  zoneVoteBadgeText: {
    color: '#fbbf24',
    fontSize: 10,
    fontWeight: '700',
    backgroundColor: 'rgba(245,158,11,0.14)',
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
  },
  zoneManageFooter: {
    marginTop: 14,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: '#1e293b',
  },
  zoneDeleteVoteBtn: {
    backgroundColor: '#e11d48',
    borderRadius: 14,
    paddingVertical: 12,
    paddingHorizontal: 10,
    alignItems: 'center',
  },
  zoneWithdrawVoteBtn: {
    backgroundColor: '#d97706',
    borderRadius: 14,
    paddingVertical: 12,
    paddingHorizontal: 10,
    alignItems: 'center',
  },
  zoneLeaveBtn: {
    backgroundColor: '#ea580c',
    borderRadius: 14,
    paddingVertical: 12,
    paddingHorizontal: 10,
    alignItems: 'center',
  },
  safetyAlertCard: {
    backgroundColor: 'rgba(120,53,15,0.35)',
    borderRadius: 16,
    padding: 12,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: 'rgba(245,158,11,0.55)',
  },
  safetyAlertTitle: {
    color: '#fde68a',
    fontSize: 13,
    fontWeight: '700',
    marginBottom: 4,
  },
  safetyAlertBody: {
    color: '#f8fafc',
    fontSize: 11,
    lineHeight: 16,
    marginBottom: 6,
  },
  transportChip: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    backgroundColor: 'rgba(148,163,184,0.14)',
    borderWidth: 1,
    borderColor: 'rgba(148,163,184,0.35)',
  },
  transportChipLan: {
    backgroundColor: 'rgba(16,185,129,0.16)',
    borderColor: 'rgba(16,185,129,0.45)',
  },
  transportChipText: {
    color: '#cbd5e1',
    fontSize: 10,
    fontWeight: '700',
  },
  transportChipTextLan: {
    color: '#6ee7b7',
  },
  progressBgHintRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: 6,
  },
  progressBgHintText: {
    flex: 1,
    color: '#94a3b8',
    fontSize: 10,
    fontWeight: '600',
  },
  progressTransportTag: {
    color: '#7dd3fc',
    fontSize: 10,
    fontWeight: '700',
    backgroundColor: 'rgba(56,189,248,0.14)',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
  },
  progressTransportTagLan: {
    color: '#6ee7b7',
    backgroundColor: 'rgba(16,185,129,0.18)',
  },
  transferBox: {
    marginTop: 6,
    padding: 12,
    borderRadius: 12,
    backgroundColor: '#020617',
    borderWidth: 1,
    borderColor: '#1e293b',
  },
  transferStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  transferStatusTitle: {
    flex: 1,
    color: '#f8fafc',
    fontSize: 12,
    fontWeight: '700',
  },
  transferModeChip: {
    flex: 1,
    paddingVertical: 8,
    paddingHorizontal: 6,
    borderRadius: 10,
    backgroundColor: '#0f172a',
    borderWidth: 1,
    borderColor: '#334155',
    alignItems: 'center',
  },
  transferModeChipActive: {
    backgroundColor: 'rgba(79,70,229,0.28)',
    borderColor: '#6366f1',
  },
  transferModeChipText: {
    color: '#cbd5e1',
    fontSize: 11,
    fontWeight: '600',
  },
  transferModeChipTextActive: {
    color: '#ffffff',
    fontWeight: '700',
  },
  transferPeerText: {
    color: '#6ee7b7',
    fontSize: 11,
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
  },
});
