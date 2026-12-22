# 🔄 FolderSync — Đồng Bộ Thư Mục Đa Nền Tảng Qua Trạm Trung Chuyển Tự Hủy (Android · Linux · Windows)

Ứng dụng đồng bộ một thư mục tùy chọn giữa nhiều thiết bị (**Android**, **Linux**, **Windows**) thông qua bảng chỉ mục **`list-file.md`** + **Google Drive Ephemeral Relay (Trạm trung chuyển tự hủy)** + **Telegram Bot Trigger** (không cần thiết lập mạng LAN cố định, mở port hay dựng server riêng).

> 📖 **Tài liệu Kiến trúc & Sơ đồ Mermaid chi tiết**: Xem tại [`docs/system-architecture.md`](./docs/system-architecture.md)

---

## ✨ Tính Năng Cốt Lõi

1. **Chọn & Đổi thư mục đồng bộ linh hoạt + Bảo vệ dữ liệu có sẵn**:
   - Lần đầu mở ứng dụng yêu cầu chọn thư mục đồng bộ trên máy (`isFirstRun: true`).
   - Đổi sang đường dẫn khác bất kỳ lúc nào với **2 lựa chọn chuyển đổi**:
     - `POINT_ONLY`: Chỉ trỏ sang thư mục mới và đồng bộ lại theo `list-file.md`.
     - `COPY_EXISTING`: Tự động copy toàn bộ dữ liệu từ thư mục cũ sang thư mục mới.
   - Khi chọn vào thư mục **đã có sẵn file cá nhân** (`existingFilesCount > 0`), hệ thống cảnh báo và cho phép chọn **3 chế độ bảo vệ**:
     - `MERGE_ALL`: Gộp chung toàn bộ file có sẵn vào mạng đồng bộ.
     - `ISOLATE_BACKUP`: Cô lập toàn bộ file có sẵn vào `.unsynced_local_backup/<timestamp>` để tránh đẩy nhầm lên các máy khác.
     - `CREATE_SUBFOLDER`: Tự động tạo thư mục con trống `FolderSync` bên trong để đồng bộ riêng biệt.

2. **Google Drive làm "Trạm Trung Chuyển Tự Hủy" (Ephemeral Relay)**:
   - Không biến Google Drive thành kho lưu trữ đám mây tốn dung lượng: Google Drive chỉ giữ cố định file chỉ mục văn bản **`list-file.md`**.
   - Ngay khi tất cả thiết bị đã biết trong mạng (`knownDevices`, $\ge 2$ máy) đều đã tải file vật lý về ổ cứng (`syncedDevices`), hệ thống **tự động xóa vĩnh viễn file vật lý đó trên Google Drive** (`driveFileId = '-'`).
   - Nếu có máy mới tham gia vào sau, máy mới tự bật cờ `@NEED_UPLOAD` trong `list-file.md` để một máy cũ đẩy tạm lại file lên Drive rồi lại tự hủy sau khi tải xong.

3. **Tự động dọn sạch dòng `DELETED`, thùng rác `.sync_trash/` & Chống xung đột (`.conflict-<device>`)**:
   - Khi 1 máy xóa file, dòng file trong `list-file.md` chuyển thành `DELETED` để các máy khác xóa theo (chỉ lan truyền xóa khi `baseHash` khớp chặt, tránh tombstone cũ xóa nhầm file mới khôi phục). Ngay khi tất cả máy trong `knownDevices` đã xóa xong, **dòng `DELETED` tự động được xóa hẳn khỏi `list-file.md`**.
   - Trên PC, các file bị xóa từ xa (`DELETE_LOCAL`) được đưa vào thùng rác an toàn `.sync_trash/<YYYY-MM-DD>/` (tự dọn sau 7 ngày, bỏ qua khi ổ sắp đầy).
   - Tải file qua `.sync_tmp` kèm khóa `Anti-Loop` chống lặp vô tận; tự động tách bản lưu `<tên_file>.conflict-<tên_máy>` khi 2 máy cùng sửa 1 file lúc offline.

