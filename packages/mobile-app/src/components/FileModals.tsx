import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Image, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { FileIndexEntry, formatDiskBytes, SwitchFolderMode } from '@foldersync/shared';
import { MessengerUploadKind } from '../storage/platform-fs';
import { styles } from '../styles';
import { AppModalSheet, ConfirmInlineBox } from './UiPrimitives';

export interface PreviewFileState {
  entry: FileIndexEntry;
  kind: 'IMAGE' | 'TEXT' | 'OTHER';
  dataUri?: string;
  textContent?: string;
}

export function SwitchFolderModal({
  visible,
  onClose,
  onConfirm,
}: {
  visible: boolean;
  onClose: () => void;
  onConfirm: (mode: SwitchFolderMode) => void;
}) {
  const [switchMode, setSwitchMode] = useState<SwitchFolderMode>('POINT_ONLY');

  return (
    <AppModalSheet visible={visible} onClose={onClose} title="Đổi thư mục đồng bộ">
      <TouchableOpacity
        style={[styles.modeOption, switchMode === 'POINT_ONLY' && styles.modeOptionSelected]}
        onPress={() => setSwitchMode('POINT_ONLY')}
      >
        <Text style={styles.modeTitle}>1. Chỉ trỏ sang thư mục mới (không copy file cũ)</Text>
      </TouchableOpacity>
      <TouchableOpacity
        style={[styles.modeOption, switchMode === 'COPY_EXISTING' && styles.modeOptionSelected]}
        onPress={() => setSwitchMode('COPY_EXISTING')}
      >
        <Text style={styles.modeTitle}>2. Chuyển sang thư mục mới và copy toàn bộ file hiện có</Text>
      </TouchableOpacity>
      <View style={styles.rowGap}>
        <TouchableOpacity style={[styles.secondaryBtn, { flex: 1 }]} onPress={onClose}>
          <Text style={styles.secondaryBtnText}>Hủy</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.primaryBtn, { flex: 1 }]}
          onPress={() => onConfirm(switchMode)}
        >
          <Text style={styles.primaryBtnText}>Chọn thư mục</Text>
        </TouchableOpacity>
      </View>
    </AppModalSheet>
  );
}

export function FilePreviewModal({
  previewFile,
  loading,
  saving,
  textDraft,
  onChangeTextDraft,
  onClose,
  onOpenExternal,
  onSaveText,
}: {
  previewFile: PreviewFileState | null;
  loading: boolean;
  saving: boolean;
  textDraft: string;
  onChangeTextDraft: (text: string) => void;
  onClose: () => void;
  onOpenExternal: (entry: FileIndexEntry) => void;
  onSaveText: () => void;
}) {
  return (
    <AppModalSheet
      visible={previewFile !== null}
      onClose={onClose}
      scrollable
      title={previewFile?.entry.relativePath ?? ''}
    >
      {previewFile ? (
        <>
          <Text style={[styles.fileMeta, { marginBottom: 10 }]}>
            {formatDiskBytes(previewFile.entry.size)} · Cập nhật bởi {previewFile.entry.updatedBy}
          </Text>

          {loading ? (
            <View style={{ paddingVertical: 40, alignItems: 'center' }}>
              <ActivityIndicator size="large" color="#6366f1" />
              <Text style={[styles.fileMeta, { marginTop: 8 }]}>Đang đọc nội dung file...</Text>
            </View>
          ) : previewFile.kind === 'IMAGE' && previewFile.dataUri ? (
            <View style={styles.previewImageWrap}>
              <Image
                source={{ uri: previewFile.dataUri }}
                style={styles.previewImage}
                resizeMode="contain"
              />
            </View>
          ) : previewFile.kind === 'TEXT' ? (
            <TextInput
              style={styles.previewTextEditor}
              value={textDraft}
              onChangeText={onChangeTextDraft}
              multiline
              textAlignVertical="top"
              autoCapitalize="none"
            />
          ) : null}

          <View style={[styles.rowGap, { marginTop: 12 }]}>
            <TouchableOpacity
              style={[styles.secondaryBtn, { flex: 1 }]}
              onPress={() => onOpenExternal(previewFile.entry)}
            >
              <Text style={styles.secondaryBtnText}>📲 Mở app ngoài</Text>
            </TouchableOpacity>
            {previewFile.kind === 'TEXT' ? (
              <TouchableOpacity
                style={[styles.primaryBtn, { flex: 1 }]}
                disabled={saving}
                onPress={onSaveText}
              >
                <Text style={styles.primaryBtnText}>
                  {saving ? 'Đang lưu...' : '💾 Lưu & Đồng bộ'}
                </Text>
              </TouchableOpacity>
            ) : (
              <TouchableOpacity style={[styles.primaryBtn, { flex: 1 }]} onPress={onClose}>
                <Text style={styles.primaryBtnText}>Đóng</Text>
              </TouchableOpacity>
            )}
          </View>
        </>
      ) : null}
    </AppModalSheet>
  );
}

