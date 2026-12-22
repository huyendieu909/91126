/**
 * Giao diện chính của ứng dụng FolderSync Mobile (React Native / Expo).
 * Bao gồm: chuyển vùng tức thì, trình duyệt file theo thư mục/tất cả, xem/sửa ảnh & text in-app,
 * Dual-Bar Progress, Safety Guard, quản lý đa vùng & thành viên, và cài đặt Google/Telegram.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  BackHandler,
  FlatList,
  NativeScrollEvent,
  NativeSyntheticEvent,
  ScrollView,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import * as Font from 'expo-font';
import { MaterialIcons } from '@expo/vector-icons';
import {
  buildZoneSafetyAlertMessage,
  DEFAULT_ZONE_ID,
  FileIndexEntry,
  formatDiskBytes,
  formatSyncBytes,
  ListFileDocument,
  SwitchFolderMode,
  SyncProgress,
  ZoneSafetyAlert,
  ZoneSafetyResolutionAction,
} from '@foldersync/shared';
import {
  activateAndroidZone,
  buildSuggestedSubfolderName,
  discoverAndroidZones,
  joinOrCreateAndroidZone,
  pickAndSwitchAndroidSyncFolder,
  pickSafFolderWithInspection,
  probeAndroidLanPeers,
  readAndroidLocalListFast,
  resolveAndroidZoneSafetyAlert,
  runAndroidSyncNow,
  type MobileExistingFolderStrategy,
} from './src/services/android-sync-engine';
import { syncBackgroundTaskRegistration } from './src/services/mobile-background-sync';
import {
  loadMobileConfig,
  MobileAppState,
  patchMobileConfig,
  saveMobileConfig,
} from './src/storage/mobile-config';
import {
  deletePlatformFile,
  formatDisplayFolderPath,
  getMimeTypeFromFileName,
  MessengerUploadKind,
  MissingLocalFolderError,
  openPlatformFileExternal,
  pickAndCopyFilesToSyncFolder,
  readPlatformFileBase64,
  readPlatformFileText,
  renamePlatformFile,
  resolvePlatformFileUri,
  writePlatformFile,
} from './src/storage/platform-fs';
import { styles } from './src/styles';
import { ConfirmInlineBox, IconLabel, MaterialIconName, SearchInputBar } from './src/components/UiPrimitives';
import { ZonesModal } from './src/components/ZonesModal';
import {
  SettingsContextMenu,
  SettingsMenuButton,
  SettingsModal,
  SettingsSectionId,
} from './src/components/SettingsModal';
import {
  CreateFileModal,
  ExistingFolderDataModal,
  ExistingFolderPromptState,
  FileActionModal,
  FilePreviewModal,
  PreviewFileState,
  SwitchFolderModal,
  UploadPickerModal,
} from './src/components/FileModals';
import { OnboardingFlow } from './src/components/OnboardingFlow';

type PendingFolderDecision =
  | {
      kind: 'JOIN_ZONE';
      params: { zoneId?: string; zoneName: string; description?: string };
      prompt: ExistingFolderPromptState;
    }
  | {
      kind: 'SWITCH_FOLDER';
      mode: SwitchFolderMode;
      prompt: ExistingFolderPromptState;
    };

function getFileIconSpec(relativePath: string): {
  name: MaterialIconName;
  color: string;
  bg: string;
} {
  const ext = relativePath.split('.').pop()?.toLowerCase() ?? '';
  if (['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic', 'svg', 'bmp'].includes(ext)) {
    return { name: 'image', color: '#34d399', bg: 'rgba(16,185,129,0.14)' };
  }
  if (['mp4', 'mkv', 'mov', 'avi', 'webm', 'm4v'].includes(ext)) {
    return { name: 'movie', color: '#a78bfa', bg: 'rgba(139,92,246,0.16)' };
  }
  if (['mp3', 'wav', 'flac', 'm4a', 'ogg', 'aac'].includes(ext)) {
    return { name: 'audiotrack', color: '#f472b6', bg: 'rgba(236,72,153,0.14)' };
  }
  if (['md', 'txt', 'pdf', 'doc', 'docx', 'rtf'].includes(ext)) {
    return { name: 'description', color: '#60a5fa', bg: 'rgba(59,130,246,0.15)' };
  }
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) {
    return { name: 'folder-zip', color: '#fbbf24', bg: 'rgba(245,158,11,0.15)' };
  }
  if (['ts', 'tsx', 'js', 'jsx', 'json', 'py', 'html', 'css'].includes(ext)) {
    return { name: 'code', color: '#38bdf8', bg: 'rgba(56,189,248,0.15)' };
  }
  return { name: 'insert-drive-file', color: '#cbd5e1', bg: '#1e293b' };
}

function parseStatusBanner(message: string): {
  icon: MaterialIconName;
  color: string;
  text: string;
} {
  const prefixMap: Array<[string, MaterialIconName, string]> = [
    ['✅', 'check-circle', '#34d399'],
    ['❌', 'error', '#fb7185'],
    ['⚠️', 'warning-amber', '#fbbf24'],
    ['⏳', 'hourglass-top', '#818cf8'],
    ['ℹ️', 'info-outline', '#60a5fa'],
    ['🗑️', 'delete-outline', '#fb7185'],
    ['👋', 'logout', '#fbbf24'],
    ['⏱️', 'schedule', '#a78bfa'],
    ['🗳️', 'how-to-vote', '#818cf8'],
    ['↩️', 'undo', '#fbbf24'],
  ];
  const trimmed = message.trim();
  for (const [prefix, icon, color] of prefixMap) {
    if (trimmed.startsWith(prefix)) {
      return { icon, color, text: trimmed.slice(prefix.length).trim() };
    }
  }
  return { icon: 'info-outline', color: '#818cf8', text: trimmed };
}

function isImageFilePath(relativePath: string): boolean {
  const ext = relativePath.split('.').pop()?.toLowerCase() ?? '';
  return ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp'].includes(ext);
}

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

type ExplorerItem =
  | { type: 'DIR'; name: string; fullPath: string; count: number }
  | { type: 'FILE'; entry: FileIndexEntry };

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { errorMessage: string | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { errorMessage: null };
  }

  static getDerivedStateFromError(error: unknown) {
    return {
      errorMessage: error instanceof Error ? error.message : String(error || 'Lỗi không xác định'),
    };
  }

  render() {
    if (this.state.errorMessage) {
      return (
        <View style={[styles.centered, { padding: 24 }]}>
          <StatusBar style="light" />
          <View style={[styles.inlineRow, { marginBottom: 8 }]}>
            <MaterialIcons name="error-outline" size={22} color="#fbbf24" />
            <Text style={[styles.title, { fontSize: 18 }]}>Ứng dụng gặp lỗi khởi chạy</Text>
          </View>
          <Text style={[styles.subtitle, { textAlign: 'center', marginBottom: 16 }]}>
            {this.state.errorMessage}
          </Text>
          <TouchableOpacity
            style={styles.primaryBtn}
            onPress={() => this.setState({ errorMessage: null })}
          >
            <IconLabel
              icon="refresh"
              iconSize={16}
              iconColor="#ffffff"
              text="Thử tải lại"
              textStyle={styles.primaryBtnText}
            />
          </TouchableOpacity>
        </View>
      );
    }
    return this.props.children;
  }
}

function AppContent() {
  const [state, setState] = useState<MobileAppState | null>(null);
  const [doc, setDoc] = useState<ListFileDocument | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [pullRefreshing, setPullRefreshing] = useState(false);
  const [syncingZoneId, setSyncingZoneId] = useState<string | null>(null);
  const [probingLan, setProbingLan] = useState(false);
  const [syncProgress, setSyncProgress] = useState<SyncProgress | null>(null);
  const [statusMessage, setStatusMessage] = useState('');
  const [statusExpanded, setStatusExpanded] = useState(false);
  const [showScrollTop, setShowScrollTop] = useState(false);
  const [showStickyExplorerBar, setShowStickyExplorerBar] = useState(false);

  const [switchModalVisible, setSwitchModalVisible] = useState(false);
  const [settingsMenuOpen, setSettingsMenuOpen] = useState(false);
  const [activeSettingsSection, setActiveSettingsSection] = useState<SettingsSectionId | null>(
    null,
  );
  const [zonesModalVisible, setZonesModalVisible] = useState(false);
  const [createFileModalVisible, setCreateFileModalVisible] = useState(false);
  const [uploadPickerVisible, setUploadPickerVisible] = useState(false);

  const [resolvingSafetyAction, setResolvingSafetyAction] = useState(false);
  const [confirmSafetyAction, setConfirmSafetyAction] = useState<
    'CONFIRM_REPLACE_DELETE' | 'LEAVE_ZONE' | null
  >(null);
  const [localAvailablePaths, setLocalAvailablePaths] = useState<Set<string>>(new Set());
  const [searchQuery, setSearchQuery] = useState('');
  const [browseMode, setBrowseMode] = useState<'ALL' | 'FOLDER'>('ALL');
  const [currentSubDir, setCurrentSubDir] = useState('');

  const [previewFile, setPreviewFile] = useState<PreviewFileState | null>(null);
  const [previewTextDraft, setPreviewTextDraft] = useState('');
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewSaving, setPreviewSaving] = useState(false);
  const [actionFile, setActionFile] = useState<FileIndexEntry | null>(null);
  const [uploadingLocal, setUploadingLocal] = useState(false);
  const [discoveringOnboardingZones, setDiscoveringOnboardingZones] = useState(false);
  const [pendingFolderDecision, setPendingFolderDecision] =
    useState<PendingFolderDecision | null>(null);
  const [resolvingFolderDecision, setResolvingFolderDecision] = useState(false);

  const onboardingZonesFetchedRef = useRef(false);

  const uriMapRef = useRef<Map<string, string>>(new Map());
  const zoneViewCacheRef = useRef<
    Map<string, { doc: ListFileDocument; uriMap: Map<string, string> }>
  >(new Map());
  const reloadSeqRef = useRef(0);
  const suppressForegroundSyncRef = useRef(false);
  const syncingRef = useRef(false);
  const pendingSyncReasonRef = useRef<string | null>(null);
  const stateRef = useRef<MobileAppState | null>(null);
  const appStateRef = useRef(AppState.currentState);
  const mainListRef = useRef<FlatList<ExplorerItem>>(null);
  const explorerTopYRef = useRef(220);
  const searchInputRef = useRef<React.ComponentRef<typeof TextInput>>(null);
  const bgSyncInitRef = useRef(false);

  const scrollToTop = useCallback(() => {
    mainListRef.current?.scrollToOffset({ offset: 0, animated: true });
  }, []);

  const handleStickySearchPress = useCallback(() => {
    const targetY = Math.max(0, explorerTopYRef.current - 6);
    mainListRef.current?.scrollToOffset({ offset: targetY, animated: true });
    setTimeout(() => {
      searchInputRef.current?.focus();
    }, 220);
  }, []);

  const handleMainScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const y = e.nativeEvent.contentOffset.y;
    setShowScrollTop((prev) => (y > 200 ? true : y < 150 ? false : prev));
    const stickyTrigger = Math.max(120, explorerTopYRef.current + 36);
    setShowStickyExplorerBar((prev) =>
      y > stickyTrigger + 12 ? true : y < stickyTrigger - 12 ? false : prev,
    );
  }, []);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    setStatusExpanded(false);
  }, [statusMessage]);

  const reloadLocalState = useCallback(async (overrideState?: MobileAppState) => {
    const seq = ++reloadSeqRef.current;
    try {
      const loaded = overrideState ?? (await loadMobileConfig());
      if (seq !== reloadSeqRef.current) return;
      setState(loaded);

      const zoneKey = loaded.activeZoneId || DEFAULT_ZONE_ID;
      const cached = zoneViewCacheRef.current.get(zoneKey);
      if (cached) {
        uriMapRef.current = cached.uriMap;
        setLocalAvailablePaths(new Set(cached.uriMap.keys()));
        setDoc(cached.doc);
      }

      if (!loaded.syncDirectoryUri) {
        setDoc(null);
        return;
      }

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
          const cleanedState = await patchMobileConfig((latest) => {
            const latestAlerts = { ...(latest.safetyAlerts ?? {}) };
            delete latestAlerts[zoneKey];
            return { ...latest, safetyAlerts: latestAlerts };
          });
          if (seq === reloadSeqRef.current) setState(cleanedState);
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
            safetyAlerts: { ...(latest.safetyAlerts ?? {}), [zoneKey]: alert },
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
    } catch (err) {
      if (seq !== reloadSeqRef.current) return;
      setStatusMessage(
        `⚠️ Không thể đọc toàn bộ thư mục: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }, []);

  const probeLanStatusSilently = useCallback(async (showSpinner = false) => {
    if (showSpinner) setProbingLan(true);
    try {
      const res = await probeAndroidLanPeers();
      setState((prev) =>
        prev
          ? {
              ...prev,
              lastTransferStatus: res.updatedState.lastTransferStatus,
              lanAuthSecret: res.updatedState.lanAuthSecret,
            }
          : res.updatedState,
      );
    } catch {
      // ignore background probe errors
    } finally {
      if (showSpinner) setProbingLan(false);
    }
  }, []);

  const handleSyncNow = useCallback(async (reason = 'MANUAL') => {
    if (syncingRef.current) {
      pendingSyncReasonRef.current = reason;
      return;
    }
    const targetZoneId = stateRef.current?.activeZoneId || DEFAULT_ZONE_ID;
    syncingRef.current = true;
    setSyncing(true);
    setSyncingZoneId(targetZoneId);
    setSyncProgress(null);
    setStatusMessage('⏳ Đang đồng bộ...');
    try {
      const res = await runAndroidSyncNow(reason, (progress) => {
        setSyncProgress(progress);
        if (progress?.message) setStatusMessage(`⏳ ${progress.message}`);
      });
      const fresh = await loadMobileConfig();
      const isSameViewingZone = (stateRef.current?.activeZoneId || DEFAULT_ZONE_ID) === res.zoneId;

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
        zoneViewCacheRef.current.set(res.zoneId, { doc: res.document, uriMap: res.uriMap });
        if (isSameViewingZone) {
          uriMapRef.current = res.uriMap;
          setLocalAvailablePaths(new Set(res.uriMap.keys()));
          setDoc(res.document);
          setState(fresh);
        } else {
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

  useEffect(() => {
    void Font.loadAsync(MaterialIcons.font).catch(() => undefined);
    void reloadLocalState();
    void probeLanStatusSilently();
  }, [reloadLocalState, probeLanStatusSilently]);

  useEffect(() => {
    if (!state || bgSyncInitRef.current) return;
    bgSyncInitRef.current = true;
    void syncBackgroundTaskRegistration(
      state.backgroundSync.enabled,
      state.backgroundSync.intervalMinutes,
    ).catch(() => undefined);
  }, [state]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      const prev = appStateRef.current;
      appStateRef.current = nextState;
      if (
        (prev === 'background' || prev === 'inactive') &&
        nextState === 'active' &&
        !suppressForegroundSyncRef.current
      ) {
        const cur = stateRef.current;
        if (cur?.syncDirectoryUri && (cur.googleAuth.accessToken || cur.googleAuth.refreshToken)) {
          void probeLanStatusSilently();
          const activeZId = cur.activeZoneId || DEFAULT_ZONE_ID;
          const activeAlert = cur.safetyAlerts?.[activeZId];
          if (activeAlert?.kind === 'LOW_DISK_SPACE') {
            void (async () => {
              const res = await resolveAndroidZoneSafetyAlert(
                activeZId,
                'RETRY_AFTER_FREE_SPACE',
                (p) => setSyncProgress(p),
              ).catch(() => null);
              if (res && !res.pausedAlert) {
                setState(res.updatedState);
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

  useEffect(() => {
    if (!state) return;
    const connected = Boolean(state.googleAuth.accessToken || state.googleAuth.refreshToken);
    const hasZoneFolder = Boolean(
      state.syncDirectoryUri &&
        (state.zones ?? []).some((z) => z.joined && Boolean(z.localFolderPath)),
    );
    if (!connected || hasZoneFolder) {
      onboardingZonesFetchedRef.current = false;
      return;
    }
    if (onboardingZonesFetchedRef.current) return;
    onboardingZonesFetchedRef.current = true;
    setDiscoveringOnboardingZones(true);
    void discoverAndroidZones()
      .then((updated) => {
        setState((prev) => (prev ? { ...prev, zones: updated.zones } : updated));
      })
      .catch(() => {
        // Giữ nguyên danh sách cục bộ nếu đang offline tạm thời
      })
      .finally(() => {
        setDiscoveringOnboardingZones(false);
      });
  }, [state]);

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      const hasOpenModal =
        zonesModalVisible ||
        switchModalVisible ||
        settingsMenuOpen ||
        activeSettingsSection !== null ||
        pendingFolderDecision !== null ||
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
    settingsMenuOpen,
    activeSettingsSection,
    pendingFolderDecision,
    previewFile,
    actionFile,
    createFileModalVisible,
    uploadPickerVisible,
    browseMode,
    currentSubDir,
  ]);

  const handleSwitchActiveZone = useCallback(
    async (zoneId: string, zoneName?: string) => {
      const curState = stateRef.current;
      if (!curState || zoneId === (curState.activeZoneId || DEFAULT_ZONE_ID)) return;
      const target = (curState.zones ?? []).find((z) => z.zoneId === zoneId && z.joined);
      if (!target || !target.localFolderPath) {
        throw new Error('Vùng này chưa được chọn thư mục trên điện thoại.');
      }

      setCurrentSubDir('');
      mainListRef.current?.scrollToOffset({ offset: 0, animated: false });
      setShowScrollTop(false);
      setShowStickyExplorerBar(false);
      setState({
        ...curState,
        activeZoneId: zoneId,
        syncDirectoryUri: target.localFolderPath,
        lastSyncedRevision: target.lastSyncedRevision,
        lastSyncedAt: target.lastSyncedAt,
      });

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
          `⚠️ Lỗi chuyển vùng: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
    [reloadLocalState],
  );

  const handleResolveSafetyAlert = useCallback(
    async (alert: ZoneSafetyAlert, action: ZoneSafetyResolutionAction) => {
      if (resolvingSafetyAction || syncingRef.current) return;
      const usesPicker = action === 'RECREATE_AND_RESTORE' || action === 'REBIND_FOLDER';
      if (usesPicker) suppressForegroundSyncRef.current = true;
      setResolvingSafetyAction(true);
      try {
        const res = await resolveAndroidZoneSafetyAlert(alert.zoneId, action, (p) => {
          setSyncProgress(p);
          if (p?.message) setStatusMessage(`⏳ ${p.message}`);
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
          const zKey = res.updatedState.activeZoneId || DEFAULT_ZONE_ID;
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
          `❌ Lỗi xử lý cảnh báo: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        setResolvingSafetyAction(false);
        setSyncProgress(null);
        if (usesPicker) suppressForegroundSyncRef.current = false;
      }
    },
    [reloadLocalState, resolvingSafetyAction],
  );

  const runSafFolderAction = async (
    action: () => Promise<void>,
    errorPrefix: string,
  ) => {
    suppressForegroundSyncRef.current = true;
    try {
      await action();
    } catch (err) {
      setStatusMessage(`${errorPrefix}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      suppressForegroundSyncRef.current = false;
    }
  };

  const finalizeSwitchFolder = async (
    mode: SwitchFolderMode,
    preselectedFolderUri: string,
    strategy: MobileExistingFolderStrategy,
  ) => {
    const picked = await pickAndSwitchAndroidSyncFolder(mode, {
      preselectedFolderUri,
      existingDataStrategy: strategy,
    });
    if (picked) {
      setState(picked.state);
      setStatusMessage(
        mode === 'COPY_EXISTING'
          ? `✅ Đã đổi thư mục và copy ${picked.copiedCount} file sang nơi mới.`
          : '✅ Đã chuyển sang thư mục đồng bộ mới.',
      );
      await reloadLocalState(picked.state);
    }
  };

  const finalizeJoinZone = async (
    params: { zoneId?: string; zoneName: string; description?: string },
    preselectedFolderUri: string,
    strategy: MobileExistingFolderStrategy,
  ) => {
    const updated = await joinOrCreateAndroidZone({
      ...params,
      preselectedFolderUri,
      existingDataStrategy: strategy,
    });
    if (updated) {
      stateRef.current = updated;
      setState(updated);
      setCurrentSubDir('');
      await reloadLocalState(updated);
      triggerSyncIfConnected(
        params.zoneId ? 'ZONE_JOINED' : 'ZONE_CREATED',
        `✅ Đã tham gia vùng "${params.zoneName}".`,
        `✅ Đã tham gia vùng "${params.zoneName}", đang đồng bộ...`,
      );
    }
  };

  const handleConfirmSwitchFolder = (mode: SwitchFolderMode) => {
    setSwitchModalVisible(false);
    void runSafFolderAction(async () => {
      const activeZId = stateRef.current?.activeZoneId || DEFAULT_ZONE_ID;
      const activeZName =
        (stateRef.current?.zones ?? []).find((z) => z.zoneId === activeZId)?.zoneName ?? activeZId;
      const picked = await pickSafFolderWithInspection({
        excludeZoneId: activeZId,
        suggestedLabel: activeZName,
      });
      if (!picked) return;
      if (picked.existingCount > 0) {
        setPendingFolderDecision({
          kind: 'SWITCH_FOLDER',
          mode,
          prompt: {
            folderUri: picked.folderUri,
            existingCount: picked.existingCount,
            samplePaths: picked.samplePaths,
            targetZoneName: activeZName,
            suggestedSubfolderName: buildSuggestedSubfolderName(activeZName),
          },
        });
        return;
      }
      await finalizeSwitchFolder(mode, picked.folderUri, 'MERGE_ALL');
    }, '❌ Lỗi đổi thư mục');
  };

  const handlePickAndJoinZone = (params: {
    zoneId?: string;
    zoneName: string;
    description?: string;
  }) =>
    runSafFolderAction(async () => {
      const picked = await pickSafFolderWithInspection({
        excludeZoneId: params.zoneId,
        suggestedLabel: params.zoneName,
      });
      if (!picked) return;
      if (picked.existingCount > 0) {
        setPendingFolderDecision({
          kind: 'JOIN_ZONE',
          params,
          prompt: {
            folderUri: picked.folderUri,
            existingCount: picked.existingCount,
            samplePaths: picked.samplePaths,
            targetZoneName: params.zoneName,
            suggestedSubfolderName: buildSuggestedSubfolderName(params.zoneName),
          },
        });
        return;
      }
      await finalizeJoinZone(params, picked.folderUri, 'MERGE_ALL');
    }, '❌ Lỗi tham gia vùng');

  const handleResolveExistingFolderDecision = async (strategy: MobileExistingFolderStrategy) => {
    const decision = pendingFolderDecision;
    if (!decision) return;
    setResolvingFolderDecision(true);
    try {
      await runSafFolderAction(async () => {
        if (decision.kind === 'JOIN_ZONE') {
          await finalizeJoinZone(decision.params, decision.prompt.folderUri, strategy);
        } else {
          await finalizeSwitchFolder(decision.mode, decision.prompt.folderUri, strategy);
        }
        setPendingFolderDecision(null);
      }, decision.kind === 'JOIN_ZONE' ? '❌ Lỗi tham gia vùng' : '❌ Lỗi đổi thư mục');
    } finally {
      setResolvingFolderDecision(false);
    }
  };

  const handleChooseAnotherFolder = () => {
    const decision = pendingFolderDecision;
    setPendingFolderDecision(null);
    if (!decision) return;
    if (decision.kind === 'JOIN_ZONE') {
      void handlePickAndJoinZone(decision.params);
    } else {
      handleConfirmSwitchFolder(decision.mode);
    }
  };

  const refreshZonesFromCloud = async () => {
    const cur = stateRef.current;
    if (!cur?.googleAuth.accessToken && !cur?.googleAuth.refreshToken) return;
    setDiscoveringOnboardingZones(true);
    try {
      const updated = await discoverAndroidZones();
      setState((prev) => (prev ? { ...prev, zones: updated.zones } : updated));
    } catch (err) {
      setStatusMessage(
        `⚠️ Không tải được danh sách vùng: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setDiscoveringOnboardingZones(false);
    }
  };

  const refreshZonesFromCloudSilently = async () => {
    const cur = stateRef.current;
    if (!cur?.googleAuth.accessToken && !cur?.googleAuth.refreshToken) return;
    try {
      const updated = await discoverAndroidZones();
      setState((prev) => (prev ? { ...prev, zones: updated.zones } : updated));
    } catch {
      // ignore if offline or unauthenticated
    }
  };

  const triggerSyncIfConnected = (reason: string, fallbackMsg: string, connectedMsg: string) => {
    const cur = stateRef.current ?? state;
    const hasCloudAuth = Boolean(cur?.googleAuth.accessToken || cur?.googleAuth.refreshToken);
    setStatusMessage(hasCloudAuth ? connectedMsg : fallbackMsg);
    if (hasCloudAuth) void handleSyncNow(reason);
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
        setPreviewFile({ entry, kind: 'IMAGE', dataUri: `data:${mime};base64,${b64}` });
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

  const handleSavePreviewText = async () => {
    if (!state?.syncDirectoryUri || !previewFile || previewFile.kind !== 'TEXT') return;
    setPreviewSaving(true);
    try {
      await writePlatformFile(
        state.syncDirectoryUri,
        uriMapRef.current,
        previewFile.entry.relativePath,
        previewTextDraft,
        false,
      );
      await reloadLocalState();
      const savedPath = previewFile.entry.relativePath;
      setPreviewFile(null);
      triggerSyncIfConnected(
        'FILE_SAVED',
        `✅ Đã lưu "${savedPath}". Bấm Đồng bộ ngay để đẩy lên PC!`,
        `✅ Đã lưu "${savedPath}", đang tự đồng bộ lên Cloud...`,
      );
    } catch (err) {
      setStatusMessage(`❌ Lỗi lưu file: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setPreviewSaving(false);
    }
  };

  const handleRenameActionFile = async (entry: FileIndexEntry, nextPath: string) => {
    if (!state?.syncDirectoryUri) return;
    const trimmed = nextPath.trim().replace(/^\/+/, '');
    if (!trimmed || trimmed === entry.relativePath) {
      setActionFile(null);
      return;
    }
    try {
      await renamePlatformFile(state.syncDirectoryUri, uriMapRef.current, entry.relativePath, trimmed);
      await reloadLocalState();
      setActionFile(null);
      triggerSyncIfConnected(
        'FILE_RENAMED',
        `✅ Đã đổi tên thành "${trimmed}".`,
        `✅ Đã đổi tên thành "${trimmed}", đang tự đồng bộ lên Cloud...`,
      );
    } catch (err) {
      setStatusMessage(
        `❌ Lỗi đổi tên file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const handleDeleteActionFile = async (entry: FileIndexEntry) => {
    if (!state?.syncDirectoryUri) return;
    const deletedName = entry.relativePath;
    try {
      await deletePlatformFile(state.syncDirectoryUri, uriMapRef.current.get(deletedName), deletedName);
      uriMapRef.current.delete(deletedName);
      await reloadLocalState();
      setActionFile(null);
      triggerSyncIfConnected(
        'FILE_DELETED',
        `🗑️ Đã xóa "${deletedName}" khỏi điện thoại.`,
        `🗑️ Đã xóa "${deletedName}" khỏi điện thoại, đang tự đồng bộ xóa lên Cloud...`,
      );
    } catch (err) {
      setStatusMessage(`❌ Lỗi xóa file: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleCreateNewFile = async (fileName: string, content: string): Promise<boolean> => {
    if (!state?.syncDirectoryUri) return false;
    const rawName = fileName.trim().replace(/^\/+/, '');
    if (!rawName) return false;
    const targetRelPath =
      browseMode === 'FOLDER' && currentSubDir && !rawName.includes('/')
        ? `${currentSubDir}/${rawName}`
        : rawName;
    try {
      await writePlatformFile(state.syncDirectoryUri, uriMapRef.current, targetRelPath, content, false);
      await reloadLocalState();
      setCreateFileModalVisible(false);
      triggerSyncIfConnected(
        'FILE_CREATED',
        `✅ Đã tạo file "${targetRelPath}".`,
        `✅ Đã tạo file "${targetRelPath}", đang tự đồng bộ lên Cloud...`,
      );
      return true;
    } catch (err) {
      setStatusMessage(
        `❌ Lỗi tạo file mới: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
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
        kind,
        targetSubDir: browseMode === 'FOLDER' ? currentSubDir : '',
      });
      if (copied.length > 0) {
        await reloadLocalState();
        triggerSyncIfConnected(
          'MOBILE_UPLOAD',
          `✅ Đã thêm ${copied.length} tệp vào thư mục. Bấm Đồng bộ ngay để đẩy lên PC!`,
          `✅ Đã thêm ${copied.length} tệp, đang tự đồng bộ lên Cloud...`,
        );
      } else {
        setStatusMessage('ℹ️ Đã hủy chọn tệp.');
      }
    } catch (err) {
      setStatusMessage(`❌ Lỗi chọn file: ${err instanceof Error ? err.message : String(err)}`);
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
  };

  if (!state) {
    return (
      <View style={styles.centered}>
        <ActivityIndicator size="large" color="#6366f1" />
      </View>
    );
  }

  const isGoogleConnected = Boolean(
    state.googleAuth.accessToken || state.googleAuth.refreshToken,
  );
  const hasJoinedZoneFolder = Boolean(
    state.syncDirectoryUri &&
      (state.zones ?? []).some((z) => z.joined && Boolean(z.localFolderPath)),
  );

  if (!isGoogleConnected || !hasJoinedZoneFolder) {
    return (
      <>
        <OnboardingFlow
          state={state}
          isGoogleConnected={isGoogleConnected}
          discoveringZones={discoveringOnboardingZones}
          statusMessage={statusMessage}
          statusExpanded={statusExpanded}
          onToggleStatusExpanded={() => setStatusExpanded((prev) => !prev)}
          onClearStatusMessage={() => setStatusMessage('')}
          onStatusMessage={setStatusMessage}
          onStateChange={setState}
          onGoogleSignedIn={(updated) => {
            onboardingZonesFetchedRef.current = false;
            stateRef.current = updated;
            setState(updated);
          }}
          onRefreshZones={refreshZonesFromCloud}
          onPickAndJoinZone={handlePickAndJoinZone}
          parseStatusBanner={parseStatusBanner}
        />
        <ExistingFolderDataModal
          prompt={pendingFolderDecision?.prompt ?? null}
          busy={resolvingFolderDecision}
          onClose={() => setPendingFolderDecision(null)}
          onChooseSubfolder={() => void handleResolveExistingFolderDecision('CREATE_SUBFOLDER')}
          onChooseMerge={() => void handleResolveExistingFolderDecision('MERGE_ALL')}
          onChooseAnother={handleChooseAnotherFolder}
        />
      </>
    );
  }

  const activeEntries = doc?.entries.filter((e) => e.status === 'ACTIVE') ?? [];
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredEntries = normalizedQuery
    ? activeEntries.filter((e) => e.relativePath.toLowerCase().includes(normalizedQuery))
    : activeEntries;

  const activeZoneId = state.activeZoneId || DEFAULT_ZONE_ID;
  const activeZoneObj = (state.zones ?? []).find((z) => z.zoneId === activeZoneId);
  const activeZoneTitle = activeZoneObj?.zoneName || state.activeZoneId || DEFAULT_ZONE_ID;
  const activeSafetyAlert = state.safetyAlerts?.[activeZoneId] ?? null;
  const joinedZones = (state.zones ?? []).filter((z) => z.joined);

  const explorerItems: ExplorerItem[] = (() => {
    if (browseMode === 'ALL' || searchQuery.trim()) {
      return filteredEntries.map((entry) => ({ type: 'FILE', entry }));
    }
    const prefix = currentSubDir ? `${currentSubDir}/` : '';
    const dirCounts = new Map<string, number>();
    const filesInDir: FileIndexEntry[] = [];
    for (const entry of filteredEntries) {
      if (prefix && !entry.relativePath.startsWith(prefix)) continue;
      const rest = prefix ? entry.relativePath.slice(prefix.length) : entry.relativePath;
      const slashIdx = rest.indexOf('/');
      if (slashIdx >= 0) {
        const dirName = rest.slice(0, slashIdx);
        dirCounts.set(dirName, (dirCounts.get(dirName) ?? 0) + 1);
      } else {
        filesInDir.push(entry);
      }
    }
    return [
      ...Array.from(dirCounts.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, count]) => ({
          type: 'DIR' as const,
          name,
          fullPath: prefix ? `${prefix}${name}` : name,
          count,
        })),
      ...filesInDir.map((entry) => ({ type: 'FILE' as const, entry })),
    ];
  })();

  const bannerToneStyle = statusMessage.startsWith('❌')
    ? styles.statusBannerError
    : statusMessage.startsWith('✅')
      ? styles.statusBannerSuccess
      : styles.statusBannerInfo;

  const overallTotal = syncProgress?.total ?? 0;
  const overallCurrent = Math.min(syncProgress?.current ?? 0, overallTotal);
  const overallBytesTotal = syncProgress?.overallBytesTotal ?? 0;
  const overallBytesDone = Math.min(syncProgress?.overallBytesDone ?? 0, overallBytesTotal);
  const overallPercent =
    overallBytesTotal > 0
      ? Math.min(100, Math.round((overallBytesDone / overallBytesTotal) * 100))
      : overallTotal > 0
        ? Math.min(100, Math.round((overallCurrent / overallTotal) * 100))
        : 0;
  const fileBytesTotal = syncProgress?.fileBytesTotal ?? 0;
  const fileBytesDone = Math.min(syncProgress?.fileBytesDone ?? 0, fileBytesTotal);
  const filePercent =
    fileBytesTotal > 0
      ? Math.min(100, Math.round((fileBytesDone / fileBytesTotal) * 100))
      : overallPercent;
  const showDualBars =
    overallTotal > 0 &&
    (syncProgress?.phase === 'DOWNLOADING' ||
      syncProgress?.phase === 'UPLOADING' ||
      syncProgress?.phase === 'FINALIZING');
  const syncingZoneLabel = syncingZoneId
    ? (state.zones ?? []).find((z) => z.zoneId === syncingZoneId)?.zoneName ?? syncingZoneId
    : null;
  const lanPeersOnline = state.lastTransferStatus?.reachablePeers ?? [];
  const transferMode = state.transferMode ?? 'AUTO';
  const showLanBadge =
    isGoogleConnected && lanPeersOnline.length > 0 && transferMode !== 'CLOUD_ONLY';

  const listHeaderElement = (
    <>
      {/* Current Folder & Sync Trigger Card */}
      <View style={styles.card}>
        <View style={styles.cardHeaderRow}>
          <Text style={styles.sectionLabel}>VÙNG: {activeZoneTitle.toUpperCase()}</Text>
          <Text style={styles.fileCountPill}>{activeEntries.length} file</Text>
        </View>
        <View style={[styles.inlineRowStart, { marginBottom: 9 }]}>
          <MaterialIcons name="folder" size={16} color="#f59e0b" />
          <Text style={[styles.folderUri, { flex: 1, marginBottom: 0 }]} numberOfLines={2}>
            {formatDisplayFolderPath(state.syncDirectoryUri ?? '')}
          </Text>
        </View>

        <TouchableOpacity
          style={styles.fullWidthPrimaryBtn}
          onPress={() => void handleSyncNow('MANUAL')}
        >
          <View style={styles.inlineRow}>
            {syncing ? (
              <ActivityIndicator size="small" color="#ffffff" />
            ) : (
              <MaterialIcons name="sync" size={16} color="#ffffff" />
            )}
            <Text style={styles.primaryBtnText}>
              {syncing ? 'Đang đồng bộ nền...' : 'Đồng bộ ngay'}
            </Text>
          </View>
        </TouchableOpacity>

        <View style={styles.rowGap}>
          <TouchableOpacity
            style={[styles.secondaryBtn, { flex: 1 }]}
            onPress={() => {
              setZonesModalVisible(true);
              void refreshZonesFromCloudSilently();
            }}
          >
            <IconLabel
              icon="public"
              iconSize={15}
              iconColor="#60a5fa"
              text="Quản lý vùng"
              textStyle={styles.secondaryBtnText}
            />
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.secondaryBtn, { flex: 1 }]}
            onPress={() => setSwitchModalVisible(true)}
          >
            <IconLabel
              icon="drive-file-move"
              iconSize={15}
              iconColor="#f59e0b"
              text="Đổi thư mục"
              textStyle={styles.secondaryBtnText}
            />
          </TouchableOpacity>
        </View>

        {syncing ? (
          <View style={styles.progressWrap}>
            <View style={styles.progressBgHintRow}>
              <Text style={styles.progressBgHintText} numberOfLines={1}>
                {syncingZoneLabel
                  ? `Đang đồng bộ nền vùng "${syncingZoneLabel}"`
                  : 'Đang đồng bộ nền'}
              </Text>
              {syncProgress?.transport ? (
                <View
                  style={[
                    styles.inlineRowStart,
                    styles.progressTransportTag,
                    syncProgress.transport === 'LAN' && styles.progressTransportTagLan,
                  ]}
                >
                  <MaterialIcons
                    name={syncProgress.transport === 'LAN' ? 'bolt' : 'cloud-queue'}
                    size={11}
                    color={syncProgress.transport === 'LAN' ? '#6ee7b7' : '#7dd3fc'}
                  />
                  <Text
                    style={{
                      color: syncProgress.transport === 'LAN' ? '#6ee7b7' : '#7dd3fc',
                      fontSize: 10,
                      fontWeight: '700',
                    }}
                  >
                    {syncProgress.transport === 'LAN' ? 'LAN' : 'Drive'}
                  </Text>
                </View>
              ) : null}
            </View>
            {showDualBars ? (
              <>
                <View style={styles.progressMetaRow}>
                  <View style={styles.progressBadgeRow}>
                    <View style={styles.progressBadgeWrap}>
                      <Text style={styles.progressBadgeText}>TỔNG</Text>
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
                    style={[styles.progressFill, { width: `${Math.max(2, overallPercent)}%` }]}
                  />
                </View>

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
                        style={[styles.progressSubFill, { width: `${Math.max(2, filePercent)}%` }]}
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
                            : 100
                        }%`,
                        opacity: overallTotal > 0 ? 1 : 0.35,
                      },
                    ]}
                  />
                </View>
              </>
            )}
          </View>
        ) : null}

        {!isGoogleConnected ? (
          <TouchableOpacity
            style={[styles.secondaryBtn, { marginTop: 8 }]}
            onPress={() => setActiveSettingsSection('ACCOUNT')}
          >
            <IconLabel
              icon="link"
              iconSize={15}
              iconColor="#60a5fa"
              text="Kết nối Google Drive"
              textStyle={styles.secondaryBtnText}
            />
          </TouchableOpacity>
        ) : null}

        {statusMessage
          ? (() => {
              const parsed = parseStatusBanner(statusMessage);
              return (
                <View style={[styles.statusBanner, bannerToneStyle]}>
                  <MaterialIcons
                    name={parsed.icon}
                    size={16}
                    color={parsed.color}
                    style={{ marginTop: 1 }}
                  />
                  <TouchableOpacity
                    style={{ flex: 1 }}
                    activeOpacity={0.8}
                    onPress={() => setStatusExpanded((prev) => !prev)}
                  >
                    <Text
                      style={styles.statusText}
                      numberOfLines={statusExpanded ? undefined : 3}
                    >
                      {parsed.text}
                    </Text>
                    {!statusExpanded &&
                    (parsed.text.length > 110 || parsed.text.includes('\n')) ? (
                      <Text style={styles.statusExpandHint}>Chạm để xem đầy đủ</Text>
                    ) : null}
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={styles.statusCloseBtn}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    onPress={() => setStatusMessage('')}
                  >
                    <MaterialIcons name="close" size={16} color="#94a3b8" />
                  </TouchableOpacity>
                </View>
              );
            })()
          : null}
      </View>

      {/* Safety Alert Guard Card */}
      {activeSafetyAlert ? (
        <View style={styles.safetyAlertCard}>
          <View style={[styles.inlineRowStart, { marginBottom: 4 }]}>
            <MaterialIcons
              name={
                activeSafetyAlert.kind === 'MISSING_LOCAL_FOLDER'
                  ? 'folder-off'
                  : activeSafetyAlert.kind === 'LOW_DISK_SPACE'
                    ? 'sd-storage'
                    : 'shield'
              }
              size={16}
              color="#fde68a"
            />
            <Text style={[styles.safetyAlertTitle, { marginBottom: 0, flex: 1 }]}>
              {activeSafetyAlert.kind === 'MISSING_LOCAL_FOLDER'
                ? 'Thư mục đồng bộ không tồn tại'
                : activeSafetyAlert.kind === 'LOW_DISK_SPACE'
                  ? 'Bộ nhớ điện thoại gần đầy'
                  : 'Tạm dừng đồng bộ xóa hàng loạt'}
            </Text>
          </View>
          <Text style={styles.safetyAlertBody}>{activeSafetyAlert.message}</Text>

          {activeSafetyAlert.sampleMissingPaths && activeSafetyAlert.sampleMissingPaths.length > 0 ? (
            <Text style={[styles.fileMeta, { marginBottom: 8 }]} numberOfLines={3}>
              File bị mất cục bộ: {activeSafetyAlert.sampleMissingPaths.slice(0, 5).join(', ')}
              {activeSafetyAlert.missingCount > 5
                ? ` (+${activeSafetyAlert.missingCount - 5} file nữa)`
                : ''}
            </Text>
          ) : null}

          {confirmSafetyAction === 'CONFIRM_REPLACE_DELETE' ? (
            <ConfirmInlineBox
              title="Xác nhận xóa thay thế lên Cloud?"
              body={`Sẽ xóa ${activeSafetyAlert.missingCount} file cũ trên toàn mạng để khớp thư mục mới hiện tại.`}
              confirmLabel={resolvingSafetyAction ? 'Đang xử lý...' : 'Xóa vĩnh viễn'}
              busy={resolvingSafetyAction}
              onCancel={() => setConfirmSafetyAction(null)}
              onConfirm={() => void handleResolveSafetyAlert(activeSafetyAlert, 'CONFIRM_REPLACE_DELETE')}
            />
          ) : confirmSafetyAction === 'LEAVE_ZONE' ? (
            <ConfirmInlineBox
              title="Rời vùng trên máy này?"
              body="Máy sẽ rời vùng hiện tại và không ảnh hưởng tới file trên máy khác."
              confirmLabel={resolvingSafetyAction ? 'Đang rời...' : 'Rời vùng'}
              confirmTone="warn"
              busy={resolvingSafetyAction}
              onCancel={() => setConfirmSafetyAction(null)}
              onConfirm={() => void handleResolveSafetyAlert(activeSafetyAlert, 'LEAVE_ZONE')}
            />
          ) : activeSafetyAlert.kind === 'MISSING_LOCAL_FOLDER' ? (
            <View style={[styles.rowGap, { marginTop: 6 }]}>
              <TouchableOpacity
                style={[styles.primaryBtn, { flex: 1, paddingVertical: 8 }]}
                disabled={resolvingSafetyAction}
                onPress={() => void handleResolveSafetyAlert(activeSafetyAlert, 'RECREATE_AND_RESTORE')}
              >
                <IconLabel
                  icon="folder-open"
                  iconSize={13}
                  iconColor="#ffffff"
                  text={resolvingSafetyAction ? 'Đang xử lý...' : 'Chọn & Khôi phục'}
                  textStyle={[styles.primaryBtnText, { fontSize: 11 }]}
                />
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
                onPress={() => void handleResolveSafetyAlert(activeSafetyAlert, 'RETRY_AFTER_FREE_SPACE')}
              >
                <IconLabel
                  icon="refresh"
                  iconSize={13}
                  iconColor="#ffffff"
                  text={resolvingSafetyAction ? 'Đang kiểm tra...' : 'Thử lại'}
                  textStyle={[styles.primaryBtnText, { fontSize: 11 }]}
                />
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
                <IconLabel
                  icon="restore"
                  iconSize={13}
                  iconColor="#ffffff"
                  text="Khôi phục cũ"
                  textStyle={[styles.primaryBtnText, { fontSize: 11 }]}
                />
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.dangerSolidBtn, { paddingVertical: 8, paddingHorizontal: 10 }]}
                disabled={resolvingSafetyAction}
                onPress={() => setConfirmSafetyAction('CONFIRM_REPLACE_DELETE')}
              >
                <IconLabel
                  icon="delete-forever"
                  iconSize={13}
                  iconColor="#ffffff"
                  text="Xóa thay thế"
                  textStyle={[styles.primaryBtnText, { fontSize: 11 }]}
                />
              </TouchableOpacity>
            </View>
          )}
        </View>
      ) : null}

      {/* File Explorer Card Header */}
      <View
        style={styles.explorerCardTop}
        onLayout={(e) => {
          explorerTopYRef.current = e.nativeEvent.layout.y;
        }}
      >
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
              <IconLabel
                icon={browseMode === 'FOLDER' ? 'view-list' : 'folder-open'}
                iconSize={13}
                iconColor="#e2e8f0"
                text={browseMode === 'FOLDER' ? 'Tất cả' : 'Thư mục'}
                textStyle={styles.miniChipText}
              />
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.miniChipBtn}
              onPress={() => setCreateFileModalVisible(true)}
            >
              <IconLabel
                icon="note-add"
                iconSize={13}
                iconColor="#e2e8f0"
                text="Tạo file"
                textStyle={styles.miniChipText}
              />
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.miniChipBtn, styles.miniChipPrimary]}
              disabled={uploadingLocal}
              onPress={() => setUploadPickerVisible(true)}
            >
              <IconLabel
                icon={uploadingLocal ? 'hourglass-top' : 'file-upload'}
                iconSize={13}
                iconColor="#c7d2fe"
                text={uploadingLocal ? 'Đang thêm...' : 'Tải lên'}
                textStyle={styles.miniChipPrimaryText}
              />
            </TouchableOpacity>
          </View>
        </View>

        {browseMode === 'FOLDER' && !searchQuery.trim() && currentSubDir ? (
          <View style={styles.breadcrumbBar}>
            <TouchableOpacity style={styles.breadcrumbChip} onPress={() => setCurrentSubDir('')}>
              <IconLabel
                icon="home"
                iconSize={12}
                iconColor="#cbd5e1"
                text="Gốc"
                textStyle={styles.breadcrumbText}
              />
            </TouchableOpacity>
            {currentSubDir.split('/').map((seg, idx, arr) => {
              const targetPath = arr.slice(0, idx + 1).join('/');
              const isLast = idx === arr.length - 1;
              return (
                <React.Fragment key={targetPath}>
                  <MaterialIcons name="chevron-right" size={14} color="#64748b" />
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

        {activeEntries.length > 0 ? (
          <SearchInputBar
            inputRef={searchInputRef}
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder="Tìm nhanh tên file..."
          />
        ) : null}
      </View>
    </>
  );

  return (
    <View style={styles.container}>
      <StatusBar style="light" />

      {/* Header */}
      <View style={styles.header}>
        <View style={styles.headerInfo}>
          <View style={styles.headerTitleRow}>
            <TouchableOpacity activeOpacity={0.7} onPress={scrollToTop}>
              <Text style={styles.headerTitle} numberOfLines={1}>
                FolderSync
              </Text>
            </TouchableOpacity>
            <View
              style={[
                styles.statusBadge,
                styles.inlineRowStart,
                { gap: 4 },
                isGoogleConnected ? styles.statusBadgeOk : styles.statusBadgeWarn,
              ]}
            >
              <MaterialIcons
                name={isGoogleConnected ? 'cloud-done' : 'cloud-off'}
                size={11}
                color={isGoogleConnected ? '#34d399' : '#fbbf24'}
              />
              <Text style={isGoogleConnected ? styles.statusBadgeTextOk : styles.statusBadgeTextWarn}>
                {isGoogleConnected ? 'Cloud OK' : 'Chưa kết nối'}
              </Text>
            </View>
            {showLanBadge ? (
              <TouchableOpacity
                style={[styles.transportChip, styles.transportChipLan, styles.inlineRowStart, { gap: 3 }]}
                onPress={() => setActiveSettingsSection('TRANSFER')}
              >
                <MaterialIcons name="bolt" size={11} color="#6ee7b7" />
                <Text style={[styles.transportChipText, styles.transportChipTextLan]}>LAN</Text>
              </TouchableOpacity>
            ) : null}
          </View>
          <TouchableOpacity
            activeOpacity={0.7}
            style={[styles.inlineRowStart, { marginTop: 3, gap: 4 }]}
            onPress={scrollToTop}
          >
            <MaterialIcons name="smartphone" size={12} color="#94a3b8" />
            <Text style={[styles.headerSub, { marginTop: 0, flex: 1 }]} numberOfLines={1}>
              {state.deviceName} · Rev #{state.lastSyncedRevision}
              {state.googleAuth.email ? ` · ${state.googleAuth.email}` : ''}
            </Text>
          </TouchableOpacity>
        </View>
        <SettingsMenuButton
          showBadgeDot={!isGoogleConnected || Boolean(activeSafetyAlert)}
          onPress={() => setSettingsMenuOpen(true)}
        />
      </View>

      {/* Quick 1-Tap Horizontal Zone Pills */}
      <View style={styles.zonePillsBar}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.zonePillsScroll}
        >
          {joinedZones.map((z) => {
            const isSelected = z.zoneId === activeZoneId;
            const hasAlert = Boolean(state.safetyAlerts?.[z.zoneId]);
            return (
              <TouchableOpacity
                key={z.zoneId}
                style={[styles.zonePill, isSelected && styles.zonePillActive]}
                onPress={() => {
                  if (isSelected) {
                    scrollToTop();
                  } else {
                    void handleSwitchActiveZone(z.zoneId, z.zoneName);
                  }
                }}
              >
                <IconLabel
                  icon={hasAlert ? 'warning-amber' : isSelected ? 'folder-special' : 'folder'}
                  iconSize={13}
                  iconColor={hasAlert ? '#fbbf24' : isSelected ? '#a5b4fc' : '#94a3b8'}
                  text={z.zoneName}
                  textStyle={[styles.zonePillText, isSelected && styles.zonePillTextActive]}
                />
              </TouchableOpacity>
            );
          })}
          <TouchableOpacity
            style={styles.zonePillAdd}
            onPress={() => {
              setZonesModalVisible(true);
              void refreshZonesFromCloudSilently();
            }}
          >
            <IconLabel
              icon="add-circle-outline"
              iconSize={14}
              iconColor="#c7d2fe"
              text="Vùng"
              textStyle={styles.zonePillAddText}
            />
          </TouchableOpacity>
        </ScrollView>
      </View>

      {/* Full-screen scrollable content (Folder Card + Safety Alert + File Explorer) */}
      <View style={styles.mainListWrap}>
        <FlatList
          ref={mainListRef}
          style={{ flex: 1 }}
          data={explorerItems}
          keyExtractor={(item) =>
            item.type === 'DIR' ? `dir:${item.fullPath}` : `file:${item.entry.relativePath}`
          }
          contentContainerStyle={styles.mainListContent}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          onScroll={handleMainScroll}
          scrollEventThrottle={16}
          refreshing={pullRefreshing}
        onRefresh={() => {
          setPullRefreshing(true);
          void handleSyncNow('PULL_TO_REFRESH');
          setTimeout(() => setPullRefreshing(false), 300);
        }}
        ListHeaderComponent={listHeaderElement}
        ListEmptyComponent={
          <View style={styles.explorerEmptyWrap}>
            <Text style={[styles.emptyText, { marginTop: 0 }]}>
              {searchQuery.trim()
                ? 'Không tìm thấy file nào khớp từ khóa.'
                : 'Chưa có file nào trong vùng này. Kéo xuống hoặc bấm "+ Tạo file"!'}
            </Text>
          </View>
        }
        ListFooterComponent={<View style={styles.explorerCardBottom} />}
        renderItem={({ item, index }) => {
          const isLastItem = index === explorerItems.length - 1;
          if (item.type === 'DIR') {
            return (
              <View style={styles.explorerItemWrap}>
                <TouchableOpacity
                  style={[styles.fileRow, isLastItem && { borderBottomWidth: 0 }]}
                  onPress={() => setCurrentSubDir(item.fullPath)}
                >
                  <View style={[styles.fileIconBadge, styles.dirIconBadge]}>
                    <MaterialIcons name="folder" size={20} color="#f59e0b" />
                  </View>
                  <View style={{ flex: 1, marginRight: 8 }}>
                    <Text style={styles.fileName} numberOfLines={1}>
                      {item.name}
                    </Text>
                    <Text style={styles.fileMeta}>{item.count} tệp bên trong</Text>
                  </View>
                  <MaterialIcons name="chevron-right" size={20} color="#94a3b8" />
                </TouchableOpacity>
              </View>
            );
          }

          const entry = item.entry;
          const displayName =
            browseMode === 'FOLDER' && currentSubDir && !searchQuery.trim()
              ? entry.relativePath.slice(currentSubDir.length + 1)
              : entry.relativePath;
          const fileIcon = getFileIconSpec(entry.relativePath);
          const isPendingLocal = !localAvailablePaths.has(entry.relativePath);

          return (
            <View style={styles.explorerItemWrap}>
              <TouchableOpacity
                style={[styles.fileRow, isLastItem && { borderBottomWidth: 0 }]}
                onPress={() => void handleOpenFile(entry)}
                onLongPress={() => setActionFile(entry)}
              >
                <View style={[styles.fileIconBadge, { backgroundColor: fileIcon.bg }]}>
                  <MaterialIcons name={fileIcon.name} size={19} color={fileIcon.color} />
                </View>
                <View style={{ flex: 1, marginRight: 8 }}>
                  <Text style={styles.fileName} numberOfLines={2}>
                    {displayName}
                  </Text>
                  <View style={[styles.inlineRowStart, { marginTop: 2, gap: 4 }]}>
                    <Text style={[styles.fileMeta, { marginTop: 0 }]} numberOfLines={1}>
                      {formatDiskBytes(entry.size)} · Bởi {entry.updatedBy}
                    </Text>
                    {isPendingLocal ? (
                      <>
                        <MaterialIcons name="cloud-queue" size={11} color="#94a3b8" />
                        <Text style={[styles.fileMeta, { marginTop: 0 }]}>Chờ tải</Text>
                      </>
                    ) : null}
                  </View>
                </View>
                <TouchableOpacity
                  style={styles.fileMoreBtn}
                  onPress={() => setActionFile(entry)}
                >
                  <MaterialIcons name="more-vert" size={20} color="#94a3b8" />
                </TouchableOpacity>
              </TouchableOpacity>
            </View>
          );
        }}
        />

        {showStickyExplorerBar ? (
          <View style={styles.stickyExplorerBar}>
            <TouchableOpacity
              style={[styles.stickySearchPill, styles.inlineRowStart, { gap: 6 }]}
              activeOpacity={0.8}
              onPress={handleStickySearchPress}
            >
              <MaterialIcons name="search" size={14} color="#94a3b8" />
              <Text style={[styles.stickySearchText, { flex: 1 }]} numberOfLines={1}>
                {searchQuery.trim()
                  ? searchQuery.trim()
                  : `Tìm trong ${filteredEntries.length} tệp...`}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.miniChipBtn}
              onPress={() => setCreateFileModalVisible(true)}
            >
              <IconLabel
                icon="note-add"
                iconSize={13}
                iconColor="#e2e8f0"
                text="File"
                textStyle={styles.miniChipText}
              />
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.miniChipBtn, styles.miniChipPrimary]}
              disabled={uploadingLocal}
              onPress={() => setUploadPickerVisible(true)}
            >
              <IconLabel
                icon={uploadingLocal ? 'hourglass-top' : 'file-upload'}
                iconSize={13}
                iconColor="#c7d2fe"
                text={uploadingLocal ? '...' : 'Tải lên'}
                textStyle={styles.miniChipPrimaryText}
              />
            </TouchableOpacity>
          </View>
        ) : null}

        {showScrollTop ? (
          <View style={styles.fabColumn}>
            <TouchableOpacity
              style={[styles.syncFab, syncing && styles.syncFabActive]}
              activeOpacity={0.85}
              onPress={() => void handleSyncNow('MANUAL')}
            >
              {syncing ? (
                <ActivityIndicator size="small" color="#ffffff" />
              ) : (
                <MaterialIcons name="sync" size={20} color="#f8fafc" />
              )}
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.scrollTopFab}
              activeOpacity={0.85}
              onPress={scrollToTop}
            >
              <MaterialIcons name="arrow-upward" size={22} color="#ffffff" />
            </TouchableOpacity>
          </View>
        ) : null}
      </View>

      {/* Modals & Context Menu */}
      <SettingsContextMenu
        visible={settingsMenuOpen}
        onClose={() => setSettingsMenuOpen(false)}
        onSelectSection={(sec) => setActiveSettingsSection(sec)}
        isGoogleConnected={isGoogleConnected}
        hasLanPeers={lanPeersOnline.length > 0}
        backgroundSyncEnabled={state.backgroundSync.enabled}
        telegramEnabled={state.telegramBot.enabled}
      />
      <ZonesModal
        visible={zonesModalVisible}
        onClose={() => setZonesModalVisible(false)}
        state={state}
        activeZoneId={activeZoneId}
        onStateChange={setState}
        onReloadLocalState={reloadLocalState}
        onClearZoneCache={(zId) => zoneViewCacheRef.current.delete(zId)}
        onSwitchActiveZone={handleSwitchActiveZone}
        onPickAndJoinZone={handlePickAndJoinZone}
        onRefreshZones={refreshZonesFromCloudSilently}
        onStatusMessage={setStatusMessage}
      />
      <SwitchFolderModal
        visible={switchModalVisible}
        onClose={() => setSwitchModalVisible(false)}
        onConfirm={handleConfirmSwitchFolder}
      />
      <SettingsModal
        section={activeSettingsSection}
        onClose={() => setActiveSettingsSection(null)}
        state={state}
        isGoogleConnected={isGoogleConnected}
        probingLan={probingLan}
        onProbeLan={() => probeLanStatusSilently(true)}
        onStateChange={setState}
        onStatusMessage={setStatusMessage}
      />
      <FilePreviewModal
        previewFile={previewFile}
        loading={previewLoading}
        saving={previewSaving}
        textDraft={previewTextDraft}
        onChangeTextDraft={setPreviewTextDraft}
        onClose={() => setPreviewFile(null)}
        onOpenExternal={(entry) => void handleOpenExternal(entry)}
        onSaveText={() => void handleSavePreviewText()}
      />
      <FileActionModal
        actionFile={actionFile}
        onClose={() => setActionFile(null)}
        onOpenFile={(entry) => void handleOpenFile(entry)}
        onOpenExternal={(entry) => void handleOpenExternal(entry)}
        onRename={(entry, nextPath) => void handleRenameActionFile(entry, nextPath)}
        onDelete={(entry) => void handleDeleteActionFile(entry)}
      />
      <CreateFileModal
        visible={createFileModalVisible}
        onClose={() => setCreateFileModalVisible(false)}
        onCreate={handleCreateNewFile}
      />
      <UploadPickerModal
        visible={uploadPickerVisible}
        activeZoneTitle={activeZoneTitle}
        onClose={() => setUploadPickerVisible(false)}
        onPick={(kind) => void handlePickUploadFiles(kind)}
      />
      <ExistingFolderDataModal
        prompt={pendingFolderDecision?.prompt ?? null}
        busy={resolvingFolderDecision}
        onClose={() => setPendingFolderDecision(null)}
        onChooseSubfolder={() => void handleResolveExistingFolderDecision('CREATE_SUBFOLDER')}
        onChooseMerge={() => void handleResolveExistingFolderDecision('MERGE_ALL')}
        onChooseAnother={handleChooseAnotherFolder}
      />
    </View>
  );
}

export default function App() {
  return (
    <AppErrorBoundary>
      <AppContent />
    </AppErrorBoundary>
  );
}
