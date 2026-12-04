/**
 * Component gốc của Web Dashboard FolderSync.
 * Quản lý trạng thái toàn cục (cấu hình, tiến độ đồng bộ, cảnh báo Safety Guard, danh sách vùng,
 * bảng chỉ mục list-file.md, nhật ký realtime qua WebSocket) và điều phối màn hình Onboarding/Dashboard.
 */
import React, { useCallback, useEffect, useState } from 'react';
import {
  FolderSync,
  FolderOpen,
  RefreshCw,
  Laptop,
  CheckCircle2,
  AlertCircle,
  ShieldAlert,
  RotateCcw,
  LogOut,
  Trash2,
} from 'lucide-react';
import {
  formatDiskBytes,
  formatSyncBytes,
  type ExistingDataStrategy,
  type ListFileDocument,
  type PublicAppConfig,
  type SwitchFolderMode,
  type SyncLogEntry,
  type SyncProgress,
  type SyncStatusSnapshot,
  type TransferRuntimeStatus,
  type ZoneSafetyAlert,
  type ZoneSafetyResolutionAction,
} from '@foldersync/shared';
import { api, subscribeAgentEvents } from './services/api';
import { OnboardingView } from './components/OnboardingView';
import { FolderBrowserModal } from './components/FolderBrowserModal';
import { ListFileTable } from './components/ListFileTable';
import { IntegrationsPanel } from './components/IntegrationsPanelAdapter';
import { SyncActivityLog } from './components/SyncActivityLog';
import { SyncZonesPanel } from './components/SyncZonesPanel';

/**
 * Giao diện chính của ứng dụng Web Dashboard.
 */
