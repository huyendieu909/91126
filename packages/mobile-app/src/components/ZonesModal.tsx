import React, { useMemo, useState } from 'react';
import { Text, TextInput, TouchableOpacity, View } from 'react-native';
import { computeZoneDeleteQuorum, DEFAULT_ZONE_ID } from '@foldersync/shared';
import { MobileAppState } from '../storage/mobile-config';
import { formatDisplayFolderPath } from '../storage/platform-fs';
import {
  leaveAndroidZone,
  removeAndroidZoneDevices,
  renameAndroidZone,
  voteDeleteAndroidZone,
} from '../services/android-sync-engine';
import { styles } from '../styles';
import { AppModalSheet, ConfirmInlineBox, SearchInputBar } from './UiPrimitives';

interface ZonesModalProps {
  visible: boolean;
  onClose: () => void;
  state: MobileAppState;
  activeZoneId: string;
  onStateChange: (next: MobileAppState) => void;
  onReloadLocalState: (overrideState?: MobileAppState) => Promise<void>;
  onClearZoneCache: (zoneId: string) => void;
  onSwitchActiveZone: (zoneId: string, zoneName?: string) => Promise<void>;
  onPickAndJoinZone: (params: {
    zoneId?: string;
    zoneName: string;
    description?: string;
  }) => Promise<void>;
  onRefreshZones: () => Promise<void>;
  onStatusMessage: (msg: string) => void;
}

