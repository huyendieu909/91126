import React, { useState } from 'react';
import {
  Modal,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { TransferModePreference } from '@foldersync/shared';
import appConfigJson from '../../app.json';
import {
  MobileAppState,
  patchMobileConfig,
  signInWithGoogleOneTap,
  syncAuthFromDesktopBridge,
} from '../storage/mobile-config';
import { syncBackgroundTaskRegistration } from '../services/mobile-background-sync';
import { styles } from '../styles';
import { AppModalSheet, IconLabel, MaterialIconName } from './UiPrimitives';

export type SettingsSectionId = 'ACCOUNT' | 'TRANSFER' | 'BACKGROUND' | 'TELEGRAM' | 'GENERAL';

const SECTION_META: Record<
  SettingsSectionId,
  { title: string; icon: MaterialIconName; color: string }
> = {
  ACCOUNT: { title: 'Tài khoản & Ghép đôi PC', icon: 'cloud-queue', color: '#60a5fa' },
  TRANSFER: { title: 'Truyền tải LAN & Cloud', icon: 'bolt', color: '#34d399' },
  BACKGROUND: { title: 'Đồng bộ ngầm định kỳ', icon: 'schedule', color: '#a78bfa' },
  TELEGRAM: { title: 'Thông báo Telegram', icon: 'notifications-active', color: '#38bdf8' },
  GENERAL: { title: 'Thiết bị & Cài đặt chung', icon: 'tune', color: '#cbd5e1' },
};

/** Nút menu góc trên phải gồm 2 vòng tròn rỗng xếp dọc + chấm đỏ trạng thái. */
export function SettingsMenuButton({
  showBadgeDot,
  onPress,
}: {
  showBadgeDot: boolean;
  onPress: () => void;
}) {
  return (
    <TouchableOpacity
      style={styles.headerMenuBtn}
      activeOpacity={0.75}
      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
      onPress={onPress}
    >
      <View style={styles.headerMenuDotsCol}>
        <View style={styles.headerMenuRing} />
        <View style={styles.headerMenuRing} />
      </View>
      {showBadgeDot ? <View style={styles.headerMenuBadgeDot} /> : null}
    </TouchableOpacity>
  );
}

/** Menu popup ngữ cảnh thả xuống từ góc trên phải, chia 5 mục cài đặt riêng biệt. */
export function SettingsContextMenu({
  visible,
  onClose,
  onSelectSection,
  isGoogleConnected,
  hasLanPeers,
  backgroundSyncEnabled,
  telegramEnabled,
}: {
  visible: boolean;
  onClose: () => void;
  onSelectSection: (section: SettingsSectionId) => void;
  isGoogleConnected: boolean;
  hasLanPeers: boolean;
  backgroundSyncEnabled: boolean;
  telegramEnabled: boolean;
}) {
  const items: Array<{
    id: SettingsSectionId;
    label: string;
    icon: MaterialIconName;
    iconColor: string;
    dotTone?: 'danger' | 'success';
  }> = [
    {
      id: 'ACCOUNT',
      label: 'Tài khoản & PC',
      icon: 'cloud-queue',
      iconColor: '#60a5fa',
      dotTone: !isGoogleConnected ? 'danger' : undefined,
    },
    {
      id: 'TRANSFER',
      label: 'Truyền tải LAN & Cloud',
      icon: 'bolt',
      iconColor: '#34d399',
      dotTone: hasLanPeers ? 'success' : undefined,
    },
    {
      id: 'BACKGROUND',
      label: 'Đồng bộ ngầm',
      icon: 'schedule',
      iconColor: '#a78bfa',
      dotTone: backgroundSyncEnabled ? 'success' : undefined,
    },
    {
      id: 'TELEGRAM',
      label: 'Thông báo Telegram',
      icon: 'notifications-active',
      iconColor: '#38bdf8',
      dotTone: telegramEnabled ? 'success' : undefined,
    },
    {
      id: 'GENERAL',
      label: 'Thiết bị & Chung',
      icon: 'tune',
      iconColor: '#cbd5e1',
    },
  ];

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.contextMenuBackdrop}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
        <View style={styles.contextMenuCard}>
          {items.map((item, idx) => (
            <TouchableOpacity
              key={item.id}
              activeOpacity={0.7}
              style={[
                styles.contextMenuItem,
                idx < items.length - 1 && styles.contextMenuItemBorder,
              ]}
              onPress={() => {
                onClose();
                onSelectSection(item.id);
              }}
            >
              <View style={styles.contextMenuItemLeft}>
                <MaterialIcons name={item.icon} size={19} color={item.iconColor} />
                <Text style={styles.contextMenuItemText} numberOfLines={1}>
                  {item.label}
                </Text>
              </View>
              {item.dotTone ? (
                <View
                  style={[
                    styles.contextMenuDot,
                    item.dotTone === 'danger'
                      ? styles.contextMenuDotDanger
                      : styles.contextMenuDotSuccess,
                  ]}
                />
              ) : null}
            </TouchableOpacity>
          ))}
        </View>
      </View>
    </Modal>
  );
}

