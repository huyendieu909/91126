import React, { useState } from 'react';
import { Switch, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { TransferModePreference } from '@foldersync/shared';
import {
  MobileAppState,
  patchMobileConfig,
  signInWithGoogleOneTap,
  syncAuthFromDesktopBridge,
} from '../storage/mobile-config';
import { syncBackgroundTaskRegistration } from '../services/mobile-background-sync';
import { styles } from '../styles';
import { AppModalSheet } from './UiPrimitives';

interface SettingsModalProps {
  visible: boolean;
  onClose: () => void;
  state: MobileAppState;
  isGoogleConnected: boolean;
  probingLan: boolean;
  onProbeLan: () => Promise<void>;
  onStateChange: (next: MobileAppState) => void;
  onStatusMessage: (msg: string) => void;
}

export function SettingsModal({
  visible,
  onClose,
  state,
  isGoogleConnected,
  probingLan,
  onProbeLan,
  onStateChange,
  onStatusMessage,
}: SettingsModalProps) {
  const [pairCodeInput, setPairCodeInput] = useState('');
  const [authLoading, setAuthLoading] = useState(false);

  const handleSyncAuthFromPc = async () => {
    setAuthLoading(true);
    try {
      const updated = await syncAuthFromDesktopBridge(
        state.desktopBridgeUrl,
        state,
        pairCodeInput,
      );
      onStateChange(updated);
      setPairCodeInput('');
      onStatusMessage(
        `✅ Đã nhận khóa Google (${updated.googleAuth.email || 'Đã kết nối'}) & Telegram! Từ giờ có thể dùng 4G/5G độc lập.`,
      );
      onClose();
    } catch (err) {
      onStatusMessage(`❌ ${err instanceof Error ? err.message : 'Lỗi kết nối PC'}`);
    } finally {
      setAuthLoading(false);
    }
  };

  const handleGoogleOneTapLogin = async () => {
    setAuthLoading(true);
    try {
      const updated = await signInWithGoogleOneTap(state);
      if (!updated) {
        onStatusMessage('ℹ️ Đã hủy đăng nhập Google.');
        return;
      }
      onStateChange(updated);
      onStatusMessage(
        `✅ Đăng nhập Google thành công (${updated.googleAuth.email || 'Đã kết nối'})!`,
      );
      onClose();
    } catch (err) {
      onStatusMessage(`❌ ${err instanceof Error ? err.message : 'Lỗi đăng nhập Google'}`);
    } finally {
      setAuthLoading(false);
    }
  };

  const transferMode = state.transferMode ?? 'AUTO';
  const reachablePeers = state.lastTransferStatus?.reachablePeers ?? [];

  return (
    <AppModalSheet
      visible={visible}
      onClose={onClose}
      scrollable
      title="⚙️ Cài đặt & Kết nối Cloud"
    >
      <Text style={styles.label}>Tên thiết bị</Text>
      <TextInput
        style={styles.input}
        value={state.deviceName}
        onChangeText={(val) => onStateChange({ ...state, deviceName: val })}
      />

      <Text style={[styles.label, { marginTop: 14 }]}>Tài khoản Google Drive</Text>
      {isGoogleConnected ? (
        <View style={styles.connectedBanner}>
          <Text style={styles.connectedText}>
            ✅ Đã kết nối: {state.googleAuth.email || 'Google Drive OK'}
          </Text>
        </View>
      ) : null}

      <TouchableOpacity
        style={[styles.googleBtn, { marginTop: 8 }]}
        disabled={authLoading}
        onPress={() => void handleGoogleOneTapLogin()}
      >
        <Text style={styles.googleBtnText}>
          {authLoading ? 'Đang đăng nhập Google...' : '🌐 Đăng nhập bằng Google'}
        </Text>
      </TouchableOpacity>

      <Text style={[styles.label, { marginTop: 14 }]}>
        Ghép đôi 1 lần từ PC (tùy chọn để nhận nhanh Telegram & khóa LAN)
      </Text>
      <TextInput
        style={styles.input}
        value={state.desktopBridgeUrl}
        onChangeText={(val) => onStateChange({ ...state, desktopBridgeUrl: val })}
        autoCapitalize="none"
        placeholder="http://192.168.1.x:8384"
        placeholderTextColor="#64748b"
      />

      <Text style={styles.label}>Mã ghép đôi 6 chữ số (tùy chọn nếu có)</Text>
      <TextInput
        style={styles.input}
        value={pairCodeInput}
        onChangeText={setPairCodeInput}
        keyboardType="number-pad"
        placeholder="Ví dụ: 482910"
        placeholderTextColor="#64748b"
      />

      <TouchableOpacity
        style={[styles.primaryBtn, { marginTop: 10 }]}
        disabled={authLoading}
        onPress={() => void handleSyncAuthFromPc()}
      >
        <Text style={styles.primaryBtnText}>
          {authLoading ? 'Đang lấy khóa từ PC...' : '🔗 Nhận khóa Google & Telegram từ PC'}
        </Text>
      </TouchableOpacity>

      <Text style={[styles.label, { marginTop: 14 }]}>⚡ Truyền tải LAN P2P & Relay Cloud</Text>
      <View style={styles.transferBox}>
        <View style={styles.transferStatusRow}>
          <Text style={styles.transferStatusTitle} numberOfLines={1}>
            {state.lastTransferStatus?.activeTransport === 'LAN'
              ? '⚡ Đang dùng mạng LAN nội bộ'
              : state.lastTransferStatus?.activeTransport === 'MIXED'
                ? '⚡+☁️ Kết hợp LAN & Drive'
                : transferMode === 'LAN_ONLY'
                  ? '📡 Chỉ mạng LAN (chờ thiết bị)'
                  : '☁️ Đang dùng Google Drive'}
          </Text>
          <TouchableOpacity
            style={styles.miniChipBtn}
            disabled={probingLan}
            onPress={() => void onProbeLan()}
          >
            <Text style={styles.miniChipText}>
              {probingLan ? 'Đang dò...' : '🔍 Kiểm tra LAN'}
            </Text>
          </TouchableOpacity>
        </View>

        {reachablePeers.length > 0 ? (
          <View style={{ marginTop: 6, gap: 4 }}>
            {reachablePeers.map((peer) => (
              <Text key={`${peer.deviceName}:${peer.endpoint}`} style={styles.transferPeerText}>
                • {peer.deviceName} → {peer.endpoint} ({peer.latencyMs}ms)
              </Text>
            ))}
          </View>
        ) : (
          <Text style={[styles.fileMeta, { marginTop: 4 }]}>
            {state.lastTransferStatus?.lastMessage ||
              'Chưa thấy PC nào trong cùng Wi-Fi LAN (hoặc đang dùng 4G/5G).'}
          </Text>
        )}

        <Text style={[styles.label, { marginTop: 10 }]}>Chế độ truyền tải file</Text>
        <View style={styles.rowGap}>
          {(
            [
              ['AUTO', '⚡ Ưu tiên LAN'],
              ['LAN_ONLY', '🏠 Chỉ LAN'],
              ['CLOUD_ONLY', '☁️ Chỉ Cloud'],
            ] as const
          ).map(([modeKey, label]) => {
            const active = transferMode === modeKey;
            return (
              <TouchableOpacity
                key={modeKey}
                style={[styles.transferModeChip, active && styles.transferModeChipActive]}
                onPress={async () => {
                  const updated = await patchMobileConfig((latest) => ({
                    ...latest,
                    transferMode: modeKey as TransferModePreference,
                  }));
                  onStateChange(updated);
                  void onProbeLan();
                }}
              >
                <Text
                  style={[styles.transferModeChipText, active && styles.transferModeChipTextActive]}
                  numberOfLines={1}
                >
                  {label}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>
      </View>

      <Text style={[styles.label, { marginTop: 14 }]}>Telegram Bot Token & Chat ID (tùy chọn)</Text>
      <TextInput
        style={styles.input}
        value={state.telegramBot.botToken}
        onChangeText={(val) =>
          onStateChange({
            ...state,
            telegramBot: { ...state.telegramBot, botToken: val },
          })
        }
        placeholder="Bot Token (hoặc nhận từ PC)"
        placeholderTextColor="#64748b"
        autoCapitalize="none"
        secureTextEntry
      />
      <TextInput
        style={[styles.input, { marginTop: 8 }]}
        value={state.telegramBot.chatId}
        onChangeText={(val) =>
          onStateChange({
            ...state,
            telegramBot: { ...state.telegramBot, chatId: val },
          })
        }
        placeholder="Chat ID (hoặc nhận từ PC)"
        placeholderTextColor="#64748b"
      />

      <View style={styles.switchRow}>
        <Text style={styles.modeTitle}>Bật thông báo Telegram</Text>
        <Switch
          value={state.telegramBot.enabled}
          onValueChange={(val) =>
            onStateChange({
              ...state,
              telegramBot: { ...state.telegramBot, enabled: val, pausedByUser: !val },
            })
          }
        />
      </View>

      <Text style={[styles.label, { marginTop: 14 }]}>⏱️ Đồng bộ ngầm định kỳ (khi đóng app)</Text>
      <View style={styles.transferBox}>
        <View style={[styles.switchRow, { marginVertical: 0 }]}>
          <Text style={styles.modeTitle}>Tự đồng bộ khi đóng app</Text>
          <Switch
            value={state.backgroundSync.enabled}
            onValueChange={async (val) => {
              const updated = await patchMobileConfig((latest) => ({
                ...latest,
                backgroundSync: { ...latest.backgroundSync, enabled: val },
              }));
              onStateChange(updated);
              const res = await syncBackgroundTaskRegistration(
                val,
                updated.backgroundSync.intervalMinutes,
              );
              onStatusMessage(res.supported || !val ? `⏱️ ${res.message}` : `⚠️ ${res.message}`);
            }}
          />
        </View>

        {state.backgroundSync.enabled ? (
          <View style={styles.rowGap}>
            {[15, 30, 60].map((minutes) => {
              const active = state.backgroundSync.intervalMinutes === minutes;
              return (
                <TouchableOpacity
                  key={minutes}
                  style={[styles.transferModeChip, active && styles.transferModeChipActive]}
                  onPress={async () => {
                    const updated = await patchMobileConfig((latest) => ({
                      ...latest,
                      backgroundSync: { ...latest.backgroundSync, intervalMinutes: minutes },
                    }));
                    onStateChange(updated);
                    const res = await syncBackgroundTaskRegistration(true, minutes);
                    onStatusMessage(
                      res.supported ? `⏱️ ${res.message}` : `⚠️ ${res.message}`,
                    );
                  }}
                >
                  <Text
                    style={[
                      styles.transferModeChipText,
                      active && styles.transferModeChipTextActive,
                    ]}
                    numberOfLines={1}
                  >
                    {minutes} phút
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        ) : null}

        <Text style={[styles.fileMeta, { marginTop: 6 }]}>
          {state.backgroundSync.lastRunAt
            ? `Lần chạy gần nhất: ${state.backgroundSync.lastStatus} · ${state.backgroundSync.lastMessage || ''}`
            : 'Android chạy tối thiểu mỗi 15 phút và hoạt động đầy đủ trên bản APK cài đặt.'}
        </Text>
      </View>

      <View style={styles.rowGap}>
        <TouchableOpacity style={[styles.secondaryBtn, { flex: 1 }]} onPress={onClose}>
          <Text style={styles.secondaryBtnText}>Đóng</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.primaryBtn, { flex: 1 }]}
          onPress={async () => {
            const saved = await patchMobileConfig((latest) => ({
              ...latest,
              deviceName: state.deviceName,
              desktopBridgeUrl: state.desktopBridgeUrl,
              transferMode: state.transferMode,
              telegramBot: state.telegramBot,
              backgroundSync: state.backgroundSync,
            }));
            onStateChange(saved);
            onClose();
            onStatusMessage('✅ Đã lưu cài đặt.');
          }}
        >
          <Text style={styles.primaryBtnText}>Lưu cài đặt</Text>
        </TouchableOpacity>
      </View>
    </AppModalSheet>
  );
}