4. **Truyền tải LAN Direct & Bảo vệ dung lượng / dữ liệu (`Safety Guards`)**:
   - Hỗ trợ tự dò máy cùng mạng nội bộ để truyền file trực tiếp tốc độ cao qua LAN HTTP (`AUTO` ưu tiên LAN rồi fallback Drive, `LAN_ONLY`, `CLOUD_ONLY`) kèm kiểm tra xung đột `409 Conflict`.
   - Khóa bảo vệ khi mất thư mục gốc (`MISSING_LOCAL_FOLDER`), chặn xóa hàng loạt (`MASS_DELETE_GUARD`) và bảo vệ đầy bộ nhớ (`LOW_DISK_SPACE` + tự động tiếp tục khi giải phóng dung lượng).

5. **Mạng lưới Đa Vùng Đồng Bộ & Ứng dụng Android APK Độc Lập (Expo SDK 58)**:
   - Mỗi vùng có thư mục đồng bộ, bảng chỉ mục `list-file.md` (`Zone_<zoneId>`) và danh sách thành viên (`knownDevices`) độc lập, quản lý qua `zones-registry.json`.
   - Hỗ trợ **Đăng nhập Google 1-Chạm chuẩn Android Native PKCE** (`com.foldersync.app:/oauth2redirect`), **Liên kết 1-Chạm với PC** qua mã PIN 6 số (`/api/auth/mobile-bridge`) và tự gia hạn `accessToken` trên 4G/5G.
   - **Onboarding 2 bước bắt buộc** (Đăng nhập Google → Chọn vùng & thư mục SAF kèm cảnh báo bảo vệ dữ liệu sẵn có), đồng bộ ngầm định kỳ bật/tắt (`expo-background-task`), cuộn toàn trang, nút nổi điều hướng + đồng bộ nhanh, **Material Vector Icons** và menu popup ngữ cảnh.
   - Quét đệ quy SAF giữ nguyên cây thư mục (chống trùng thư mục bằng single-flight/mutex), In-App Viewer/Editor, mở file bằng app ngoài (`FileProvider`), và nút **`Tải lên`** chọn Ảnh / Video / Tài liệu.

6. **Thanh Tiến Độ 2 Tầng (Dual-Bar Progress) & Thông Báo Telegram 1-Chạm**:
   - Khi đồng bộ nhiều file, UI cả PC và Android hiển thị đồng thời **Thanh Tiến Độ Tổng** (số file + tổng dung lượng xuyên suốt mọi pha) và **Thanh File Đang Xử Lý** (cập nhật byte thực tế theo thời gian thực).
   - Tự nạp `TELEGRAM_BOT_TOKEN` từ `.env`, ghép đôi **Liên kết 1-Chạm** qua Deep-Link (`t.me/<bot>?start=pair_xxxx`), gom thông báo tách riêng theo từng vùng (`pendingByZone`) và hỗ trợ lệnh `/status`, `/list`, `/sync`.

---

## ⚙️ Cấu Hình Biến Môi Trường (`.env`)

Sao chép file `.env.example` thành `.env` ở thư mục gốc của dự án để `desktop-agent` và Mobile App tự động nạp thông tin Google OAuth2 / Telegram:

```bash
cp .env.example .env
```

Nội dung `.env` (dành cho Desktop Agent; bản **Android APK** đăng nhập 1-chạm sử dụng `expo.extra.googleAndroidClientId` công khai trong [`packages/mobile-app/app.json`](./packages/mobile-app/app.json), không cần `client_secret` — hai biến `EXPO_PUBLIC_GOOGLE_CLIENT_ID/SECRET` bên dưới chỉ dùng làm dự phòng nếu cần):
```env
PORT=8384
GOOGLE_CLIENT_ID=<client-id-của-bạn>.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=<client-secret-của-bạn>
EXPO_PUBLIC_GOOGLE_CLIENT_ID=<client-id-của-bạn>.apps.googleusercontent.com
EXPO_PUBLIC_GOOGLE_CLIENT_SECRET=<client-secret-của-bạn>
TELEGRAM_BOT_TOKEN=<tùy-chọn-token-bot-telegram>
SYNC_POLL_INTERVAL_MS=15000
```

---

## 🚀 Hướng Dẫn Khởi Chạy

### 1. Cài đặt & Build toàn bộ Monorepo
```bash
pnpm install
pnpm build
```