export function FileActionModal({
  actionFile,
  onClose,
  onOpenFile,
  onOpenExternal,
  onRename,
  onDelete,
}: {
  actionFile: FileIndexEntry | null;
  onClose: () => void;
  onOpenFile: (entry: FileIndexEntry) => void;
  onOpenExternal: (entry: FileIndexEntry) => void;
  onRename: (entry: FileIndexEntry, newPath: string) => void;
  onDelete: (entry: FileIndexEntry) => void;
}) {
  const [renameInput, setRenameInput] = useState('');
  const [confirmDeleteFile, setConfirmDeleteFile] = useState(false);

  useEffect(() => {
    setRenameInput(actionFile?.relativePath ?? '');
    setConfirmDeleteFile(false);
  }, [actionFile]);

  return (
    <AppModalSheet
      visible={actionFile !== null}
      onClose={onClose}
      title={actionFile?.relativePath ?? ''}
    >
      {actionFile ? (
        <>
          <Text style={[styles.fileMeta, { marginBottom: 12 }]}>
            {formatDiskBytes(actionFile.size)} · Cập nhật bởi {actionFile.updatedBy}
          </Text>

          <View style={styles.rowGap}>
            <TouchableOpacity
              style={[styles.secondaryBtn, { flex: 1 }]}
              onPress={() => {
                onClose();
                onOpenFile(actionFile);
              }}
            >
              <Text style={styles.secondaryBtnText}>👁️ Xem / Sửa</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.secondaryBtn, { flex: 1 }]}
              onPress={() => {
                onClose();
                onOpenExternal(actionFile);
              }}
            >
              <Text style={styles.secondaryBtnText}>📲 Mở app ngoài</Text>
            </TouchableOpacity>
          </View>

          <Text style={[styles.label, { marginTop: 14 }]}>Đổi tên / Di chuyển đường dẫn</Text>
          <TextInput
            style={styles.input}
            value={renameInput}
            onChangeText={setRenameInput}
            autoCapitalize="none"
            placeholder="Ví dụ: notes/renamed.txt"
            placeholderTextColor="#64748b"
          />
          <TouchableOpacity
            style={[styles.primaryBtn, { marginTop: 8 }]}
            onPress={() => onRename(actionFile, renameInput)}
          >
            <Text style={styles.primaryBtnText}>✏️ Lưu tên mới & Đồng bộ</Text>
          </TouchableOpacity>

          <View style={{ marginTop: 14 }}>
            {!confirmDeleteFile ? (
              <TouchableOpacity
                style={styles.dangerOutlineBtn}
                onPress={() => setConfirmDeleteFile(true)}
              >
                <Text style={styles.dangerBtnText}>🗑️ Xóa file này</Text>
              </TouchableOpacity>
            ) : (
              <ConfirmInlineBox
                title="Xác nhận xóa file"
                body={`Xóa "${actionFile.relativePath}" khỏi điện thoại và đồng bộ xóa lên Cloud?`}
                confirmLabel="Xóa ngay"
                onCancel={() => setConfirmDeleteFile(false)}
                onConfirm={() => onDelete(actionFile)}
              />
            )}
          </View>
        </>
      ) : null}
    </AppModalSheet>
  );
}

