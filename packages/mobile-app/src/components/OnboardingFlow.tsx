import React, { useState } from 'react';
import {
  ActivityIndicator,
  ScrollView,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { StatusBar } from 'expo-status-bar';
import { DEFAULT_ZONE_ID, DEFAULT_ZONE_NAME } from '@foldersync/shared';
import {
  MobileAppState,
  saveMobileConfig,
  signInWithGoogleOneTap,
  syncAuthFromDesktopBridge,
} from '../storage/mobile-config';
import { styles } from '../styles';
import { IconLabel, MaterialIconName } from './UiPrimitives';

interface OnboardingFlowProps {
  state: MobileAppState;
  isGoogleConnected: boolean;
  discoveringZones: boolean;
  statusMessage: string;
  statusExpanded: boolean;
  onToggleStatusExpanded: () => void;
  onClearStatusMessage: () => void;
  onStatusMessage: (msg: string) => void;
  onStateChange: (next: MobileAppState) => void;
  onGoogleSignedIn: (next: MobileAppState) => void;
  onRefreshZones: () => Promise<void>;
  onPickAndJoinZone: (params: {
    zoneId?: string;
    zoneName: string;
    description?: string;
  }) => Promise<void>;
  parseStatusBanner: (message: string) => {
    icon: MaterialIconName;
    color: string;
    text: string;
  };
}

/** Luồng khởi động 2 bước bắt buộc đúng thứ tự: (1) Đăng nhập Google -> (2) Chọn Vùng & Thư mục. */
export function OnboardingFlow({
  state,
  isGoogleConnected,
  discoveringZones,
  statusMessage,
  statusExpanded,
  onToggleStatusExpanded,
  onClearStatusMessage,
  onStatusMessage,
  onStateChange,
  onGoogleSignedIn,
  onRefreshZones,
  onPickAndJoinZone,
  parseStatusBanner,
}: OnboardingFlowProps) {
  const [authLoading, setAuthLoading] = useState(false);
  const [showPcBridge, setShowPcBridge] = useState(false);
  const [pairCodeInput, setPairCodeInput] = useState('');
  const [newZoneName, setNewZoneName] = useState('');

  const handleGoogleLogin = async () => {
    setAuthLoading(true);
    try {
      await saveMobileConfig(state);
      const updated = await signInWithGoogleOneTap(state);
      if (!updated) {
        onStatusMessage('ℹ️ Đã hủy đăng nhập Google.');
        return;
      }
      onGoogleSignedIn(updated);
      onStatusMessage(
        `✅ Đã đăng nhập ${updated.googleAuth.email || 'Google Drive'}. Hãy chọn vùng & thư mục đồng bộ!`,
      );
    } catch (err) {
      onStatusMessage(`❌ ${err instanceof Error ? err.message : 'Lỗi đăng nhập Google'}`);
    } finally {
      setAuthLoading(false);
    }
  };

  const handlePcBridgeLogin = async () => {
    setAuthLoading(true);
    try {
      await saveMobileConfig(state);
      const updated = await syncAuthFromDesktopBridge(
        state.desktopBridgeUrl,
        state,
        pairCodeInput,
      );
      setPairCodeInput('');
      onGoogleSignedIn(updated);
      onStatusMessage(
        `✅ Đã nhận khóa Google (${updated.googleAuth.email || 'OK'}) từ PC. Hãy chọn vùng & thư mục đồng bộ!`,
      );
    } catch (err) {
      onStatusMessage(`❌ ${err instanceof Error ? err.message : 'Lỗi kết nối PC'}`);
    } finally {
      setAuthLoading(false);
    }
  };

  const remoteZones = state.zones ?? [];
  const zonesToShow =
    remoteZones.length > 0
      ? remoteZones
      : [
          {
            zoneId: DEFAULT_ZONE_ID,
            zoneName: DEFAULT_ZONE_NAME,
            joined: false,
            localFolderPath: null,
            driveFolderId: null,
            listFileDriveId: null,
            lastSyncedRevision: 0,
            lastSyncedAt: null,
            memberDevices: [],
          },
        ];

  return (
    <View style={styles.container}>
      <StatusBar style="light" />
      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.mainListContent}
        keyboardShouldPersistTaps="handled"
      >
        <View style={[styles.onboardingCard, { marginTop: 20 }]}>
          <Text style={styles.badge}>FolderSync Mobile</Text>
          <Text style={styles.title}>Thiết lập đồng bộ 2 bước</Text>

          <View style={styles.onboardingStepper}>
            <View
              style={[
                styles.onboardingStepPill,
                isGoogleConnected ? styles.onboardingStepPillDone : styles.onboardingStepPillActive,
              ]}
            >
              <IconLabel
                icon={isGoogleConnected ? 'check-circle' : 'login'}
                iconSize={13}
                iconColor={isGoogleConnected ? '#34d399' : '#c7d2fe'}
                gap={4}
                text="1. Đăng nhập"
                textStyle={[
                  styles.onboardingStepText,
                  !isGoogleConnected && styles.onboardingStepTextActive,
                  isGoogleConnected && { color: '#6ee7b7' },
                ]}
              />
            </View>
            <View
              style={[
                styles.onboardingStepPill,
                isGoogleConnected && styles.onboardingStepPillActive,
              ]}
            >
              <IconLabel
                icon="folder-open"
                iconSize={13}
                iconColor={isGoogleConnected ? '#c7d2fe' : '#64748b'}
                gap={4}
                text="2. Chọn vùng"
                textStyle={[
                  styles.onboardingStepText,
                  isGoogleConnected && styles.onboardingStepTextActive,
                ]}
              />
            </View>
          </View>

          {!isGoogleConnected ? (
            <>
              <Text style={styles.subtitle}>
                Bước 1: Đăng nhập Google Drive để app lấy danh sách các vùng đồng bộ của bạn.
              </Text>

              <Text style={styles.label}>Tên thiết bị hiển thị</Text>
              <TextInput
                style={styles.input}
                value={state.deviceName}
                onChangeText={(val) => onStateChange({ ...state, deviceName: val })}
                placeholder="Android-Phone"
                placeholderTextColor="#64748b"
              />

              <TouchableOpacity
                style={[styles.googleBtn, { marginTop: 14 }]}
                disabled={authLoading}
                onPress={() => void handleGoogleLogin()}
              >
                <IconLabel
                  icon="login"
                  iconSize={17}
                  iconColor="#0f172a"
                  text={authLoading ? 'Đang đăng nhập Google...' : 'Đăng nhập bằng Google'}
                  textStyle={styles.googleBtnText}
                />
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.secondaryBtn, { marginTop: 10 }]}
                onPress={() => setShowPcBridge((prev) => !prev)}
              >
                <IconLabel
                  icon="link"
                  iconSize={15}
                  iconColor="#cbd5e1"
                  text={showPcBridge ? 'Ẩn ghép đôi PC' : 'Nhận khóa từ PC'}
                  textStyle={styles.secondaryBtnText}
                />
              </TouchableOpacity>

              {showPcBridge ? (
                <View style={styles.onboardingDivider}>
                  <Text style={styles.label}>Địa chỉ PC (LAN)</Text>
                  <TextInput
                    style={styles.input}
                    value={state.desktopBridgeUrl}
                    onChangeText={(val) => onStateChange({ ...state, desktopBridgeUrl: val })}
                    autoCapitalize="none"
                    placeholder="http://192.168.1.x:8384"
                    placeholderTextColor="#64748b"
                  />
                  <Text style={styles.label}>Mã ghép đôi 6 chữ số (tùy chọn)</Text>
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
                    onPress={() => void handlePcBridgeLogin()}
                  >
                    <IconLabel
                      icon="link"
                      iconSize={15}
                      iconColor="#ffffff"
                      text={authLoading ? 'Đang lấy khóa từ PC...' : 'Nhận khóa từ PC'}
                      textStyle={styles.primaryBtnText}
                    />
                  </TouchableOpacity>
                </View>
              ) : null}
            </>
          ) : (
            <>
              <View style={[styles.connectedBanner, styles.memberSummaryRow, { marginTop: 10 }]}>
                <View style={[styles.inlineRowStart, { flex: 1 }]}>
                  <MaterialIcons name="check-circle" size={16} color="#34d399" />
                  <Text style={[styles.connectedText, { flex: 1 }]} numberOfLines={1}>
                    {state.googleAuth.email || 'Đã kết nối Google Drive'}
                  </Text>
                </View>
                <TouchableOpacity
                  style={styles.miniChipBtn}
                  disabled={authLoading}
                  onPress={() => void handleGoogleLogin()}
                >
                  <Text style={styles.miniChipText}>Đổi tài khoản</Text>
                </TouchableOpacity>
              </View>

              <Text style={[styles.subtitle, { marginBottom: 10 }]}>
                Bước 2: Chọn vùng đồng bộ và thư mục lưu trên điện thoại để bắt đầu.
              </Text>

              <View style={[styles.memberSummaryRow, { marginBottom: 8 }]}>
                <Text style={[styles.label, { marginTop: 0, marginBottom: 0 }]}>
                  Vùng đồng bộ khả dụng ({zonesToShow.length})
                </Text>
                <TouchableOpacity
                  style={styles.miniChipBtn}
                  disabled={discoveringZones}
                  onPress={() => void onRefreshZones()}
                >
                  <IconLabel
                    icon="refresh"
                    iconSize={13}
                    iconColor="#e2e8f0"
                    text={discoveringZones ? 'Đang tải...' : 'Làm mới'}
                    textStyle={styles.miniChipText}
                  />
                </TouchableOpacity>
              </View>

              {discoveringZones && remoteZones.length === 0 ? (
                <View style={[styles.zoneEmptyBox, { paddingVertical: 20 }]}>
                  <ActivityIndicator size="small" color="#6366f1" />
                  <Text style={[styles.fileMeta, { marginTop: 8 }]}>
                    Đang tải danh sách vùng từ Google Drive...
                  </Text>
                </View>
              ) : (
                zonesToShow.map((zone) => (
                  <View key={zone.zoneId} style={styles.modeOption}>
                    <View style={styles.inlineRowStart}>
                      <MaterialIcons name="public" size={16} color="#60a5fa" />
                      <Text style={[styles.modeTitle, { flex: 1 }]} numberOfLines={1}>
                        {zone.zoneName}
                      </Text>
                    </View>
                    <Text style={[styles.fileMeta, { marginTop: 4 }]} numberOfLines={2}>
                      {zone.memberDevices && zone.memberDevices.length > 0
                        ? `Thiết bị đang tham gia: ${zone.memberDevices.join(', ')}`
                        : 'Chạm nút bên dưới để chọn thư mục lưu cho vùng này.'}
                    </Text>
                    <TouchableOpacity
                      style={[styles.primaryBtn, { marginTop: 10, paddingVertical: 9 }]}
                      onPress={() =>
                        void onPickAndJoinZone({
                          zoneId: zone.zoneId,
                          zoneName: zone.zoneName,
                          description: zone.description,
                        })
                      }
                    >
                      <IconLabel
                        icon="folder-open"
                        iconSize={15}
                        iconColor="#ffffff"
                        text="Chọn & Tham gia"
                        textStyle={styles.primaryBtnText}
                      />
                    </TouchableOpacity>
                  </View>
                ))
              )}

              <View style={styles.onboardingDivider}>
                <Text style={[styles.label, { marginTop: 0 }]}>Hoặc tạo vùng đồng bộ mới</Text>
                <TextInput
                  style={styles.input}
                  value={newZoneName}
                  onChangeText={setNewZoneName}
                  placeholder="Ví dụ: Ảnh gia đình, Tài liệu..."
                  placeholderTextColor="#64748b"
                />
                <TouchableOpacity
                  style={[styles.secondaryBtn, { marginTop: 8 }]}
                  disabled={!newZoneName.trim()}
                  onPress={() => {
                    const name = newZoneName.trim();
                    setNewZoneName('');
                    void onPickAndJoinZone({ zoneName: name });
                  }}
                >
                  <IconLabel
                    icon="add"
                    iconSize={16}
                    iconColor="#e2e8f0"
                    text="Tạo vùng mới"
                    textStyle={styles.secondaryBtnText}
                  />
                </TouchableOpacity>
              </View>
            </>
          )}

          {statusMessage
            ? (() => {
                const parsed = parseStatusBanner(statusMessage);
                return (
                  <View style={[styles.statusBanner, styles.statusBannerInfo]}>
                    <MaterialIcons
                      name={parsed.icon}
                      size={16}
                      color={parsed.color}
                      style={{ marginTop: 1 }}
                    />
                    <TouchableOpacity
                      style={{ flex: 1 }}
                      activeOpacity={0.8}
                      onPress={onToggleStatusExpanded}
                    >
                      <Text
                        style={styles.statusText}
                        numberOfLines={statusExpanded ? undefined : 3}
                      >
                        {parsed.text}
                      </Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.statusCloseBtn}
                      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                      onPress={onClearStatusMessage}
                    >
                      <MaterialIcons name="close" size={16} color="#94a3b8" />
                    </TouchableOpacity>
                  </View>
                );
              })()
            : null}
        </View>
      </ScrollView>
    </View>
  );
}