export function ZonesModal({
  visible,
  onClose,
  state,
  activeZoneId,
  onStateChange,
  onReloadLocalState,
  onClearZoneCache,
  onSwitchActiveZone,
  onPickAndJoinZone,
  onRefreshZones,
  onStatusMessage,
}: ZonesModalProps) {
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

  const closeAndReset = () => {
    onClose();
    setZoneSearchQuery('');
    setZoneFilter('ALL');
    setManagingMembersZoneId(null);
    setMemberSearchQuery('');
    setSelectedMembersToRemove([]);
    setConfirmRemoveMembers(null);
    setEditingZoneName(false);
    setConfirmZoneAction(null);
  };

  const openManageZoneScreen = (zone: { zoneId: string; zoneName: string }) => {
    setManagingMembersZoneId(zone.zoneId);
    setMemberSearchQuery('');
    setSelectedMembersToRemove([]);
    setConfirmRemoveMembers(null);
    setEditingZoneName(false);
    setRenameZoneDraft(zone.zoneName);
    setConfirmZoneAction(null);
    void onRefreshZones();
  };

  const allZones = state.zones ?? [];
  const joinedZonesCount = allZones.filter((z) => z.joined).length;
  const availableZonesCount = allZones.filter((z) => !z.joined).length;

  const filteredZones = useMemo(() => {
    const q = zoneSearchQuery.trim().toLowerCase();
    return allZones.filter((z) => {
      if (zoneFilter === 'JOINED' && !z.joined) return false;
      if (zoneFilter === 'AVAILABLE' && z.joined) return false;
      if (!q) return true;
      return (
        z.zoneName.toLowerCase().includes(q) ||
        z.zoneId.toLowerCase().includes(q) ||
        (z.memberDevices ?? []).some((d) => d.toLowerCase().includes(q))
      );
    });
  }, [allZones, zoneFilter, zoneSearchQuery]);

  const managingZoneObj = managingMembersZoneId
    ? allZones.find((z) => z.zoneId === managingMembersZoneId) ?? null
    : null;

  const sortedManagingMembers = useMemo(() => {
    if (!managingZoneObj) return [];
    return [...(managingZoneObj.memberDevices ?? [])].sort((a, b) => {
      if (a === state.deviceName) return -1;
      if (b === state.deviceName) return 1;
      return a.localeCompare(b);
    });
  }, [managingZoneObj, state.deviceName]);

  const filteredManagingMembers = useMemo(() => {
    const q = memberSearchQuery.trim().toLowerCase();
    return q
      ? sortedManagingMembers.filter((d) => d.toLowerCase().includes(q))
      : sortedManagingMembers;
  }, [memberSearchQuery, sortedManagingMembers]);

  const removableFilteredMembers = filteredManagingMembers.filter((d) => d !== state.deviceName);
  const allFilteredMembersSelected =
    removableFilteredMembers.length > 0 &&
    removableFilteredMembers.every((d) => selectedMembersToRemove.includes(d));

  const handleConfirmRemoveMembers = async () => {
    if (!managingZoneObj || !confirmRemoveMembers || confirmRemoveMembers.length === 0) return;
    const { zoneId, zoneName } = managingZoneObj;
    setRemovingMembers(true);
    try {
      const res = await removeAndroidZoneDevices(zoneId, confirmRemoveMembers);
      onStateChange(res.updatedState);
      setSelectedMembersToRemove([]);
      setConfirmRemoveMembers(null);
      if (res.zoneDeleted) {
        onClearZoneCache(zoneId);
        setManagingMembersZoneId(null);
        await onReloadLocalState(res.updatedState);
        onStatusMessage(
          `🗑️ Vùng "${zoneName}" đã đủ đồng thuận xóa >= 2/3 sau khi gỡ thành viên và đã được gỡ khỏi Cloud (file trên máy vẫn giữ nguyên).`,
        );
      } else {
        await onReloadLocalState(res.updatedState);
        onStatusMessage(
          `✅ Đã gỡ ${res.removedDevices.length} thiết bị khỏi "${zoneName}" · Tự hủy ${res.purgedRelayCount} file tạm & dọn ${res.purgedTombstoneCount} dòng DELETED.`,
        );
      }
    } catch (err) {
      onStatusMessage(`❌ ${err instanceof Error ? err.message : 'Không thể gỡ thiết bị'}`);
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
      onStateChange(updated);
      setEditingZoneName(false);
      onStatusMessage(`✅ Đã đổi tên vùng thành "${trimmed}".`);
    } catch (err) {
      onStatusMessage(`❌ ${err instanceof Error ? err.message : 'Không thể đổi tên vùng'}`);
    } finally {
      setRenamingZone(false);
    }
  };

  const handleConfirmZoneDeleteVote = async (approve: boolean) => {
    if (!managingZoneObj) return;
    const { zoneId, zoneName } = managingZoneObj;
    setZoneActionBusy(true);
    try {
      const res = await voteDeleteAndroidZone(zoneId, approve);
      onStateChange(res.updatedState);
      setConfirmZoneAction(null);
      if (res.deleted) {
        onClearZoneCache(zoneId);
        setManagingMembersZoneId(null);
        await onReloadLocalState(res.updatedState);
        onStatusMessage(
          `🗑️ Vùng "${zoneName}" đã đạt ${res.quorum.voteCount}/${res.quorum.requiredVotes} đồng thuận (>= 2/3) và đã được xóa khỏi Cloud (file trên máy vẫn giữ nguyên).`,
        );
      } else {
        onStatusMessage(
          approve
            ? `🗳️ Đã gửi phiếu đồng ý xóa "${zoneName}" (${res.quorum.voteCount}/${res.quorum.requiredVotes}).`
            : `↩️ Đã rút lại phiếu xóa "${zoneName}" (${res.quorum.voteCount}/${res.quorum.requiredVotes}).`,
        );
      }
    } catch (err) {
      onStatusMessage(`❌ ${err instanceof Error ? err.message : 'Không thể gửi phiếu xóa vùng'}`);
      setConfirmZoneAction(null);
    } finally {
      setZoneActionBusy(false);
    }
  };

  const handleConfirmLeaveZone = async () => {
    if (!managingZoneObj) return;
    const { zoneId, zoneName } = managingZoneObj;
    setZoneActionBusy(true);
    try {
      const updated = await leaveAndroidZone(zoneId);
      onStateChange(updated);
      setConfirmZoneAction(null);
      setManagingMembersZoneId(null);
      await onReloadLocalState(updated);
      onStatusMessage(`👋 Đã rời khỏi vùng "${zoneName}".`);
    } catch (err) {
      onStatusMessage(`❌ ${err instanceof Error ? err.message : 'Không thể rời vùng'}`);
      setConfirmZoneAction(null);
    } finally {
      setZoneActionBusy(false);
    }
  };

  const managingHeaderLeft = managingZoneObj ? (
    <TouchableOpacity
      style={{ flex: 1, paddingRight: 8 }}
      onPress={() => {
        setManagingMembersZoneId(null);
        setConfirmRemoveMembers(null);
        setSelectedMembersToRemove([]);
        setEditingZoneName(false);
        setConfirmZoneAction(null);
      }}
    >
      <Text style={[styles.modalTitle, { marginBottom: 0 }]} numberOfLines={1}>
        ← {managingZoneObj.zoneName}
      </Text>
    </TouchableOpacity>
  ) : undefined;

  const deleteQuorum = managingZoneObj
    ? computeZoneDeleteQuorum(
        managingZoneObj.memberDevices ?? [],
        managingZoneObj.deleteVotes ?? [],
      )
    : null;
  const hasMyDeleteVote = Boolean(
    managingZoneObj && (managingZoneObj.deleteVotes ?? []).includes(state.deviceName),
  );

  return (
    <AppModalSheet
      visible={visible}
      onClose={closeAndReset}
      scrollable
      title={managingZoneObj ? undefined : '🌐 Quản lý Vùng đồng bộ'}
      headerLeft={managingHeaderLeft}
    >
      {managingZoneObj ? (
        <View>
          <Text style={styles.subtitle}>
            Quản lý tên vùng, thành viên tham gia hoặc đồng thuận xóa vùng trên Cloud.
          </Text>

          {editingZoneName ? (
            <View style={styles.zoneRenameBox}>
              <Text style={styles.label}>Đổi tên vùng</Text>
              <TextInput
                style={styles.input}
                value={renameZoneDraft}
                onChangeText={setRenameZoneDraft}
                placeholder="Nhập tên vùng mới..."
                placeholderTextColor="#64748b"
              />
              <View style={[styles.rowGap, { marginTop: 8 }]}>
                <TouchableOpacity
                  style={[styles.secondaryBtn, { flex: 1 }]}
                  onPress={() => setEditingZoneName(false)}
                >
                  <Text style={styles.secondaryBtnText}>Hủy</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.primaryBtn, { flex: 1 }]}
                  disabled={renamingZone || !renameZoneDraft.trim()}
                  onPress={() => void handleSaveZoneRename()}
                >
                  <Text style={styles.primaryBtnText}>
                    {renamingZone ? 'Đang lưu...' : 'Lưu tên'}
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
              <Text style={styles.fileName} numberOfLines={1}>
                ✏️ {managingZoneObj.zoneName}
              </Text>
              <Text style={styles.fileMeta}>
                Chạm để đổi tên vùng · ID: {managingZoneObj.zoneId}
              </Text>
            </TouchableOpacity>
          )}

          <Text style={[styles.label, { marginTop: 14 }]}>
            Thành viên ({sortedManagingMembers.length} thiết bị)
          </Text>
          <SearchInputBar
            value={memberSearchQuery}
            onChangeText={setMemberSearchQuery}
            placeholder="🔍 Tìm tên thiết bị thành viên..."
          />

          {removableFilteredMembers.length > 0 ? (
            <View style={[styles.memberSummaryRow, { marginBottom: 10 }]}>
              <TouchableOpacity
                style={styles.zoneFilterChip}
                onPress={() =>
                  setSelectedMembersToRemove((prev) =>
                    allFilteredMembersSelected
                      ? prev.filter((d) => !removableFilteredMembers.includes(d))
                      : Array.from(new Set([...prev, ...removableFilteredMembers])),
                  )
                }
              >
                <Text style={styles.zoneFilterChipText}>
                  {allFilteredMembersSelected
                    ? '☑ Bỏ chọn tất cả'
                    : `☐ Chọn tất cả (${removableFilteredMembers.length})`}
                </Text>
              </TouchableOpacity>

              {selectedMembersToRemove.length > 0 ? (
                <TouchableOpacity
                  style={styles.memberRemoveSolidBtn}
                  disabled={removingMembers}
                  onPress={() => setConfirmRemoveMembers([...selectedMembersToRemove])}
                >
                  <Text style={styles.memberRemoveSolidText}>
                    Gỡ ({selectedMembersToRemove.length})
                  </Text>
                </TouchableOpacity>
              ) : null}
            </View>
          ) : null}

          {confirmRemoveMembers && confirmRemoveMembers.length > 0 ? (
            <ConfirmInlineBox
              title={`⚠️ Xác nhận gỡ ${confirmRemoveMembers.length} thiết bị`}
              body={`Các thiết bị (${confirmRemoveMembers.join(', ')}) sẽ bị xóa khỏi danh sách thành viên. Mọi file tạm relay hoặc dòng DELETED mà nhóm này chưa kịp nhận sẽ được tự hủy.`}
              confirmLabel={removingMembers ? 'Đang gỡ...' : 'Xác nhận gỡ'}
              busy={removingMembers}
              onCancel={() => setConfirmRemoveMembers(null)}
              onConfirm={() => void handleConfirmRemoveMembers()}
            />
          ) : null}

          {filteredManagingMembers.length === 0 ? (
            <View style={styles.zoneEmptyBox}>
              <Text style={styles.fileMeta}>
                {memberSearchQuery.trim()
                  ? `Không thấy thiết bị nào khớp "${memberSearchQuery.trim()}".`
                  : 'Chưa có thiết bị nào được ghi nhận trong vùng này.'}
              </Text>
            </View>
          ) : (
            filteredManagingMembers.map((device) => {
              const isSelf = device === state.deviceName;
              const isSelected = selectedMembersToRemove.includes(device);
              return (
                <TouchableOpacity
                  key={device}
                  activeOpacity={isSelf ? 1 : 0.75}
                  disabled={isSelf || removingMembers}
                  onPress={() =>
                    setSelectedMembersToRemove((prev) =>
                      prev.includes(device) ? prev.filter((d) => d !== device) : [...prev, device],
                    )
                  }
                  style={[styles.memberRowCard, isSelected && styles.memberRowSelected]}
                >
                  <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                    <Text style={{ fontSize: 16 }}>
                      {isSelf ? '📱' : isSelected ? '☑️' : '⬜'}
                    </Text>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.fileName} numberOfLines={1}>
                        {device}
                      </Text>
                      <Text style={styles.fileMeta}>
                        {isSelf
                          ? 'Thiết bị hiện tại'
                          : isSelected
                            ? 'Đã chọn để gỡ khỏi vùng'
                            : 'Chạm để chọn gỡ'}
                      </Text>
                    </View>
                  </View>
                  {isSelf ? <Text style={styles.selfBadgeText}>Máy này</Text> : null}
                </TouchableOpacity>
              );
            })
          )}

          {deleteQuorum ? (
            <View style={styles.zoneManageFooter}>
              <View style={styles.memberSummaryRow}>
                <Text style={styles.label}>Đồng thuận xóa vùng (&gt;= 2/3)</Text>
                <Text style={styles.zoneVoteBadgeText}>
                  {deleteQuorum.voteCount}/{deleteQuorum.requiredVotes} phiếu (tổng{' '}
                  {deleteQuorum.memberCount} máy)
                </Text>
              </View>
              <Text style={[styles.fileMeta, { marginBottom: 10 }]}>
                Khi đủ {deleteQuorum.requiredVotes}/{deleteQuorum.memberCount} thiết bị đồng ý,
                vùng và toàn bộ file tạm trên Cloud của vùng sẽ bị xóa. File đã nằm trên từng máy
                vẫn được giữ nguyên.
              </Text>

              {confirmZoneAction === 'VOTE_DELETE' ? (
                <ConfirmInlineBox
                  title={
                    hasMyDeleteVote
                      ? '↩️ Rút lại phiếu đồng ý xóa vùng?'
                      : deleteQuorum.voteCount + 1 >= deleteQuorum.requiredVotes
                        ? '🗑️ Phiếu của bạn sẽ kích hoạt xóa vùng ngay!'
                        : '🗳️ Xác nhận gửi phiếu đồng ý xóa vùng?'
                  }
                  body={
                    hasMyDeleteVote
                      ? `Phiếu đồng ý xóa vùng "${managingZoneObj.zoneName}" của máy này sẽ được thu hồi.`
                      : deleteQuorum.voteCount + 1 >= deleteQuorum.requiredVotes
                        ? `Đạt ${deleteQuorum.voteCount + 1}/${deleteQuorum.requiredVotes} phiếu. Vùng "${managingZoneObj.zoneName}" sẽ bị xóa khỏi Cloud (file trên máy vẫn giữ nguyên).`
                        : `Hiện có ${deleteQuorum.voteCount}/${deleteQuorum.requiredVotes} phiếu. Cần thêm thiết bị khác đồng ý để xóa vùng.`
                  }
                  confirmLabel={
                    zoneActionBusy
                      ? 'Đang xử lý...'
                      : hasMyDeleteVote
                        ? 'Rút phiếu'
                        : 'Gửi phiếu'
                  }
                  confirmTone={hasMyDeleteVote ? 'warn' : 'danger'}
                  busy={zoneActionBusy}
                  onCancel={() => setConfirmZoneAction(null)}
                  onConfirm={() => void handleConfirmZoneDeleteVote(!hasMyDeleteVote)}
                />
              ) : null}

              {confirmZoneAction === 'LEAVE' ? (
                <ConfirmInlineBox
                  title="👋 Rời khỏi vùng này?"
                  body={`Máy ${state.deviceName} sẽ rời khỏi "${managingZoneObj.zoneName}". Toàn bộ file hiện có trong thư mục trên máy vẫn giữ nguyên.`}
                  confirmLabel={zoneActionBusy ? 'Đang rời...' : 'Xác nhận rời'}
                  confirmTone="warn"
                  busy={zoneActionBusy}
                  onCancel={() => setConfirmZoneAction(null)}
                  onConfirm={() => void handleConfirmLeaveZone()}
                />
              ) : null}

              <View style={styles.rowGap}>
                {managingZoneObj.joined && managingZoneObj.zoneId !== DEFAULT_ZONE_ID ? (
                  <TouchableOpacity
                    style={[styles.zoneLeaveBtn, { flex: 1 }]}
                    disabled={zoneActionBusy}
                    onPress={() => setConfirmZoneAction('LEAVE')}
                  >
                    <Text style={styles.primaryBtnText}>👋 Rời vùng</Text>
                  </TouchableOpacity>
                ) : null}
                {managingZoneObj.joined ? (
                  <TouchableOpacity
                    style={[
                      hasMyDeleteVote ? styles.zoneWithdrawVoteBtn : styles.zoneDeleteVoteBtn,
                      { flex: 1 },
                    ]}
                    disabled={zoneActionBusy}
                    onPress={() => setConfirmZoneAction('VOTE_DELETE')}
                  >
                    <Text style={styles.primaryBtnText}>
                      {hasMyDeleteVote ? '↩️ Rút phiếu xóa' : '🗳️ Bỏ phiếu xóa vùng'}
                    </Text>
                  </TouchableOpacity>
                ) : (
                  <TouchableOpacity
                    style={[styles.primaryBtn, { flex: 1 }]}
                    disabled={zoneActionBusy}
                    onPress={async () => {
                      const target = managingZoneObj;
                      closeAndReset();
                      await onPickAndJoinZone({
                        zoneId: target.zoneId,
                        zoneName: target.zoneName,
                        description: target.description,
                      });
                    }}
                  >
                    <Text style={styles.primaryBtnText}>🤝 Tham gia</Text>
                  </TouchableOpacity>
                )}
              </View>
            </View>
          ) : null}
        </View>
      ) : (
        <View>
          <Text style={styles.subtitle}>
            Chọn vùng để làm việc, tham gia vùng mới từ PC, hoặc nhấn vào Thành viên để quản lý.
          </Text>

          <SearchInputBar
            value={zoneSearchQuery}
            onChangeText={setZoneSearchQuery}
            placeholder="🔍 Tìm theo tên vùng, ID hoặc tên thiết bị..."
          />

          <View style={styles.zoneFilterRow}>
            {(
              [
                ['ALL', `Tất cả (${allZones.length})`],
                ['JOINED', `Đã tham gia (${joinedZonesCount})`],
                ['AVAILABLE', `Chưa tham gia (${availableZonesCount})`],
              ] as const
            ).map(([key, label]) => (
              <TouchableOpacity
                key={key}
                style={[styles.zoneFilterChip, zoneFilter === key && styles.zoneFilterChipActive]}
                onPress={() => setZoneFilter(key)}
              >
                <Text
                  style={[
                    styles.zoneFilterChipText,
                    zoneFilter === key && styles.zoneFilterChipTextActive,
                  ]}
                >
                  {label}
                </Text>
              </TouchableOpacity>
            ))}
          </View>

          {filteredZones.length === 0 ? (
            <View style={styles.zoneEmptyBox}>
              <Text style={styles.fileMeta}>
                {zoneSearchQuery.trim()
                  ? `Không tìm thấy vùng nào khớp "${zoneSearchQuery.trim()}".`
                  : 'Không có vùng nào trong mục này.'}
              </Text>
            </View>
          ) : (
            filteredZones.map((zone) => {
              const isCurrent = zone.zoneId === activeZoneId;
              const memberCount = zone.memberDevices?.length ?? 0;
              const voteCount = zone.deleteVotes?.length ?? 0;
              const quorum = computeZoneDeleteQuorum(
                zone.memberDevices ?? [],
                zone.deleteVotes ?? [],
              );
              return (
                <View
                  key={zone.zoneId}
                  style={[styles.modeOption, isCurrent && styles.modeOptionSelected]}
                >
                  <View style={styles.memberSummaryRow}>
                    <Text style={[styles.modeTitle, { flex: 1 }]} numberOfLines={1}>
                      {isCurrent ? '✨ ' : zone.joined ? '📁 ' : '🌐 '}
                      {zone.zoneName}
                    </Text>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      {voteCount > 0 ? (
                        <Text style={styles.zoneVoteBadgeText}>
                          🗑️ {voteCount}/{quorum.requiredVotes}
                        </Text>
                      ) : null}
                      <TouchableOpacity
                        style={styles.miniChipBtn}
                        onPress={() => openManageZoneScreen(zone)}
                      >
                        <Text style={styles.miniChipText}>⚙️ {memberCount} máy</Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                  <Text style={styles.fileMeta} numberOfLines={2}>
                    {zone.joined
                      ? `Thư mục: ${zone.localFolderPath ? formatDisplayFolderPath(zone.localFolderPath) : 'Đã gán'} · Rev #${zone.lastSyncedRevision}`
                      : `Chưa tham gia · Có trên: ${(zone.memberDevices ?? []).join(', ') || 'Cloud'}`}
                  </Text>
                  <View style={[styles.rowGap, { marginTop: 8 }]}>
                    {zone.joined ? (
                      <TouchableOpacity
                        style={[
                          isCurrent ? styles.secondaryBtn : styles.primaryBtn,
                          { flex: 1, paddingVertical: 8 },
                        ]}
                        disabled={isCurrent}
                        onPress={() => {
                          closeAndReset();
                          void onSwitchActiveZone(zone.zoneId, zone.zoneName);
                        }}
                      >
                        <Text style={isCurrent ? styles.secondaryBtnText : styles.primaryBtnText}>
                          {isCurrent ? 'Đang hoạt động' : 'Chuyển sang vùng này'}
                        </Text>
                      </TouchableOpacity>
                    ) : (
                      <TouchableOpacity
                        style={[styles.primaryBtn, { flex: 1, paddingVertical: 8 }]}
                        onPress={async () => {
                          closeAndReset();
                          await onPickAndJoinZone({
                            zoneId: zone.zoneId,
                            zoneName: zone.zoneName,
                            description: zone.description,
                          });
                        }}
                      >
                        <Text style={styles.primaryBtnText}>📂 Chọn thư mục & Tham gia</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                </View>
              );
            })
          )}

          <Text style={styles.label}>Tạo vùng đồng bộ mới</Text>
          <TextInput
            style={styles.input}
            value={newZoneName}
            onChangeText={setNewZoneName}
            placeholder="Ví dụ: Ảnh gia đình, Tài liệu học tập..."
            placeholderTextColor="#64748b"
          />
          <View style={styles.rowGap}>
            <TouchableOpacity
              style={[styles.secondaryBtn, { flex: 1 }]}
              onPress={() => void onRefreshZones()}
            >
              <Text style={styles.secondaryBtnText}>🔄 Làm mới</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.primaryBtn, { flex: 1 }]}
              disabled={!newZoneName.trim()}
              onPress={async () => {
                const name = newZoneName.trim();
                setNewZoneName('');
                closeAndReset();
                await onPickAndJoinZone({ zoneName: name });
              }}
            >
              <Text style={styles.primaryBtnText}>+ Tạo & Chọn thư mục</Text>
            </TouchableOpacity>
          </View>
        </View>
      )}
    </AppModalSheet>
  );
}