export function CreateFileModal({
  visible,
  onClose,
  onCreate,
}: {
  visible: boolean;
  onClose: () => void;
  onCreate: (fileName: string, content: string) => Promise<boolean>;
}) {
  const [newFileName, setNewFileName] = useState('');
  const [newFileContent, setNewFileContent] = useState('');

  const handleClose = () => {
    setNewFileName('');
    setNewFileContent('');
    onClose();
  };

  return (
    <AppModalSheet
      visible={visible}
      onClose={handleClose}
      scrollable
      title="📝 Tạo file mới trong vùng đồng bộ"
    >
      <Text style={styles.label}>Tên file (có thể kèm thư mục, vd: notes/todo.txt)</Text>
      <TextInput
        style={styles.input}
        value={newFileName}
        onChangeText={setNewFileName}
        placeholder="todo.txt"
        placeholderTextColor="#64748b"
        autoCapitalize="none"
      />
      <Text style={styles.label}>Nội dung ban đầu</Text>
      <TextInput
        style={styles.previewTextEditor}
        value={newFileContent}
        onChangeText={setNewFileContent}
        placeholder="Nhập nội dung file..."
        placeholderTextColor="#64748b"
        multiline
        textAlignVertical="top"
      />
      <View style={[styles.rowGap, { marginTop: 12 }]}>
        <TouchableOpacity style={[styles.secondaryBtn, { flex: 1 }]} onPress={handleClose}>
          <Text style={styles.secondaryBtnText}>Hủy</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.primaryBtn, { flex: 1 }]}
          disabled={!newFileName.trim()}
          onPress={async () => {
            const ok = await onCreate(newFileName, newFileContent);
            if (ok) {
              setNewFileName('');
              setNewFileContent('');
            }
          }}
        >
          <Text style={styles.primaryBtnText}>✅ Tạo & Đồng bộ</Text>
        </TouchableOpacity>
      </View>
    </AppModalSheet>
  );
}

const UPLOAD_TILES: ReadonlyArray<{
  kind: MessengerUploadKind;
  tileStyle: object;
  icon: string;
  title: string;
  sub: string;
}> = [
  {
    kind: 'IMAGE',
    tileStyle: styles.uploadTileImage,
    icon: '🖼️',
    title: 'Ảnh',
    sub: 'JPG, PNG, WEBP...',
  },
  {
    kind: 'VIDEO',
    tileStyle: styles.uploadTileVideo,
    icon: '🎬',
    title: 'Video',
    sub: 'MP4, MOV, MKV...',
  },
  {
    kind: 'MEDIA',
    tileStyle: styles.uploadTileMedia,
    icon: '🗂️',
    title: 'Ảnh & Video',
    sub: 'Chọn nhiều loại media',
  },
  {
    kind: 'DOCUMENT',
    tileStyle: styles.uploadTileDoc,
    icon: '📄',
    title: 'Tệp / Tài liệu',
    sub: 'PDF, DOC, ZIP, APK...',
  },
];

export function UploadPickerModal({
  visible,
  activeZoneTitle,
  onClose,
  onPick,
}: {
  visible: boolean;
  activeZoneTitle: string;
  onClose: () => void;
  onPick: (kind: MessengerUploadKind) => void;
}) {
  return (
    <AppModalSheet
      visible={visible}
      onClose={onClose}
      variant="sheet"
      title={`📤 Thêm tệp vào "${activeZoneTitle}"`}
    >
      <Text style={[styles.fileMeta, { marginBottom: 14 }]}>
        Chọn loại nội dung cần chép từ điện thoại vào thư mục đồng bộ (chọn được nhiều file cùng lúc)
      </Text>
      <View style={styles.uploadGridRow}>
        {UPLOAD_TILES.slice(0, 2).map((tile) => (
          <TouchableOpacity
            key={tile.kind}
            style={[styles.uploadTile, tile.tileStyle]}
            onPress={() => onPick(tile.kind)}
          >
            <Text style={styles.uploadTileIcon}>{tile.icon}</Text>
            <Text style={styles.uploadTileTitle}>{tile.title}</Text>
            <Text style={styles.uploadTileSub}>{tile.sub}</Text>
          </TouchableOpacity>
        ))}
      </View>
      <View style={[styles.uploadGridRow, { marginTop: 10 }]}>
        {UPLOAD_TILES.slice(2).map((tile) => (
          <TouchableOpacity
            key={tile.kind}
            style={[styles.uploadTile, tile.tileStyle]}
            onPress={() => onPick(tile.kind)}
          >
            <Text style={styles.uploadTileIcon}>{tile.icon}</Text>
            <Text style={styles.uploadTileTitle}>{tile.title}</Text>
            <Text style={styles.uploadTileSub}>{tile.sub}</Text>
          </TouchableOpacity>
        ))}
      </View>
    </AppModalSheet>
  );
}
