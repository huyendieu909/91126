# Kế Hoạch Triển Khai Ứng Dụng Đồng Bộ Thư Mục Đa Nền Tảng (Kiến Trúc `list-file.md` + Google Auth)

## 1. Tổng Quan Kiến Trúc Đã Tối Ưu Hóa

Nhờ ý tưởng sử dụng **Đăng nhập Google** kết hợp với file chỉ mục **`list-file.md`** và **Telegram Trigger**, hệ thống loại bỏ hoàn toàn việc phải cấu hình hạ tầng mạng phức tạp (không cần mở port, không cần IP tĩnh, không cần chung mạng LAN hay dựng Server riêng).

| Hạng mục | Giải pháp thiết kế |
| :--- | :--- |
| **Xác thực (Auth)** | **Đăng nhập bằng Google (OAuth2)**: Các thiết bị (Android, Linux, Windows) chỉ cần đăng nhập cùng 1 tài khoản Google là tự động nhận diện và tin cậy nhau. |
| **Cơ chế kiểm tra đồng bộ** | **File chỉ mục `list-file.md`**: Chứa danh sách toàn bộ file trong vùng sync kèm mã băm `SHA-256`, dung lượng, thời gian sửa, trạng thái (`ACTIVE`/`DELETED`) và `driveFileId`. Tự động cập nhật mỗi khi thư mục có thay đổi. |
| **Nơi lưu & truyền file** | **Google Drive API**: Lưu trữ file `list-file.md` và các file dữ liệu trong một thư mục chuyên biệt trên Google Drive của chính tài khoản đó. Các máy chỉ cần đọc `list-file.md`, so sánh mã hash và tải về đúng những file chưa đồng bộ. |
| **Cơ chế Trigger & Thông báo** | **Telegram Bot**: Ngay khi 1 máy cập nhật `list-file.md` lên Drive, nó bắn tin nhắn qua Telegram Bot. Các máy PC khác bắt tín hiệu này để tự động kéo file về ngay lập tức; điện thoại Android nhận thông báo để người dùng biết và mở app đồng bộ bất kỳ lúc nào (không tốn pin chạy ngầm). |
| **Công nghệ (Tech Stack)** | **Node.js & TypeScript Monorepo (`pnpm`)**:<br>- **Linux & Windows**: Chạy Local Sync Agent siêu nhẹ kèm giao diện Web tại `http://localhost:8384`.<br>- **Android**: Ứng dụng **React Native (Expo)** (`packages/mobile-app`) dùng chung 100% logic `@foldersync/shared`, truy cập file trực tiếp qua `expo-file-system` (SAF) và băm `SHA-256` ở tầng Native. |
| **Đổi thư mục đồng bộ** | Hiển thị hộp thoại 2 lựa chọn khi đổi:<br>1. Chỉ trỏ sang thư mục mới và đồng bộ lại theo `list-file.md`.<br>2. Tự động copy toàn bộ dữ liệu từ thư mục cũ sang thư mục mới. |
| **Xử lý xung đột (Conflict)** | Giữ bản sửa mới nhất làm file chính + Đổi tên bản kia thành `<tên_file>.conflict-<tên_máy>` (An toàn tuyệt đối, không mất dữ liệu). |

---

## 2. Sơ Đồ Luồng Hoạt Động (`list-file.md` + Google Drive + Telegram)

```mermaid
sequenceDiagram
    participant DiskA as Thư mục Máy A (Linux/Win)
    participant AgentA as Sync Agent A
    participant GDrive as Google Drive (Cloud)
    participant Tele as Telegram Bot
    participant AgentB as Máy B (Win/Linux/Android)
    participant DiskB as Thư mục Máy B

    DiskA->>AgentA: 1. Phát hiện file mới / sửa / xóa (Debounce 400ms)
    AgentA->>AgentA: 2. Tính mã băm SHA-256
    AgentA->>GDrive: 3. Tải file thay đổi lên Drive & Cập nhật list-file.md
    AgentA->>Tele: 4. Bắn thông báo + tín hiệu Trigger (kèm mã phiên bản list-file.md)
    Tele-->>AgentB: 5. Báo có thay đổi mới!
    AgentB->>GDrive: 6. Tải file list-file.md (vài KB) về đọc
    Note over AgentB: 7. So sánh bảng SHA-256 trong list-file.md với thư mục máy B
    AgentB->>GDrive: 8. Chỉ tải về những file chưa có hoặc lệch mã Hash
    AgentB->>DiskB: 9. Ghi qua file tạm (.sync_tmp) -> Đổi tên nguyên tử & Cập nhật list-file.md nội bộ
```

---