export const App: React.FC = () => {
  const [config, setConfig] = useState<PublicAppConfig | null>(null);
  const [indexDoc, setIndexDoc] = useState<ListFileDocument | null>(null);
  const [indexMarkdown, setIndexMarkdown] = useState('');
  const [syncStatus, setSyncStatus] = useState<SyncStatusSnapshot | null>(null);
  const [syncProgress, setSyncProgress] = useState<SyncProgress | null>(null);
  const [logs, setLogs] = useState<SyncLogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [folderModalOpen, setFolderModalOpen] = useState(false);
  const [triggeringSync, setTriggeringSync] = useState(false);
  const [viewedZoneId, setViewedZoneId] = useState<string | null>(null);
  const [resolvingAlertZoneId, setResolvingAlertZoneId] = useState<string | null>(null);
  const [rebindAlertZoneId, setRebindAlertZoneId] = useState<string | null>(null);
  const lastActiveZoneRef = React.useRef<string | null>(null);

  /**
   * Tải đồng thời cấu hình, chỉ mục `list-file.md`, trạng thái đồng bộ và log gần nhất từ agent.
   * Tự động đồng bộ lại `viewedZoneId` nếu `activeZoneId` vừa được đổi ở nơi khác.
   */
  const refreshAll = useCallback(async (overrideZoneId?: string | null) => {
    try {
      const cfg = await api.getConfig();
      const cfgActiveZone = cfg.activeZoneId || 'default-zone';
      let effectiveZoneId =
        overrideZoneId !== undefined ? overrideZoneId : viewedZoneId;

      // Nếu vùng đang kích hoạt (activeZoneId) thay đổi (ví dụ user bấm "Xem vùng" ở SyncZonesPanel),
      // reset viewedZoneId để bảng chỉ mục đi theo vùng vừa chọn
      if (
        overrideZoneId === undefined &&
        lastActiveZoneRef.current !== null &&
        lastActiveZoneRef.current !== cfgActiveZone
      ) {
        effectiveZoneId = cfgActiveZone;
        setViewedZoneId(null);
      }
      lastActiveZoneRef.current = cfgActiveZone;

      const targetIndexZone = effectiveZoneId || cfgActiveZone;
      const [idx, status, logsRes] = await Promise.all([
        api.getIndex(targetIndexZone),
        api.getSyncStatus(),
        api.getSyncLogs(),
      ]);
      setConfig(cfg);
      setIndexDoc(idx.document);
      setIndexMarkdown(idx.markdown);
      setSyncStatus(status);
      setSyncProgress(status.progress ?? null);
      setLogs(logsRes.logs);
    } finally {
      setLoading(false);
    }
  }, [viewedZoneId]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    // Đăng ký kênh WebSocket để cập nhật tiến độ, log và cảnh báo an toàn ngay lập tức mà không cần poll
    const unsubscribe = subscribeAgentEvents((msg) => {
      if (msg.type === 'logAdded') {
        const entry = msg.payload as SyncLogEntry;
        // Giới hạn tối đa 150 dòng log trong bộ nhớ UI để giữ mượt khi chạy lâu
        setLogs((prev) => [entry, ...prev.slice(0, 149)]);
      } else if (msg.type === 'syncProgress') {
        setSyncProgress((msg.payload as SyncProgress | null) ?? null);
      } else if (msg.type === 'safetyAlertChanged') {
        // Cập nhật ngay danh sách cảnh báo Safety Guard để banner hiện/ẩn tức thì
        const nextAlerts = (msg.payload as ZoneSafetyAlert[] | undefined) ?? [];
        setSyncStatus((prev) => (prev ? { ...prev, safetyAlerts: nextAlerts } : prev));
      } else if (msg.type === 'transferStatusChanged') {
        const nextTransfer = msg.payload as TransferRuntimeStatus | undefined;
        if (nextTransfer) {
          setSyncStatus((prev) => (prev ? { ...prev, transfer: nextTransfer } : prev));
        }
      } else if (msg.type === 'syncStarted') {
        setSyncStatus((prev) => (prev ? { ...prev, isSyncing: true } : prev));
      } else if (msg.type === 'syncCompleted' || msg.type === 'syncError') {
        setSyncProgress(null);
        void refreshAll();
      } else if (
        msg.type === 'indexUpdated' ||
        msg.type === 'zonesUpdated' ||
        msg.type === 'telegramPaired'
      ) {
        void refreshAll();
      }
    });

    // Lắng nghe thông báo từ popup Google OAuth khi đăng nhập thành công để làm mới trạng thái kết nối
    const onWindowMessage = (event: MessageEvent) => {
      if (event.data && (event.data as { type?: string }).type === 'GOOGLE_AUTH_SUCCESS') {
        void refreshAll();
      }
    };
    window.addEventListener('message', onWindowMessage);

    return () => {
      unsubscribe();
      window.removeEventListener('message', onWindowMessage);
    };
  }, [refreshAll]);

  /** Kích hoạt đồng bộ thủ công và làm mới toàn bộ dữ liệu sau khi hoàn tất. */
  const handleManualSync = async () => {
    setTriggeringSync(true);
    try {
      await api.triggerSync();
      await refreshAll();
    } finally {
      setTriggeringSync(false);
    }
  };

  /**
   * Gửi hành động giải quyết cảnh báo Safety Guard (khôi phục thư mục, gán thư mục mới,
   * khôi phục file cũ hoặc xác nhận thay thế/xóa hàng loạt).
   */
  const handleResolveSafetyAlert = async (
    alert: ZoneSafetyAlert,
    action: ZoneSafetyResolutionAction,
    extra?: { newFolderPath?: string; existingDataStrategy?: ExistingDataStrategy },
  ) => {
    if (action === 'CONFIRM_REPLACE_DELETE') {
      const ok = window.confirm(
        `Xác nhận đồng bộ XÓA ${alert.missingCount}/${alert.baselineCount} file cũ trên Google Drive và TẤT CẢ các thiết bị khác trong vùng "${alert.zoneName}"?\n` +
          (alert.addedCount > 0
            ? `Đồng thời đẩy ${alert.addedCount} file mới lên thay thế.`
            : '(Hành động này sẽ xóa các file cũ khỏi mọi máy khác theo đúng trạng thái hiện tại trên máy này).'),
      );
      if (!ok) return;
    } else if (action === 'LEAVE_ZONE') {
      const ok = window.confirm(
        `Bạn có chắc muốn rời khỏi vùng "${alert.zoneName}"? Máy sẽ ngừng đồng bộ vùng này.`,
      );
      if (!ok) return;
    }

    setResolvingAlertZoneId(alert.zoneId);
    try {
      const res = await api.resolveZoneSafety({
        zoneId: alert.zoneId,
        action,
        newFolderPath: extra?.newFolderPath,
        existingDataStrategy: extra?.existingDataStrategy,
      });
      setConfig(res.config);
      setSyncStatus(res.status);
      await refreshAll();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : 'Không thể xử lý cảnh báo an toàn.');
    } finally {
      setResolvingAlertZoneId(null);
    }
  };

  if (loading || !config) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-950 text-slate-400 text-sm">
        Đang kết nối tới FolderSync Agent...
      </div>
    );
  }

  if (config.isFirstRun) {
    return (
      <OnboardingView
        config={config}
        onCompleted={() => {
          void refreshAll();
        }}
      />
    );
  }

  return (
    <div className="min-h-screen bg-[radial-gradient(ellipse_at_top,_var(--tw-gradient-stops))] from-indigo-950/30 via-slate-950 to-slate-950">
      {/* Top Navbar */}
      <header className="sticky top-0 z-30 border-b border-slate-800/80 bg-slate-950/80 backdrop-blur-xl">
        <div className="max-w-7xl mx-auto px-6 py-4 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3.5">
            <div className="p-2.5 rounded-2xl bg-indigo-600/20 border border-indigo-500/30 text-indigo-400">
              <FolderSync className="w-6 h-6" />
            </div>
            <div>
              <div className="flex items-center gap-2.5">
                <h1 className="text-lg font-bold text-white">FolderSync</h1>
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium bg-slate-800 text-slate-200 border border-slate-700">
                  <Laptop className="w-3 h-3 text-indigo-400" />
                  {config.deviceName}
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Đồng bộ đa thiết bị (Android · Linux · Windows) qua <code className="text-slate-300">list-file.md</code>
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            {(() => {
              const t = syncStatus?.transfer;
              const mode = t?.preferredMode ?? config.transferMode ?? 'AUTO';
              const active = t?.activeTransport ?? 'IDLE';
              if (mode === 'CLOUD_ONLY') {
                return (
                  <span className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-medium bg-sky-500/10 text-sky-300 border border-sky-500/25">
                    ☁️ Chỉ Drive
                  </span>
                );
              }
              if (active === 'LAN' || (t?.reachablePeers?.length ?? 0) > 0) {
                return (
                  <span className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-medium bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                    ⚡ LAN ({t?.reachablePeers?.length ?? 1} máy)
                  </span>
                );
              }
              if (mode === 'LAN_ONLY') {
                return (
                  <span className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-medium bg-amber-500/10 text-amber-300 border border-amber-500/25">
                    📡 Chỉ LAN
                  </span>
                );
              }
              return (
                <span className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-medium bg-slate-800/80 text-slate-300 border border-slate-700">
                  ☁️ Drive
                </span>
              );
            })()}

            {syncStatus?.cloudReady ? (
              <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium bg-emerald-500/10 text-emerald-300 border border-emerald-500/25">
                <CheckCircle2 className="w-3.5 h-3.5" />
                Cloud Sẵn Sàng
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium bg-amber-500/10 text-amber-300 border border-amber-500/25">
                <AlertCircle className="w-3.5 h-3.5" />
                Chưa kết nối Google
              </span>
            )}

            <button
              onClick={() => void handleManualSync()}
              disabled={triggeringSync || syncStatus?.isSyncing}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white shadow-lg shadow-indigo-600/25 transition"
            >
              <RefreshCw
                className={`w-4 h-4 ${
                  triggeringSync || syncStatus?.isSyncing ? 'animate-spin' : ''
                }`}
              />
              {triggeringSync || syncStatus?.isSyncing ? 'Đang đồng bộ...' : 'Đồng bộ ngay'}
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="max-w-7xl mx-auto px-6 py-8 space-y-6">
        {(syncStatus?.isSyncing || syncProgress) &&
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
            // Chỉ tách Dual-Bar (Tiến độ tổng + File đang xử lý) khi có nhiều hơn 1 file;
            // nếu chỉ có 0-1 file thì gộp thành 1 thanh đơn cho gọn giao diện
            const showDualBars = overallTotal > 1;

            return (
              <div className="rounded-2xl border border-indigo-500/30 bg-slate-900/70 backdrop-blur-md p-5 space-y-3">
                {showDualBars ? (
                  <>
                    {/* Thanh 1: Tiến độ tổng */}
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-4">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-semibold bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 shrink-0">
                            Tiến độ tổng
                          </span>
                          {syncProgress?.transport && (
                            <span
                              className={`inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-semibold border shrink-0 ${
                                syncProgress.transport === 'LAN'
                                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                                  : 'bg-sky-500/15 text-sky-300 border-sky-500/30'
                              }`}
                            >
                              {syncProgress.transport === 'LAN' ? '⚡ LAN' : '☁️ Drive'}
                            </span>
                          )}
                          <span className="text-sm font-semibold text-white truncate">
                            {overallCurrent}/{overallTotal} file
                          </span>
                        </div>
                        <div className="text-xs font-semibold text-indigo-300 shrink-0">
                          {overallBytesTotal > 0
                            ? `${formatSyncBytes(overallBytesDone)} / ${formatSyncBytes(overallBytesTotal)} · ${overallPercent}%`
                            : `${overallPercent}%`}
                        </div>
                      </div>
                      <div className="h-2.5 w-full rounded-full bg-slate-800 overflow-hidden border border-slate-700/60">
                        <div
                          className="h-full bg-indigo-500 transition-all duration-200"
                          style={{ width: `${Math.max(2, overallPercent)}%` }}
                        />
                      </div>
                    </div>

                    {/* Thanh 2: File đang thực hiện */}
                    {syncProgress?.currentPath && syncProgress.phase !== 'FINALIZING' ? (
                      <div className="space-y-1.5 pt-2 border-t border-slate-800/80">
                        <div className="flex items-center justify-between gap-4">
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-slate-300">
                              {syncProgress.message || 'Đang xử lý file...'}
                            </div>
                            <div className="text-xs text-sky-300 truncate mt-0.5 font-mono">
                              {syncProgress.currentPath}
                            </div>
                          </div>
                          <div className="text-xs font-semibold text-sky-300 shrink-0">
                            {fileBytesTotal > 0
                              ? `${formatSyncBytes(fileBytesDone)} / ${formatSyncBytes(fileBytesTotal)} (${filePercent}%)`
                              : `${filePercent}%`}
                          </div>
                        </div>
                        <div className="h-2 w-full rounded-full bg-slate-800 overflow-hidden border border-slate-700/60">
                          <div
                            className="h-full bg-sky-400 transition-all duration-150"
                            style={{ width: `${Math.max(2, filePercent)}%` }}
                          />
                        </div>
                      </div>
                    ) : (
                      <div className="text-xs text-slate-400 pt-1">
                        {syncProgress?.message || 'Đang hoàn tất đồng bộ...'}
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    <div className="flex items-center justify-between gap-4">
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-white">
                          {syncProgress?.message || 'Đang đồng bộ dữ liệu...'}
                        </div>
                        {syncProgress?.currentPath && (
                          <div className="text-xs text-slate-400 truncate mt-1 font-mono">
                            {syncProgress.currentPath}
                          </div>
                        )}
                      </div>
                      <div className="text-xs font-semibold text-indigo-300 shrink-0">
                        {overallTotal > 0
                          ? fileBytesTotal > 0
                            ? `${formatSyncBytes(fileBytesDone)} / ${formatSyncBytes(fileBytesTotal)} (${filePercent}%)`
                            : `${overallCurrent}/${overallTotal} (${overallPercent}%)`
                          : syncProgress?.phase === 'SCANNING'
                            ? 'Quét...'
                            : 'Đang xử lý...'}
                      </div>
                    </div>
                    <div className="h-2.5 w-full rounded-full bg-slate-800 overflow-hidden border border-slate-700/60">
                      <div
                        className="h-full bg-indigo-500 transition-all duration-200"
                        style={{
                          width: `${
                            overallTotal > 0
                              ? Math.max(2, fileBytesTotal > 0 ? filePercent : overallPercent)
                              : syncStatus?.isSyncing
                                ? 100
                                : 0
                          }%`,
                          opacity: overallTotal > 0 ? 1 : syncStatus?.isSyncing ? 0.35 : 0,
                        }}
                      />
                    </div>
                  </>
                )}
              </div>
            );
          })()}

        {/* Safety Guard Alerts Banner */}
        {/* Hiển thị cảnh báo tạm dừng vùng khi phát hiện mất thư mục cục bộ hoặc xóa hàng loạt bất thường */}
        {(syncStatus?.safetyAlerts?.length ?? 0) > 0 && (
          <div className="space-y-3">
            {syncStatus!.safetyAlerts!.map((alert) => {
              const busy = resolvingAlertZoneId === alert.zoneId;
              const isMissing = alert.kind === 'MISSING_LOCAL_FOLDER';
              const isLowDisk = alert.kind === 'LOW_DISK_SPACE';
              return (
                <div
                  key={alert.zoneId}
                  className="rounded-2xl border border-amber-500/45 bg-amber-950/25 backdrop-blur-md p-5 space-y-3 shadow-lg shadow-amber-950/20"
                >
                  <div className="flex items-start gap-3">
                    <div className="p-2.5 rounded-xl bg-amber-500/15 text-amber-300 shrink-0">
                      <ShieldAlert className="w-5 h-5" />
                    </div>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-bold text-amber-200">
                          {isMissing
                            ? `⚠️ Mất thư mục đồng bộ — Vùng "${alert.zoneName}" đã tạm dừng`
                            : isLowDisk
                              ? `💾 Đầy bộ nhớ — Tạm dừng tải về cho vùng "${alert.zoneName}"`
                              : `🛡️ Chặn xóa hàng loạt — Vùng "${alert.zoneName}" đã tạm dừng`}
                        </h3>
                        <span className="text-[11px] font-mono px-2 py-0.5 rounded-md bg-amber-500/15 text-amber-300 border border-amber-500/30">
                          {alert.zoneId}
                        </span>
                      </div>
                      <p className="text-xs text-slate-200 leading-relaxed">{alert.message}</p>
                      {alert.localFolderPath && (
                        <p className="text-[11px] font-mono text-slate-400 break-all">
                          📂 {alert.localFolderPath}
                        </p>
                      )}
                      {isLowDisk && (
                        <p className="text-[11px] text-amber-200/90">
                          Còn trống: <span className="font-semibold">{formatDiskBytes(alert.availableBytes)}</span> · Cần tối thiểu:{' '}
                          <span className="font-semibold">{formatDiskBytes(alert.requiredBytes)}</span>
                        </p>
                      )}
                      {isLowDisk && (alert.blockedPaths?.length ?? 0) > 0 && (
                        <p className="text-[11px] text-amber-300/90">
                          File đang chờ tải ({alert.blockedPaths!.length}):{' '}
                          <span className="font-mono">
                            {alert.blockedPaths!.slice(0, 4).join(', ')}
                            {alert.blockedPaths!.length > 4
                              ? ` (+${alert.blockedPaths!.length - 4} khác)`
                              : ''}
                          </span>
                        </p>
                      )}
                      {alert.sampleMissingPaths.length > 0 && (
                        <p className="text-[11px] text-amber-300/90">
                          File cũ vừa biến mất ({alert.missingCount}):{' '}
                          <span className="font-mono">
                            {alert.sampleMissingPaths.slice(0, 4).join(', ')}
                            {alert.missingCount > 4 ? ` (+${alert.missingCount - 4} khác)` : ''}
                          </span>
                        </p>
                      )}
                      {alert.sampleAddedPaths.length > 0 && (
                        <p className="text-[11px] text-emerald-300/90">
                          File mới vừa thêm ({alert.addedCount}):{' '}
                          <span className="font-mono">
                            {alert.sampleAddedPaths.slice(0, 4).join(', ')}
                            {alert.addedCount > 4 ? ` (+${alert.addedCount - 4} khác)` : ''}
                          </span>
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5 pt-1">
                    {isMissing ? (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleResolveSafetyAlert(alert, 'RECREATE_AND_RESTORE')}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-semibold text-white transition"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          {busy ? 'Đang xử lý...' : 'Tạo lại & Khôi phục'}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setRebindAlertZoneId(alert.zoneId)}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-xs font-semibold text-slate-100 border border-slate-700 transition"
                        >
                          <FolderOpen className="w-3.5 h-3.5" />
                          Chọn lại thư mục
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleResolveSafetyAlert(alert, 'LEAVE_ZONE')}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-rose-600/20 hover:bg-rose-600/35 disabled:opacity-50 text-xs font-semibold text-rose-200 border border-rose-500/35 transition"
                        >
                          <LogOut className="w-3.5 h-3.5" />
                          Rời vùng
                        </button>
                      </>
                    ) : isLowDisk ? (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleResolveSafetyAlert(alert, 'RETRY_AFTER_FREE_SPACE')}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-semibold text-white transition"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          {busy ? 'Đang kiểm tra...' : 'Thử lại (đã dọn bộ nhớ)'}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setRebindAlertZoneId(alert.zoneId)}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-xs font-semibold text-slate-100 border border-slate-700 transition"
                        >
                          <FolderOpen className="w-3.5 h-3.5" />
                          Đổi thư mục / ổ đĩa khác
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleResolveSafetyAlert(alert, 'LEAVE_ZONE')}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-rose-600/20 hover:bg-rose-600/35 disabled:opacity-50 text-xs font-semibold text-rose-200 border border-rose-500/35 transition"
                        >
                          <LogOut className="w-3.5 h-3.5" />
                          Rời vùng
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void handleResolveSafetyAlert(alert, 'RESTORE_MISSING_KEEP_NEW')
                          }
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-semibold text-white transition"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          {busy ? 'Đang xử lý...' : 'Khôi phục file cũ & Giữ file mới'}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void handleResolveSafetyAlert(alert, 'CONFIRM_REPLACE_DELETE')
                          }
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-xs font-semibold text-white transition"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          Xác nhận thay thế / Đồng bộ xóa
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Multi-Zone Sync Network Panel */}
        <SyncZonesPanel
          config={config}
          safetyAlerts={syncStatus?.safetyAlerts}
          onZonesUpdated={refreshAll}
        />

        {/* Current Sync Folder Card */}
        <div className="rounded-2xl border border-slate-800/80 bg-slate-900/60 backdrop-blur-md p-6 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-start gap-4 min-w-0">
            <div className="p-3 rounded-2xl bg-amber-500/15 text-amber-400 shrink-0">
              <FolderOpen className="w-6 h-6" />
            </div>
            <div className="min-w-0 space-y-1">
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Thư mục đồng bộ hiện tại trên máy
              </span>
              <div className="text-sm sm:text-base font-mono text-white break-all">
                {config.syncFolderPath}
              </div>
              <p className="text-xs text-slate-400">
                Lần đồng bộ gần nhất:{' '}
                <span className="text-slate-200">
                  {syncStatus?.lastSyncedAt
                    ? new Date(syncStatus.lastSyncedAt).toLocaleString('vi-VN')
                    : 'Chưa đồng bộ lên Cloud'}
                </span>
              </p>
            </div>
          </div>

          <button
            onClick={() => setFolderModalOpen(true)}
            className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-slate-100 border border-slate-700 transition"
          >
            Đổi thư mục đồng bộ
          </button>
        </div>

        {/* Google Auth, Telegram Bot & Transport Integrations */}
        <IntegrationsPanel
          config={config}
          transferStatus={syncStatus?.transfer ?? null}
          onConfigUpdated={(nextCfg) => {
            setConfig(nextCfg);
            void refreshAll();
          }}
          onTransferUpdated={(nextTransfer, nextStatus) => {
            setSyncStatus((prev) =>
              nextStatus ? nextStatus : prev ? { ...prev, transfer: nextTransfer } : prev,
            );
          }}
        />

        {/* list-file.md Explorer */}
        <ListFileTable
          document={indexDoc}
          markdown={indexMarkdown}
          zones={config.zones}
          selectedZoneId={viewedZoneId || config.activeZoneId || 'default-zone'}
          onSelectZone={(nextZoneId) => {
            setViewedZoneId(nextZoneId);
            void refreshAll(nextZoneId);
          }}
          onRescan={async () => {
            const targetZone = viewedZoneId || config.activeZoneId || undefined;
            const res = await api.rescanIndex(targetZone);
            setIndexDoc(res.document);
            setIndexMarkdown(res.markdown);
          }}
        />

        {/* Real-time Sync Activity Log */}
        <SyncActivityLog logs={logs} />
      </main>

      <FolderBrowserModal
        isOpen={folderModalOpen}
        isSwitchingExisting={true}
        currentSyncPath={config.syncFolderPath}
        onClose={() => setFolderModalOpen(false)}
        onConfirm={async (
          newPath: string,
          mode: SwitchFolderMode,
          strategy: ExistingDataStrategy,
        ) => {
          const res = await api.switchFolder(newPath, mode, strategy);
          setConfig(res.config);
          await refreshAll();
        }}
      />

      <FolderBrowserModal
        isOpen={Boolean(rebindAlertZoneId)}
        isSwitchingExisting={false}
        currentSyncPath={null}
        onClose={() => setRebindAlertZoneId(null)}
        onConfirm={async (
          newPath: string,
          _mode: SwitchFolderMode,
          strategy: ExistingDataStrategy,
        ) => {
          if (!rebindAlertZoneId) return;
          const targetAlert = syncStatus?.safetyAlerts?.find((a) => a.zoneId === rebindAlertZoneId);
          setRebindAlertZoneId(null);
          if (targetAlert) {
            await handleResolveSafetyAlert(targetAlert, 'REBIND_FOLDER', {
              newFolderPath: newPath,
              existingDataStrategy: strategy,
            });
          } else {
            await api.resolveZoneSafety({
              zoneId: rebindAlertZoneId,
              action: 'REBIND_FOLDER',
              newFolderPath: newPath,
              existingDataStrategy: strategy,
            });
            await refreshAll();
          }
        }}
      />
    </div>
  );
};