interface SettingsModalProps {
  section: SettingsSectionId | null;
  onClose: () => void;
  state: MobileAppState;
  isGoogleConnected: boolean;
  probingLan: boolean;
  onProbeLan: () => Promise<void>;
  onStateChange: (next: MobileAppState) => void;
  onStatusMessage: (msg: string) => void;
}

export function SettingsModal({
  section,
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

  const meta = section ? SECTION_META[section] : null;
  const transferMode = state.transferMode ?? 'AUTO';
  const reachablePeers = state.lastTransferStatus?.reachablePeers ?? [];
  const appVersion = (appConfigJson as { expo?: { version?: string } }).expo?.version ?? '0.1.0';
  const androidVersionCode =
    (appConfigJson as { expo?: { android?: { versionCode?: number } } }).expo?.android
      ?.versionCode ?? 1;

  return (
    <AppModalSheet
      visible={section !== null}
      onClose={onClose}
      scrollable
      title={meta?.title}
      titleIcon={meta?.icon}
      titleIconColor={meta?.color}
    >
      {section === 'ACCOUNT' ? (
        <>
          <Text style={[styles.label, { marginTop: 4 }]}>Tài khoản Google Drive</Text>
          {isGoogleConnected ? (
            <View style={[styles.connectedBanner, styles.inlineRowStart]}>
              <MaterialIcons name="check-circle" size={16} color="#34d399" />
              <Text style={[styles.connectedText, { flex: 1 }]}>
                Đã kết nối: {state.googleAuth.email || 'Google Drive OK'}
              </Text>
            </View>
          ) : null}

          <TouchableOpacity
            style={[styles.googleBtn, { marginTop: 8 }]}
            disabled={authLoading}
            onPress={() => void handleGoogleOneTapLogin()}
          >
            <IconLabel
              icon="login"
              iconSize={16}
              iconColor="#0f172a"
              text={authLoading ? 'Đang đăng nhập Google...' : 'Đăng nhập bằng Google'}
              textStyle={styles.googleBtnText}
            />
          </TouchableOpacity>

          <Text style={[styles.label, { marginTop: 14 }]}>
            Ghép đôi 1 lần từ PC (nhận nhanh Telegram & khóa LAN)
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
            <IconLabel
              icon="link"
              iconSize={16}
              iconColor="#ffffff"
              text={authLoading ? 'Đang lấy khóa từ PC...' : 'Nhận khóa Google & Telegram từ PC'}
              textStyle={styles.primaryBtnText}
            />
          </TouchableOpacity>

          <View style={[styles.rowGap, { marginTop: 14 }]}>
            <TouchableOpacity style={[styles.secondaryBtn, { flex: 1 }]} onPress={onClose}>
              <Text style={styles.secondaryBtnText}>Đóng</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.primaryBtn, { flex: 1 }]}
              onPress={async () => {
                const saved = await patchMobileConfig((latest) => ({
                  ...latest,
                  desktopBridgeUrl: state.desktopBridgeUrl,
                }));
                onStateChange(saved);
                onClose();
                onStatusMessage('✅ Đã lưu địa chỉ PC.');
              }}
            >
              <IconLabel
                icon="save"
                iconSize={15}
                iconColor="#ffffff"
                text="Lưu địa chỉ PC"
                textStyle={styles.primaryBtnText}
              />
            </TouchableOpacity>
          </View>
        </>
      ) : null}

      {section === 'TRANSFER' ? (
        <>
          <View style={styles.transferBox}>
            <View style={styles.transferStatusRow}>
              <View style={[styles.inlineRowStart, { flex: 1 }]}>
                <MaterialIcons
                  name={
                    state.lastTransferStatus?.activeTransport === 'LAN' ||
                    state.lastTransferStatus?.activeTransport === 'MIXED'
                      ? 'bolt'
                      : transferMode === 'LAN_ONLY'
                        ? 'wifi-tethering'
                        : 'cloud-queue'
                  }
                  size={16}
                  color={
                    state.lastTransferStatus?.activeTransport === 'LAN' ? '#34d399' : '#7dd3fc'
                  }
                />
                <Text style={styles.transferStatusTitle} numberOfLines={1}>
                  {state.lastTransferStatus?.activeTransport === 'LAN'
                    ? 'Đang dùng mạng LAN nội bộ'
                    : state.lastTransferStatus?.activeTransport === 'MIXED'
                      ? 'Kết hợp LAN & Drive'
                      : transferMode === 'LAN_ONLY'
                        ? 'Chỉ mạng LAN (chờ thiết bị)'
                        : 'Đang dùng Google Drive'}
                </Text>
              </View>
              <TouchableOpacity
                style={styles.miniChipBtn}
                disabled={probingLan}
                onPress={() => void onProbeLan()}
              >
                <IconLabel
                  icon="search"
                  iconSize={13}
                  iconColor="#e2e8f0"
                  text={probingLan ? 'Đang dò...' : 'Kiểm tra LAN'}
                  textStyle={styles.miniChipText}
                />
              </TouchableOpacity>
            </View>

            {reachablePeers.length > 0 ? (
              <View style={{ marginTop: 8, gap: 4 }}>
                {reachablePeers.map((peer) => (
                  <Text key={`${peer.deviceName}:${peer.endpoint}`} style={styles.transferPeerText}>
                    • {peer.deviceName} → {peer.endpoint} ({peer.latencyMs}ms)
                  </Text>
                ))}
              </View>
            ) : (
              <Text style={[styles.fileMeta, { marginTop: 6 }]}>
                {state.lastTransferStatus?.lastMessage ||
                  'Chưa thấy PC nào trong cùng Wi-Fi LAN (hoặc đang dùng 4G/5G).'}
              </Text>
            )}

            <Text style={[styles.label, { marginTop: 12 }]}>Chế độ truyền tải file</Text>
            <View style={styles.rowGap}>
              {(
                [
                  ['AUTO', 'bolt', 'Ưu tiên LAN'],
                  ['LAN_ONLY', 'home', 'Chỉ LAN'],
                  ['CLOUD_ONLY', 'cloud', 'Chỉ Cloud'],
                ] as const
              ).map(([modeKey, modeIcon, label]) => {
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
                    <IconLabel
                      icon={modeIcon}
                      iconSize={13}
                      iconColor={active ? '#ffffff' : '#cbd5e1'}
                      text={label}
                      textStyle={[
                        styles.transferModeChipText,
                        active && styles.transferModeChipTextActive,
                      ]}
                    />
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>

          <View style={[styles.rowGap, { marginTop: 14 }]}>
            <TouchableOpacity style={[styles.secondaryBtn, { flex: 1 }]} onPress={onClose}>
              <Text style={styles.secondaryBtnText}>Đóng</Text>
            </TouchableOpacity>
          </View>
        </>
      ) : null}

      {section === 'BACKGROUND' ? (
        <>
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
                  onStatusMessage(
                    res.supported || !val ? `⏱️ ${res.message}` : `⚠️ ${res.message}`,
                  );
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

            <Text style={[styles.fileMeta, { marginTop: 8 }]}>
              {state.backgroundSync.lastRunAt
                ? `Lần chạy gần nhất: ${state.backgroundSync.lastStatus} · ${state.backgroundSync.lastMessage || ''}`
                : 'Android chạy tối thiểu mỗi 15 phút và hoạt động đầy đủ trên bản APK cài đặt.'}
            </Text>
          </View>

          <View style={[styles.rowGap, { marginTop: 14 }]}>
            <TouchableOpacity style={[styles.secondaryBtn, { flex: 1 }]} onPress={onClose}>
              <Text style={styles.secondaryBtnText}>Đóng</Text>
            </TouchableOpacity>
          </View>
        </>
      ) : null}

      {section === 'TELEGRAM' ? (
        <>
          <Text style={[styles.label, { marginTop: 4 }]}>Telegram Bot Token</Text>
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

          <Text style={styles.label}>Chat ID</Text>
          <TextInput
            style={styles.input}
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

          <View style={styles.rowGap}>
            <TouchableOpacity style={[styles.secondaryBtn, { flex: 1 }]} onPress={onClose}>
              <Text style={styles.secondaryBtnText}>Đóng</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.primaryBtn, { flex: 1 }]}
              onPress={async () => {
                const saved = await patchMobileConfig((latest) => ({
                  ...latest,
                  telegramBot: state.telegramBot,
                }));
                onStateChange(saved);
                onClose();
                onStatusMessage('✅ Đã lưu cấu hình Telegram.');
              }}
            >
              <IconLabel
                icon="save"
                iconSize={15}
                iconColor="#ffffff"
                text="Lưu cài đặt"
                textStyle={styles.primaryBtnText}
              />
            </TouchableOpacity>
          </View>
        </>
      ) : null}

      {section === 'GENERAL' ? (
        <>
          <Text style={[styles.label, { marginTop: 4 }]}>Tên thiết bị hiển thị</Text>
          <TextInput
            style={styles.input}
            value={state.deviceName}
            onChangeText={(val) => onStateChange({ ...state, deviceName: val })}
          />

          <View style={[styles.transferBox, { marginTop: 12 }]}>
            <View style={styles.inlineRowStart}>
              <MaterialIcons name="smartphone" size={16} color="#94a3b8" />
              <Text style={styles.modeTitle}>Thông tin thiết bị</Text>
            </View>
            <Text style={[styles.fileMeta, { marginTop: 6 }]}>
              Phiên bản: v{appVersion} (build {androidVersionCode})
            </Text>
            <Text style={styles.fileMeta}>Device ID: {state.deviceId}</Text>
            <Text style={styles.fileMeta}>
              Revision đồng bộ gần nhất: #{state.lastSyncedRevision}
            </Text>
          </View>

          <View style={[styles.rowGap, { marginTop: 14 }]}>
            <TouchableOpacity style={[styles.secondaryBtn, { flex: 1 }]} onPress={onClose}>
              <Text style={styles.secondaryBtnText}>Đóng</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.primaryBtn, { flex: 1 }]}
              onPress={async () => {
                const saved = await patchMobileConfig((latest) => ({
                  ...latest,
                  deviceName: state.deviceName,
                }));
                onStateChange(saved);
                onClose();
                onStatusMessage('✅ Đã lưu tên thiết bị.');
              }}
            >
              <IconLabel
                icon="save"
                iconSize={15}
                iconColor="#ffffff"
                text="Lưu thay đổi"
                textStyle={styles.primaryBtnText}
              />
            </TouchableOpacity>
          </View>
        </>
      ) : null}
    </AppModalSheet>
  );
}