## 3. Thiết Kế Cấu Trúc File `list-file.md`

File `list-file.md` được lưu cả ở thư mục đồng bộ nội bộ lẫn trên Google Drive. Định dạng của file vừa giúp **con người mở ra đọc hiểu ngay**, vừa giúp **máy phân tích tự động (parse) chính xác 100%**:

```markdown
# 📋 Danh Sách File Đồng Bộ (FolderSync Index)

- **Cập nhật lần cuối**: `2026-11-09T16:15:00.000Z`
- **Thiết bị cập nhật**: `Linux-PC`
- **Phiên bản chỉ mục (Revision)**: `14`

| Đường dẫn file (`Path`) | Mã băm (`SHA-256`) | Dung lượng (`Bytes`) | Thời gian sửa (`ModifiedAt`) | Trạng thái (`Status`) | Thiết bị (`UpdatedBy`) | Drive ID (`DriveFileId`) |
| :--- | :--- | ---: | :--- | :---: | :--- | :--- |
| `docs/ke-hoach.pdf` | `e3b0c44298fc1c149afbf4c8996fb924...` | 245120 | `2026-11-09T16:10:00.000Z` | `ACTIVE` | `Linux-PC` | `1A2b3C4d5E6f...` |
| `notes/todo.txt` | `8f434346648f6b96df89dda901c5176b...` | 1024 | `2026-11-09T16:14:55.000Z` | `ACTIVE` | `Android-Phone` | `9Z8y7X6w5V4u...` |
| `old/nhap.docx` | `-` | 0 | `2026-11-09T15:00:00.000Z` | `DELETED` | `Windows-PC` | `-` |
```

### Quy tắc đồng bộ dựa trên `list-file.md`:
1. **Khi thư mục trên máy có thay đổi**:
   - Quét file vừa thay đổi (bỏ qua chính sự kiện do quá trình tải đồng bộ tạo ra để chống lặp vô tận - `Anti-Loop`).
   - Tải file mới/sửa lên Google Drive để lấy `DriveFileId`.
   - Cập nhật dòng tương ứng trong `list-file.md` và đẩy `list-file.md` mới nhất lên Google Drive.
2. **Khi máy khác kiểm tra `list-file.md`**:
   - Đọc bảng trong `list-file.md` từ Google Drive và so sánh từng dòng với trạng thái thư mục hiện tại trên máy:
     - Nếu `Status == ACTIVE` và máy mình **chưa có file** hoặc **mã `SHA-256` khác**:
       - Kiểm tra xem file trên máy mình có bị sửa độc lập từ sau lần đồng bộ trước không:
         - Nếu **không**: Tải file mới từ `DriveFileId` về `.sync_tmp`, sau đó ghi đè vào vị trí đích.
         - Nếu **có (Xung đột / Conflict)**: Giữ bản có `ModifiedAt` mới hơn làm file chính, đổi tên bản cũ hơn thành `<tên_file>.conflict-<tên_máy>`.
     - Nếu `Status == DELETED` và file vẫn đang tồn tại trên máy mình (với cùng mã hash cũ):
       - Tự động xóa file đó trên máy mình để đồng bộ trạng thái xóa.

---

> 📌 **Ghi chú**: Đây là bản thiết kế nền tảng ban đầu. Chi tiết kiến trúc mới nhất (Multi-Zone Sync, Trạm Trung Chuyển Tự Hủy, LAN Direct, Mobile APK Expo SDK 58, Dual-Bar Progress, Onboarding 2 bước & Safety Guards) được cập nhật đầy đủ tại [`docs/system-architecture.md`](./system-architecture.md), [`docs/phase-7-mobile-optimization.md`](./phase-7-mobile-optimization.md) và [`docs/production-deployment.md`](./production-deployment.md).

## 4. Cấu Trúc Thư Mục Dự Án Monorepo (`pnpm`)