### 2. Chạy trên Linux & Windows (Desktop Agent + Web Dashboard)
```bash
pnpm start
# Hoặc chạy chế độ dev tự động reload: pnpm dev
# Hoặc: pnpm --filter @foldersync/desktop-agent start
```
Sau đó mở trình duyệt truy cập: **`http://localhost:8384`**

### 3. Debug Đa Thiết Bị PC Trực Tiếp Trên Máy Dev
- **Chạy thêm Node PC thứ 2 độc lập ngay trên cùng máy (tự kế thừa sẵn khóa Google OAuth)**:
  ```bash
  pnpm dev:node2
  ```
  Mở **`http://localhost:8385`** để kiểm thử đồng bộ song song 2 thiết bị / đa vùng ngay trên 1 màn hình.

### 4. Chạy trên Điện Thoại Android Thật (React Native / Expo SDK 58)
Chạy trực tiếp từ thư mục gốc bằng lệnh ngắn:
```bash
pnpm mobile
```
*(Lệnh này gọi trực tiếp `expo start --lan` từ CLI cục bộ của `packages/mobile-app` — không cần gõ `npx --yes expo@...` dài dòng).*
Mở ứng dụng **Expo Go (SDK 58)** trên điện thoại Android để quét mã QR (hoặc nhập URL `exp://<IP-LAN>:8081`).

### 5. Triển khai Production (Chạy nền PC & Build Android APK)
- **Linux (`systemd --user`)**: `pnpm service:install:linux` (gỡ: `pnpm service:uninstall:linux`)
- **Windows (Scheduled Task)**: `powershell -ExecutionPolicy Bypass -File scripts/install-windows-startup.ps1`
- **Build Android APK (tự động nâng `version` & `versionCode`)**:
  ```bash
  npx eas-cli login
  pnpm --filter @foldersync/mobile-app run build:apk
  ```
  *(Kiểm tra export bundle Android trước khi build: `pnpm mobile:export:android`. Xem chi tiết tại [`docs/production-deployment.md`](./docs/production-deployment.md)).*

### 6. Chạy bộ kiểm thử tự động (Unit & Multi-Device Integration Tests)
```bash
pnpm test
```

---

## 📚 Danh Mục Tài Liệu Trong `docs/`

- [`docs/system-architecture.md`](./docs/system-architecture.md) — **Kiến trúc hệ thống & Sơ đồ Mermaid chi tiết (Phase 1 -> Phase 7)**.
- [`docs/production-deployment.md`](./docs/production-deployment.md) — **Hướng dẫn triển khai Production (Autostart Linux/Windows, Android OAuth & Build APK)**.
- [`docs/task.md`](./docs/task.md) — Bảng theo dõi tiến độ từng Task.
- [`docs/implementation_plan.md`](./docs/implementation_plan.md) — Kế hoạch triển khai & cấu trúc monorepo.
- [`docs/phase-2-setup-and-config.md`](./docs/phase-2-setup-and-config.md) — Chi tiết Giai đoạn 2 (`ConfigService`, `FolderService`).
- [`docs/phase-3-watcher-and-list-file.md`](./docs/phase-3-watcher-and-list-file.md) — Chi tiết Giai đoạn 3 (`FileIndexer`, `FolderWatcher`, `list-file.md`).
- [`docs/phase-4-gdrive-and-telegram-sync.md`](./docs/phase-4-gdrive-and-telegram-sync.md) — Chi tiết Giai đoạn 4 (`GoogleDriveProvider`, `TelegramService`, `SyncCoordinator`).
- [`docs/phase-5-ui-web-and-mobile.md`](./docs/phase-5-ui-web-and-mobile.md) — Chi tiết Phase 5 (`@foldersync/web-ui`, `@foldersync/mobile-app`, Ephemeral Relay, 4G/5G Auth).
- [`docs/phase-6-progress-and-dx.md`](./docs/phase-6-progress-and-dx.md) — Chi tiết Phase 6 (Tiến độ 2 thanh tổng & file, LAN Direct, Safety Guards, lệnh ngắn `pnpm mobile`).
- [`docs/phase-7-mobile-optimization.md`](./docs/phase-7-mobile-optimization.md) — **Chi tiết Phase 7 (Tối ưu Mobile, Android APK & 1-Tap PKCE, Background Sync, Onboarding 2 bước, `.sync_trash` & vá Tombstone)**.
