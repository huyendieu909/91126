import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Image, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { FileIndexEntry, formatDiskBytes, SwitchFolderMode } from '@foldersync/shared';
import { formatDisplayFolderPath, MessengerUploadKind } from '../storage/platform-fs';
import { styles } from '../styles';
import { AppModalSheet, ConfirmInlineBox, IconLabel, MaterialIconName } from './UiPrimitives';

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
    <AppModalSheet
      visible={visible}
      onClose={onClose}
      title="Đổi thư mục đồng bộ"
      titleIcon="drive-file-move"
      titleIconColor="#f59e0b"
    >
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
          <IconLabel
            icon="folder-open"
            iconSize={15}
            iconColor="#ffffff"
            text="Chọn thư mục"
            textStyle={styles.primaryBtnText}
          />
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
      titleIcon={previewFile?.kind === 'IMAGE' ? 'image' : 'description'}
      titleIconColor={previewFile?.kind === 'IMAGE' ? '#34d399' : '#60a5fa'}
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
              <IconLabel
                icon="open-in-new"
                iconSize={15}
                iconColor="#e2e8f0"
                text="App ngoài"
                textStyle={styles.secondaryBtnText}
              />
            </TouchableOpacity>
            {previewFile.kind === 'TEXT' ? (
              <TouchableOpacity
                style={[styles.primaryBtn, { flex: 1 }]}
                disabled={saving}
                onPress={onSaveText}
              >
                <IconLabel
                  icon="save"
                  iconSize={15}
                  iconColor="#ffffff"
                  text={saving ? 'Đang lưu...' : 'Lưu file'}
                  textStyle={styles.primaryBtnText}
                />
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
      titleIcon="insert-drive-file"
      titleIconColor="#94a3b8"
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
              <IconLabel
                icon="visibility"
                iconSize={15}
                iconColor="#e2e8f0"
                text="Xem / Sửa"
                textStyle={styles.secondaryBtnText}
              />
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.secondaryBtn, { flex: 1 }]}
              onPress={() => {
                onClose();
                onOpenExternal(actionFile);
              }}
            >
              <IconLabel
                icon="open-in-new"
                iconSize={15}
                iconColor="#e2e8f0"
                text="App ngoài"
                textStyle={styles.secondaryBtnText}
              />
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
            <IconLabel
              icon="drive-file-rename-outline"
              iconSize={15}
              iconColor="#ffffff"
              text="Lưu tên mới"
              textStyle={styles.primaryBtnText}
            />
          </TouchableOpacity>

          <View style={{ marginTop: 14 }}>
            {!confirmDeleteFile ? (
              <TouchableOpacity
                style={styles.dangerOutlineBtn}
                onPress={() => setConfirmDeleteFile(true)}
              >
                <IconLabel
                  icon="delete-outline"
                  iconSize={15}
                  iconColor="#fda4af"
                  text="Xóa file này"
                  textStyle={styles.dangerBtnText}
                />
              </TouchableOpacity>
            ) : (
              <ConfirmInlineBox
                icon="delete-forever"
                iconColor="#fb7185"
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
      title="Tạo file mới trong vùng đồng bộ"
      titleIcon="note-add"
      titleIconColor="#818cf8"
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
          <IconLabel
            icon="check"
            iconSize={16}
            iconColor="#ffffff"
            text="Tạo file"
            textStyle={styles.primaryBtnText}
          />
        </TouchableOpacity>
      </View>
    </AppModalSheet>
  );
}

const UPLOAD_TILES: ReadonlyArray<{
  kind: MessengerUploadKind;
  tileStyle: object;
  icon: MaterialIconName;
  iconColor: string;
  title: string;
  sub: string;
}> = [
  {
    kind: 'IMAGE',
    tileStyle: styles.uploadTileImage,
    icon: 'photo-library',
    iconColor: '#34d399',
    title: 'Ảnh',
    sub: 'JPG, PNG, WEBP...',
  },
  {
    kind: 'VIDEO',
    tileStyle: styles.uploadTileVideo,
    icon: 'videocam',
    iconColor: '#818cf8',
    title: 'Video',
    sub: 'MP4, MOV, MKV...',
  },
  {
    kind: 'MEDIA',
    tileStyle: styles.uploadTileMedia,
    icon: 'perm-media',
    iconColor: '#f472b6',
    title: 'Ảnh & Video',
    sub: 'Chọn nhiều loại media',
  },
  {
    kind: 'DOCUMENT',
    tileStyle: styles.uploadTileDoc,
    icon: 'description',
    iconColor: '#fbbf24',
    title: 'Tệp / Tài liệu',
    sub: 'PDF, DOC, ZIP, APK...',
  },
];