```text
/home/quyhx/Downloads/tmp/91126/
├── docs/
│   ├── implementation_plan.md
│   ├── system-architecture.md
│   ├── phase-7-mobile-optimization.md
│   ├── production-deployment.md
│   └── task.md
├── scripts/                          # Script autostart Linux/Windows & bump-mobile-version.mjs
├── package.json
├── pnpm-workspace.yaml
├── packages/
│   ├── shared/                       # Logic xử lý list-file.md, sync-ignore, sync-safety, sync-protocol & Dual-Bar
│   │   └── src/
│   │       ├── types.ts              # AppConfig, ListFileDocument, SyncProgress, SyncZoneMetadata
│   │       ├── list-file-codec.ts    # Bộ đọc (parse) & tạo (serialize) list-file.md + zones-registry
│   │       ├── sync-ignore.ts        # Hằng số & bộ lọc bỏ qua file tạm/hệ thống (.sync_tmp, .sync_trash)
│   │       ├── sync-safety.ts        # Ngưỡng & đánh giá MISSING_LOCAL_FOLDER / MASS_DELETE_GUARD
│   │       ├── sync-protocol.ts      # Single-flight, Mutex, ACK, Ephemeral Relay & LAN peer protocol
│   │       └── sync-progress.ts      # SyncProgressTracker & formatSyncBytes (Dual-Bar)
│   ├── desktop-agent/                # Node.js Sync Service cho Linux & Windows (Port 8384)
│   │   └── src/
│   │       ├── index.ts              # Khởi động Config, Watcher, Coordinator, HTTP/WS & Graceful Shutdown
│   │       ├── server.ts             # Node HTTP REST API + WebSocket (/ws) + phục vụ Web UI
│   │       └── services/
│   │           ├── config-service.ts       # Quản lý cấu hình & tự nạp .env
│   │           ├── folder-service.ts       # Đổi thư mục (2 chế độ) & bảo vệ dữ liệu cũ (3 chế độ)
│   │           ├── file-indexer.ts         # Quét thư mục + SHA-256 + .conflict
│   │           ├── folder-watcher.ts       # Chokidar multi-zone + Debounce + Anti-Loop
│   │           ├── google-drive-service.ts # OAuth2 + Streaming Upload/Download + list-file.md
│   │           ├── lan-transfer-service.ts # Khám phá peer LAN & truyền stream HTTP trực tiếp
│   │           ├── sync-coordinator.ts     # Điều phối 3-way diff, .sync_trash, Ephemeral Relay & Dual-Bar
│   │           └── telegram-service.ts     # Deep-Link Pairing 1-chạm & pendingByZone theo từng vùng
│   ├── web-ui/                       # Giao diện React 18 + Vite + Tailwind CSS cho Desktop Web Dashboard
│   │   └── src/
│   │       ├── App.tsx
│   │       ├── components/           # OnboardingView, FolderBrowserModal, SyncZonesPanel, ListFileTable...
│   │       └── services/api.ts
│   └── mobile-app/                   # Ứng dụng Android React Native (Expo SDK 58)
│       ├── App.tsx                   # Màn hình chính: cuộn toàn trang, Zone Pills, File Explorer, Dual-Bar
│       └── src/
│           ├── styles.ts             # StyleSheet tập trung cho toàn bộ Mobile UI
│           ├── components/           # OnboardingFlow, UiPrimitives, ZonesModal, SettingsModal, FileModals
│           ├── services/
│           │   ├── android-sync-engine.ts    # Chu kỳ đồng bộ 2 chiều LAN/Drive & Dual-Bar
│           │   ├── mobile-background-sync.ts # Đồng bộ ngầm định kỳ Android (expo-background-task)
│           │   ├── mobile-drive-api.ts       # Client Google Drive REST/Multipart & Telegram
│           │   └── mobile-zones-service.ts   # Quản lý Zone, quorum xóa, LAN probe & Safety resolve
│           └── storage/
│               ├── mobile-config.ts  # Lưu cấu hình + 1-Tap PKCE + Auto RefreshToken 4G/5G + PC Bridge
│               └── platform-fs.ts    # Adapter SAF (Android) kèm Single-Flight & Mutex chống trùng thư mục
```

---

## 5. Kế Hoạch Kiểm Thử (Verification Plan)

1. **Unit & Integration Test tự động**:
   - Kiểm thử bộ đọc/ghi `list-file.md` (`list-file-codec.test.ts`): đảm bảo xuất bảng Markdown chuẩn và đọc ngược lại chính xác 100%.
   - Kiểm thử đồng bộ 2 chiều giữa 2 thư mục máy A và máy B thông qua kho lưu trữ trung gian:
     - Máy A thêm/sửa file -> `list-file.md` tự cập nhật -> Máy B đọc `list-file.md` và tự tải đúng file mới về.
     - Máy A xóa file -> `list-file.md` đánh dấu `DELETED` -> Máy B tự xóa file tương ứng.
     - Cả 2 máy cùng sửa 1 file -> Tự động sinh file `.conflict-<tên_máy>` không mất dữ liệu.
     - Đổi thư mục đồng bộ ở cả 2 chế độ (Chỉ đổi đường dẫn & Copy dữ liệu sang thư mục mới).
2. **Kiểm thử Build & Giao diện**:
   - Chạy `pnpm build` và `pnpm test` đảm bảo toàn bộ dự án hoạt động trơn tru.