export interface ExistingFolderPromptState {
  folderUri: string;
  existingCount: number;
  samplePaths: string[];
  targetZoneName: string;
  suggestedSubfolderName: string;
}

export function ExistingFolderDataModal({
  prompt,
  busy,
  onClose,
  onChooseSubfolder,
  onChooseMerge,
  onChooseAnother,
}: {
  prompt: ExistingFolderPromptState | null;
  busy?: boolean;
  onClose: () => void;
  onChooseSubfolder: () => void;
  onChooseMerge: () => void;
  onChooseAnother: () => void;
}) {
  return (
    <AppModalSheet
      visible={prompt !== null}
      onClose={onClose}
      scrollable
      title="Thư mục đang có sẵn dữ liệu"
      titleIcon="warning-amber"
      titleIconColor="#fbbf24"
    >
      {prompt ? (
        <>
          <Text style={[styles.fileMeta, { marginBottom: 8 }]}>
            Thư mục <Text style={{ color: '#f8fafc', fontWeight: '700' }}>{formatDisplayFolderPath(prompt.folderUri)}</Text> đang chứa{' '}
            <Text style={{ color: '#fbbf24', fontWeight: '700' }}>{prompt.existingCount} tệp</Text> sẵn có. Hãy chọn cách xử lý cho vùng "{prompt.targetZoneName}":
          </Text>

          {prompt.samplePaths.length > 0 ? (
            <View style={[styles.transferBox, { marginBottom: 12 }]}>
              {prompt.samplePaths.map((p) => (
                <Text key={p} style={styles.fileMeta} numberOfLines={1}>
                  • {p}
                </Text>
              ))}
              {prompt.existingCount > prompt.samplePaths.length ? (
                <Text style={[styles.fileMeta, { color: '#64748b', marginTop: 2 }]}>
                  ...và {prompt.existingCount - prompt.samplePaths.length} tệp khác
                </Text>
              ) : null}
            </View>
          ) : null}

          <TouchableOpacity
            style={styles.fullWidthPrimaryBtn}
            disabled={busy}
            onPress={onChooseSubfolder}
          >
            <IconLabel
              icon="create-new-folder"
              iconSize={16}
              iconColor="#ffffff"
              text={`Tạo thư mục "${prompt.suggestedSubfolderName}"`}
              textStyle={styles.primaryBtnText}
            />
          </TouchableOpacity>
          <Text style={[styles.fileMeta, { marginTop: 4, marginBottom: 10 }]}>
            Khuyên dùng · Giữ nguyên dữ liệu cũ ở ngoài, đồng bộ sạch bên trong thư mục con mới.
          </Text>

          <TouchableOpacity
            style={styles.secondaryBtn}
            disabled={busy}
            onPress={onChooseMerge}
          >
            <IconLabel
              icon="merge-type"
              iconSize={16}
              iconColor="#e2e8f0"
              text={`Gộp ${prompt.existingCount} tệp sẵn có`}
              textStyle={styles.secondaryBtnText}
            />
          </TouchableOpacity>
          <Text style={[styles.fileMeta, { marginTop: 4, marginBottom: 12 }]}>
            Đẩy tệp sẵn có lên vùng sync và tải tệp từ Cloud về cùng thư mục (trùng tên khác nội dung tự tách .conflict).
          </Text>

          <TouchableOpacity
            style={styles.secondaryBtn}
            disabled={busy}
            onPress={onChooseAnother}
          >
            <IconLabel
              icon="folder-open"
              iconSize={16}
              iconColor="#cbd5e1"
              text="Chọn thư mục khác"
              textStyle={styles.secondaryBtnText}
            />
          </TouchableOpacity>
        </>
      ) : null}
    </AppModalSheet>
  );
}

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
      title={`Thêm tệp vào "${activeZoneTitle}"`}
      titleIcon="file-upload"
      titleIconColor="#818cf8"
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
            <View style={styles.uploadTileIconWrap}>
              <MaterialIcons name={tile.icon} size={28} color={tile.iconColor} />
            </View>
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
            <View style={styles.uploadTileIconWrap}>
              <MaterialIcons name={tile.icon} size={28} color={tile.iconColor} />
            </View>
            <Text style={styles.uploadTileTitle}>{tile.title}</Text>
            <Text style={styles.uploadTileSub}>{tile.sub}</Text>
          </TouchableOpacity>
        ))}
      </View>
    </AppModalSheet>
  );
}
