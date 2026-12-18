# 🏗️ Kiến Trúc Hệ Thống FolderSync (Android · Linux · Windows)

> **Cập nhật đến**: Phase 6 (Dual-Bar Sync Progress · Multi-Zone Sync · Trạm Trung Chuyển Tự Hủy · Mobile File Manager & Messenger Upload · Lệnh Ngắn `pnpm mobile`)

Tài liệu này mô tả chi tiết kiến trúc tổng thể, cấu trúc bảng chỉ mục **`list-file.md`**, các luồng hoạt động cốt lõi và sơ đồ **Mermaid** của hệ thống **FolderSync**.

---

## 1. Triết Lý Thiết Kế Cốt Lõi

1. **Google Drive chỉ là "Trạm Trung Chuyển Tự Hủy" (Ephemeral Relay) — KHÔNG phải kho lưu trữ đám mây cố định**:
   - Dữ liệu thực sự thuộc về ổ cứng của các thiết bị (**Linux**, **Windows**, **Android**).
   - Google Drive chỉ giữ cố định duy nhất file chỉ mục văn bản **`list-file.md`** (vài KB).
   - Các file vật lý khi được đẩy lên `.FolderSync_Workspace` chỉ nằm tạm trên Google Drive để các máy khác tải về. **Ngay khi tất cả thiết bị đã biết trong mạng (`knownDevices`, tối thiểu $\ge 2$ máy) đều đã tải xong (`syncedDevices`), hệ thống tự động gọi lệnh xóa vĩnh viễn file vật lý đó trên Google Drive (`deleteRemoteFile`) và trả `driveFileId` về `'-'`**.
2. **Tự phục hồi khi có thiết bị mới tham gia (`@NEED_UPLOAD`)**:
   - Nếu một thiết bị thứ 3 tham gia vào mạng sau khi file vật lý trên Google Drive đã bị tự hủy (`driveFileId === '-'`), thiết bị mới sẽ bật cờ `@NEED_UPLOAD` (`requestUpload: true`) trên dòng file đó trong `list-file.md` và bắn thông báo Telegram.
   - Bất kỳ thiết bị cũ nào đang giữ bản file gốc trên ổ cứng sẽ tự động đẩy tạm file đó lên lại Google Drive để máy mới tải về, rồi lại tự hủy tiếp ngay sau khi máy mới nhận xong!
3. **Tự động dọn sạch dòng `DELETED` (Tombstone Garbage Collection)**:
   - Khi 1 máy xóa file, dòng đó trong `list-file.md` chuyển sang trạng thái `DELETED` để báo cho các máy khác xóa theo.
   - Ngay khi tất cả thiết bị trong `knownDevices` ($\ge 2$ máy) đều đã xác nhận xóa xong trên ổ cứng của mình, **dòng `DELETED` đó sẽ bị xóa hẳn khỏi `list-file.md`**, giúp file chỉ mục luôn gọn sạch.

---

## 2. Sơ Đồ Kiến Trúc Tổng Quan Monorepo

```mermaid
flowchart TB
    subgraph Shared["📦 @foldersync/shared (TypeScript Core)"]
        Types["types.ts & sync-ignore.ts\n(ListFileDocument, SyncProgress,\nSHOULD_IGNORE filters)"]
        Codec["list-file-codec.ts & sync-progress.ts\n(parseListFile, diffListFiles,\nSyncProgressTracker Dual-Bar)"]
    end

    subgraph Desktop["💻 @foldersync/desktop-agent (Linux & Windows - Port 8384)"]
        Cfg["ConfigService\n(config.json + Auto-load .env)"]
        Fld["FolderService\n(POINT_ONLY / COPY_EXISTING +\nMERGE_ALL / ISOLATE_BACKUP / CREATE_SUBFOLDER)"]
        Idx["FileIndexer & FolderWatcher\n(Chokidar Multi-Zone + SHA-256 + Anti-Loop Lock)"]
        Coord["SyncCoordinator\n(3-Way Diff + Dual-Bar Byte Progress +\nEphemeral Relay + DELETED Cleanup)"]
        GDrive["GoogleOAuthService & GoogleDriveProvider\n(OAuth2 Loopback + Streaming Upload/Download +\nMobile Bridge API)"]
        Tele["TelegramService\n(1-Click Deep-Link Pairing + /status, /list, /sync)"]
        Srv["Node HTTP Server (node:http) +\nWebSocket (ws /ws)"]
    end

    subgraph WebUI["🌐 @foldersync/web-ui (React 18 + Vite + Tailwind)"]
        Onboard["OnboardingView & FolderBrowserModal"]
        Dash["Dashboard (Dual-Bar Progress) &\nListFileTable (Zone Filter)"]
        Modals["SyncZonesPanel, SettingsModals &\nSyncActivityLog (Live WS)"]
    end

    subgraph Mobile["📱 @foldersync/mobile-app (Android - React Native / Expo SDK 58)"]
        MCfg["mobile-config.ts & platform-fs.ts\n(expo-file-system JSON / Simulator localStorage +\n1-Tap Bridge + 4G/5G Auto RefreshToken)"]
        MEngine["android-sync-engine.ts\n(SAF Recursive Scanner + Dual-Bar Progress +\ncreateDownloadResumable & XHR Upload)"]
        MUI["App.tsx\n(Zone Pills, File Manager, In-App Viewer,\nMessenger Upload & Dual-Bar Progress)"]
    end

    subgraph Cloud["☁️ Hạ Tầng Trung Gian (Zero-Server)"]
        GD["Google Drive API v3\n(.FolderSync_Workspace / list-file.md)"]
        TG["Telegram Bot API\n(Thông báo đẩy & Kích hoạt đồng bộ)"]
    end

    Shared --> Desktop
    Shared --> WebUI
    Shared --> Mobile
    WebUI <-->|"REST API + WebSocket (8384)"| Srv
    Mobile -.->|"Liên kết 1-Chạm lần đầu (/api/auth/mobile-bridge)"| Srv
    GDrive <--> GD
    Tele <--> TG
    MEngine <-->|"Trực tiếp qua 4G/5G/Wi-Fi"| GD
    MEngine <-->|"Trực tiếp qua 4G/5G/Wi-Fi"| TG
```

---

## 3. Cấu Trúc Bảng Chỉ Mục `list-file.md`

File `list-file.md` được lưu cả ở thư mục đồng bộ cục bộ của mỗi máy lẫn trên thư mục `.FolderSync_Workspace` của Google Drive:

```markdown
# 📋 Danh Sách File Đồng Bộ (FolderSync Index)

- **Cập nhật lần cuối**: `2026-11-10T10:00:00.000Z`
- **Thiết bị cập nhật**: `Linux-PC`
- **Phiên bản chỉ mục (Revision)**: `12`
- **Thiết bị tham gia**: `Android-Phone, Linux-PC, Windows-PC`

| Đường dẫn file (`Path`) | Mã băm (`SHA-256`) | Dung lượng (`Bytes`) | Thời gian sửa (`ModifiedAt`) | Trạng thái (`Status`) | Thiết bị (`UpdatedBy`) | Drive ID (`DriveFileId`) | Đã nhận (`SyncedDevices`) |
| :--- | :--- | ---: | :--- | :---: | :--- | :--- | :--- |
| `docs/spec.pdf` | `a1b2c3...` | 14200 | `2026-11-10T09:55:00.000Z` | `ACTIVE` | `Linux-PC` | `-` | `Android-Phone, Linux-PC, Windows-PC` |
| `notes/todo.txt` | `f9e8d7...` | 512 | `2026-11-10T10:00:00.000Z` | `ACTIVE` | `Android-Phone` | `1AbCdEfGhIjKlMnOp` | `Android-Phone` |
```

- **Khi `Drive ID (DriveFileId)` là `1AbCdEfGhIjKlMnOp`**: File đang nằm tạm trên Google Drive vì mới chỉ có `Android-Phone` trong cột `Đã nhận (SyncedDevices)`.
- **Khi `Drive ID (DriveFileId)` là `'-'`**: Cả 3 thiết bị trong `Thiết bị tham gia` đều đã tải xong (`Android-Phone, Linux-PC, Windows-PC`), nên bản tạm trên Google Drive đã được **tự động xóa sạch**.
- **Khi cột `Đã nhận (SyncedDevices)` có hậu tố `@NEED_UPLOAD`**: Một thiết bị mới vừa tham gia chưa có file này trên ổ cứng nên bật cờ yêu cầu một máy cũ đẩy tạm lại lên Google Drive.

---

## 4. Luồng Hoạt Động Chi Tiết (Mermaid Sequence Diagrams)

### 4.1. Luồng "Trạm Trung Chuyển Tự Hủy" (Ephemeral Relay) & Cấp Lại File (`@NEED_UPLOAD`)

```mermaid
sequenceDiagram
    autonumber
    participant A as 💻 Máy A (Linux)
    participant GD as ☁️ Google Drive (.FolderSync_Workspace)
    participant TG as 🤖 Telegram Bot
    participant B as 📱 Máy B (Android)
    participant C as 🖥️ Máy C (Windows - Vào sau)

    Note over A,B: Giai đoạn 1: Máy A thêm file mới -> Máy B tải về -> Tự hủy trên Drive
    A->>A: Phát hiện file mới "report.pdf" (băm SHA-256)
    A->>GD: Upload tạm "report.pdf" (driveFileId = "drv_123")
    A->>GD: Cập nhật list-file.md (Known: A, B | Synced: A)
    A->>TG: Bắn thông báo Rev mới
    TG-->>B: Thông báo có thay đổi
    B->>GD: Đọc list-file.md -> thấy thiếu "report.pdf"
    B->>GD: Tải "report.pdf" (drv_123) về bộ nhớ máy B
    B->>B: Kiểm tra: Synced (A, B) == Known (A, B) (>= 2 máy)
    B->>GD: DELETE file vật lý "drv_123" khỏi Google Drive!
    B->>GD: Cập nhật list-file.md (driveFileId = "-", Synced: A, B)

    Note over A,C: Giai đoạn 2: Máy C mới tham gia sau khi file trên Drive đã tự hủy
    C->>GD: Đọc list-file.md -> thấy "report.pdf" có driveFileId = "-"
    C->>GD: Ghi tên C vào Known (A, B, C) + bật cờ "@NEED_UPLOAD"
    C->>TG: Bắn thông báo yêu cầu cấp lại file
    TG-->>A: Kích hoạt đồng bộ trên Máy A
    A->>GD: Đọc list-file.md -> thấy "@NEED_UPLOAD" & Máy A đang có "report.pdf"
    A->>GD: Upload tạm lại "report.pdf" (driveFileId = "drv_999")
    A->>TG: Báo đã cấp lại file lên trạm trung chuyển
    C->>GD: Tải "report.pdf" (drv_999) về Máy C
    C->>GD: DELETE "drv_999" khỏi Google Drive (vì A, B, C đều đã đủ!)
    C->>GD: Cập nhật list-file.md (driveFileId = "-", Synced: A, B, C)
```

---

### 4.2. Luồng Xóa File & Tự Động Dọn Sạch Dòng `DELETED` Khỏi `list-file.md`

```mermaid
sequenceDiagram
    autonumber
    participant A as 💻 Máy A
    participant GD as ☁️ Google Drive (list-file.md)
    participant B as 📱 Máy B

    A->>A: Người dùng xóa file "old.txt" trên ổ cứng Máy A
    A->>GD: Nếu "old.txt" còn bản tạm trên Drive -> DELETE ngay
    A->>GD: Cập nhật dòng "old.txt" thành Status = DELETED (Synced: A)
    B->>GD: Đồng bộ: đọc list-file.md thấy "old.txt" là DELETED
    B->>B: Xóa "old.txt" khỏi bộ nhớ Máy B
    B->>B: Kiểm tra: Synced (A, B) == Known (A, B) (Tất cả máy đã xóa xong!)
    B->>GD: Xóa hẳn dòng "old.txt" khỏi bảng list-file.md
```

---

### 4.3. Ba Chế Độ Bảo Vệ Khi Chọn Thư Mục Đã Có Sẵn Dữ Liệu

Khi người dùng chọn một thư mục đồng bộ (lần đầu hoặc khi đổi thư mục) mà bên trong đã có sẵn các file cá nhân (`existingFilesCount > 0`), hệ thống hiển thị cảnh báo và cung cấp 3 chiến lược xử lý an toàn trong [`FolderService`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/folder-service.ts):

```mermaid
flowchart LR
    Pick["📂 Người dùng chọn thư mục đích"] --> Check{"Thư mục đã có sẵn file?\n(existingFilesCount > 0)"}
    Check -- "Không (Thư mục trống)" --> Ready["✅ Khởi tạo list-file.md ngay"]
    Check -- "Có file sẵn" --> Modal["⚠️ Hiển thị 3 lựa chọn bảo vệ dữ liệu"]

    Modal --> M1["1️⃣ MERGE_ALL (Gộp chung)\nGiữ nguyên file có sẵn tại chỗ,\nquét SHA-256 và đồng bộ hai chiều\ncùng dữ liệu từ các máy khác"]
    Modal --> M2["2️⃣ ISOLATE_BACKUP (Cô lập an toàn)\nDi chuyển toàn bộ file có sẵn vào\n.unsynced_local_backup/<timestamp>\n(FolderWatcher tự động bỏ qua)"]
    Modal --> M3["3️⃣ CREATE_SUBFOLDER (Tách thư mục con)\nTự động tạo thư mục con trống\n.../FolderSync để đồng bộ riêng,\nkhông đụng chạm file bên ngoài"]
```

---

### 4.4. Luồng Xác Thực OAuth2 & Tự Gia Hạn `refreshToken` Độc Lập Trên 4G/5G (Android)

Để giải quyết triệt để lỗi `400: invalid_request` của Google OAuth đối với `exp://` trên Expo Go và đảm bảo điện thoại hoạt động độc lập 100% khi đi ra ngoài dùng mạng **4G/5G**:

```mermaid
sequenceDiagram
    autonumber
    participant Phone as 📱 Android App (Expo SDK 58)
    participant PC as 💻 Desktop Agent (Port 8384)
    participant Google as 🔐 Google OAuth2 Token Server

    alt Cách 1: Liên kết 1-Chạm với PC (Chỉ cần làm 1 lần duy nhất)
        Phone->>PC: GET /api/auth/mobile-bridge
        PC-->>Phone: Trả về clientId, clientSecret, refreshToken (vĩnh viễn) + Telegram Config
        Phone->>Phone: Lưu refreshToken vào FileSystem (foldersync-mobile-config.json)
    else Cách 2: Đăng nhập độc lập 100% trên 4G/5G (Không cần PC)
        Phone->>Google: Mở trình duyệt lấy Authorization Code
        Phone->>Google: POST /token (đổi Code lấy refreshToken + accessToken)
        Phone->>Phone: Lưu refreshToken vào FileSystem (foldersync-mobile-config.json)
    end

    Note over Phone,Google: Mọi lần đồng bộ về sau trên 4G/5G/Wi-Fi (Hoàn toàn độc lập, không cần PC)
    Phone->>Phone: getValidMobileAccessToken() kiểm tra hạn expiryDate
    opt Khi accessToken hết hạn (sau 1 giờ)
        Phone->>Google: POST https://oauth2.googleapis.com/token (grant_type=refresh_token)
        Google-->>Phone: Cấp accessToken mới + cập nhật expiryDate
    end
```

---

### 4.5. Kiến Trúc Mạng Lưới Nhiều Vùng Đồng Bộ Độc Lập (Multi-Zone Sync Network)

Hệ thống hỗ trợ tạo nhiều **Vùng Đồng Bộ (`SyncZone`)** độc lập. Mỗi vùng có 1 thư mục riêng trên Google Drive (`Zone_<zoneId>`), 1 bảng chỉ mục `list-file.md` riêng và danh sách thành viên (`knownDevices` / `memberDevices`) riêng được quản lý qua `zones-registry.json`. Hỗ trợ **Quản lý vùng** toàn diện: bấm tiêu đề để đổi tên (`POST /api/zones/rename` / `renameAndroidZone`), tìm kiếm & gỡ hàng loạt thiết bị thành viên (`POST /api/zones/remove-devices` / `removeAndroidZoneDevices`) để giải phóng chu trình tự hủy file tạm bị treo, và cơ chế **Xóa vùng đồng thuận `>= 2/3`** (`deleteVotes` / `POST /api/zones/vote-delete` / `voteDeleteAndroidZone` — chỉ xóa trên Drive & cấu hình khi đạt `Math.ceil(memberCount * 2 / 3)` phiếu, khóa không xóa `default-zone`, luôn giữ nguyên dữ liệu cá nhân trên ổ cứng/điện thoại):

```mermaid
flowchart TD
    subgraph GDrive["☁️ Google Drive (.FolderSync_Workspace)"]
        Reg["📄 zones-registry.json\n(Danh bạ các Vùng Sync & Danh sách máy tham gia)"]
        
        subgraph Z1["📁 Zone_work-docs (Vùng Tài liệu Công việc)"]
            L1["📄 list-file.md\n(knownDevices: Linux-PC, Windows-PC)"]
            R1["📦 File tạm trung chuyển\n(Tự xóa ngay khi Linux-PC + Windows-PC tải xong)"]
        end

        subgraph Z2["📁 Zone_mobile-notes (Vùng Ghi chú & Ảnh)"]
            L2["📄 list-file.md\n(knownDevices: Linux-PC, Android-Phone)"]
            R2["📦 File tạm trung chuyển\n(Tự xóa ngay khi Linux-PC + Android-Phone tải xong)"]
        end
    end

    Linux["💻 Máy Linux\n- Tham gia Zone 1 -> ~/WorkDocs\n- Tham gia Zone 2 -> ~/MobileNotes"]
    Win["🖥️ Máy Windows\n- Tham gia Zone 1 -> D:\\WorkDocs\n- (Không tham gia Zone 2)"]
    Phone["📱 Điện thoại Android\n- (Không tham gia Zone 1)\n- Tham gia Zone 2 -> /Documents/Notes"]

    Linux <--> Z1
    Win <--> Z1
    Linux <--> Z2
    Phone <--> Z2
    Linux -.-> Reg
    Win -.-> Reg
    Phone -.-> Reg
```

---

### 4.6. Đồng Bộ Ngầm 2 Chiều Đa Vùng & Liên Kết Telegram 1-Chạm (Zero-ChatID Pairing)

1. **Đồng bộ ngầm 2 chiều độc lập (`startBackgroundSync` + `extraZoneWatchers`)**:
   - **Chiều đẩy tự động (Local -> Cloud)**: [`FolderWatcher`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/folder-watcher.ts) duy trì đồng thời các bộ theo dõi `chokidar` trên **tất cả các Vùng đang tham gia (`joined: true`)**, tự động đẩy thay đổi ngay cả ở các vùng không đang hiển thị trên giao diện.
   - **Chiều kéo & dọn trạm tự động (Cloud -> Local)**: [`SyncCoordinator`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/sync-coordinator.ts) chạy bộ kiểm tra định kỳ `pollRemoteChangesOnce` (mặc định mỗi `15s` qua `SYNC_POLL_INTERVAL_MS`), tự động phát hiện `revision` mới trên `list-file.md`, đáp ứng yêu cầu đẩy lại `@NEED_UPLOAD` và tự hủy file trung chuyển **ngay cả khi người dùng không bật Telegram Bot**.
2. **Liên kết Telegram 1-Chạm (`Deep-Link Pairing`)**:
   - Nạp sẵn `TELEGRAM_BOT_TOKEN` từ `.env` (hoặc dán 1 lần duy nhất).
   - Khi bấm **Liên kết Cá nhân 1-Chạm** (hoặc **Thêm Bot vào Nhóm**), [`TelegramService`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/telegram-service.ts) mở link `https://t.me/<BotUsername>?start=pair_xxxx`. Ngay khi người dùng nhấn **START** trên ứng dụng Telegram, Agent tự động bắt lấy `chatId` + `chatTitle`, kích hoạt thông báo, gửi tin chào mừng và đẩy sự kiện `telegramPaired` qua WebSocket về trình duyệt mà không cần tra cứu thủ công `Chat ID`.

---

### 4.7. Tách Biệt Chỉ Mục Theo Vùng & Trình Quản Lý File Trên Mobile

1. **Tách biệt chỉ mục & an toàn đường dẫn vùng trên PC (`Web UI` & `Desktop Agent`)**:
   - [`FolderService.switchSyncFolder`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/folder-service.ts) hỗ trợ `skipConfigSave` khi khởi tạo/tham gia vùng mới và [`SyncCoordinator`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/sync-coordinator.ts) kiểm tra `assertFolderNotBoundToOtherZone` để các vùng không bao giờ ghi đè `list-file.md` lẫn nhau.
   - `GET /api/index?zoneId=...` và [`ListFileTable`](file:///home/quyhx/Downloads/tmp/91126/packages/web-ui/src/components/ListFileTable.tsx) hiển thị bảng chỉ mục tách riêng theo từng vùng; [`FolderBrowserModal`](file:///home/quyhx/Downloads/tmp/91126/packages/web-ui/src/components/FolderBrowserModal.tsx) render qua `createPortal` kèm tối ưu giới hạn đệ quy `countExistingSyncableFiles`.
2. **Giao diện & Quản lý file trực tiếp trên Mobile ([`App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/App.tsx) & [`platform-fs.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/storage/platform-fs.ts))**:
   - Khóa `APP_FOREGROUND` auto-sync trong lúc mở Android SAF Picker, trình xem file ngoài hoặc thư viện ảnh/file để tránh xung đột ghi đè cấu hình vùng mới hay sync thừa khi quay lại app.
   - Thanh chuyển vùng nhanh 1-chạm (Zone Pills) dùng quét metadata nhanh [`scanPlatformDirectoryFast`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/storage/platform-fs.ts) + [`readAndroidLocalListFast`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/services/android-sync-engine.ts) (không đọc Base64/SHA-256 nặng khi duyệt xem), kết hợp cache RAM theo `zoneId` và `reloadSeqRef` chống race condition khi bấm chuyển vùng liên tục; hỗ trợ format đường dẫn SAF thân thiện, tìm kiếm, Pull-to-Refresh, duyệt thư mục con theo Breadcrumb, In-App Viewer/Editor (xem ảnh, đọc & sửa file `.md`/`.txt`), tạo mới, đổi tên và xóa file trực tiếp; đồng bộ `uriMap` ngay sau `runAndroidSyncNow` và tự đồng bộ lên Cloud sau mọi thao tác file.
   - Mở video/tài liệu bằng app ngoài trên Android qua bản sao cache (`foldersync_open/`, tự dọn sạch trước mỗi lần mở) + `FileSystem.getContentUriAsync` + `IntentLauncher` (`FLAG_GRANT_READ_URI_PERMISSION` + MIME type); đồng thời hỗ trợ nút **Tải lên** chọn Ảnh / Video / Tài liệu kiểu Messenger (`expo-image-picker` & `expo-document-picker`, thu hồi `blob:` URL trên Simulator) tự chép vào vùng sync và đồng bộ ngay.
3. **Đồng bộ trạng thái `SyncedDevices` ACK đa thiết bị**:
   - Cả [`SyncCoordinator`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/sync-coordinator.ts) và [`android-sync-engine.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/services/android-sync-engine.ts) luôn ghi ACK `syncedDevices` lên Google Drive ngay sau khi tải về/xóa local (không tăng `revision`), cache `listFileDriveId` theo từng vùng, và chỉ cập nhật `zones-registry.json` khi `memberDevices` hoặc `listFileDriveId` thực sự thay đổi.

---

### 4.8. Tiến Độ Đồng Bộ 2 Thanh (Dual-Bar Progress: Tổng Chu Kỳ & Byte Từng File)

- **Hợp đồng dùng chung ([`SyncProgressTracker`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/src/sync-progress.ts))**: Mở rộng [`SyncProgress`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/src/types.ts#L226-L246) với nhóm trường **Tiến độ tổng** (`overallCurrent`, `overallTotal`, `overallPercent`, `overallBytesDone`, `overallBytesTotal`) chạy liên tục từ `0% -> 100%` qua mọi pha (tải về, đẩy lên, xóa, xử lý xung đột) và nhóm trường **Chi tiết file hiện tại** (`fileBytesDone`, `fileBytesTotal`, `filePercent`). Hỗ trợ throttle `~120ms` để tránh làm nghẽn WebSocket và React render.
- **Desktop ([`GoogleDriveProvider`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/google-drive-service.ts) + [`SyncCoordinator`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/sync-coordinator.ts))**: Upload multipart bằng `ReadableStream` từng chunk `64 KB` kèm `Content-Length`, và download theo stream `res.body.getReader()` ghi trực tiếp xuống file handle để cập nhật byte thực tế.
- **Mobile ([`platform-fs.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/storage/platform-fs.ts) + [`android-sync-engine.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/services/android-sync-engine.ts))**: Tải về bằng `FileSystem.createDownloadResumable` trên Android và đẩy lên bằng `FileSystem.createUploadTask` (LAN) / `XMLHttpRequest.upload.onprogress` (Drive) quy đổi về dung lượng file gốc.
- **Hiển thị UI ([`web-ui/src/App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/web-ui/src/App.tsx) & [`mobile-app/App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/App.tsx))**: Khi đồng bộ từ 2 file trở lên (`overallTotal > 1`), hiển thị song song **Thanh 1 (Tiến độ tổng: số file & tổng dung lượng)** và **Thanh 2 (File đang xử lý: đường dẫn & byte đang truyền)**; khi chỉ có 1 file thì hiển thị gọn 1 thanh chi tiết theo byte.

---

### 4.9. Lớp Bảo Vệ Dữ Liệu Cục Bộ (Safety Guards: Mất Thư Mục Gốc & Chặn Xóa Hàng Loạt)

- **Nhận diện xóa chính xác kể cả khi mất `list-file.md` ([`list-file-codec.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/src/list-file-codec.ts))**: `diffListFiles` dùng `baselineHashes` lưu tách biệt khỏi thư mục sync để phân biệt file mới chưa từng có trên máy với file cũ vừa bị xóa cục bộ, tránh tình trạng `Ctrl+A -> Delete` toàn bộ thư mục rồi copy file mới bị tự động tải ngược file cũ về trộn lẫn.
- **Bảo vệ mất thư mục gốc (`MISSING_LOCAL_FOLDER`)**: Trên cả Desktop ([`FileIndexer`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/file-indexer.ts), [`FolderWatcher`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/folder-watcher.ts)) và Mobile ([`platform-fs.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/storage/platform-fs.ts)), nếu vùng đã có lịch sử đồng bộ mà thư mục gốc biến mất/mất quyền SAF thì **không tự `mkdir`**, tạm dừng vùng và gắn lại `chokidar` (`reattachZoneWatcher`) khi người dùng chọn **`Tạo lại & Khôi phục`**, **`Chọn lại thư mục`**, hoặc **`Rời vùng`**.
- **Chặn xóa hàng loạt (`MASS_DELETE_GUARD`)**: [`evaluateMassDeleteGuard`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/src/sync-safety.ts) tạm dừng vùng ngay trước khi ghi lên Drive khi phát hiện xóa toàn bộ (`>= 3` file) hoặc `>= 80%` (`>= 5` file) — bao gồm trường hợp xóa hết rồi copy loạt file mới vào — để người dùng chọn rõ **`Khôi phục file cũ & Giữ file mới`** (`RESTORE_MISSING_KEEP_NEW`) hay **`Xác nhận thay thế / Đồng bộ xóa`** (`CONFIRM_REPLACE_DELETE`) qua `POST /api/zones/resolve-safety` / `resolveAndroidZoneSafetyAlert`.

---

## 5. Danh Mục Các Package & File Quan Trọng

| Package | File chính | Vai trò |
| :--- | :--- | :--- |
| **`@foldersync/shared`** | [`packages/shared/src/types.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/src/types.ts) | Định nghĩa toàn bộ kiểu dữ liệu dùng chung (`ListFileDocument`, `FileIndexEntry`, `SyncProgress`, `ZoneSafetyAlert`, `ExistingDataStrategy`, `SwitchFolderMode`). |
| **`@foldersync/shared`** | [`packages/shared/src/list-file-codec.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/src/list-file-codec.ts) | Bộ giải mã/mã hóa bảng Markdown `list-file.md` và thuật toán so khớp 3 chiều `diffListFiles`. |
| **`@foldersync/shared`** | [`packages/shared/src/sync-ignore.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/src/sync-ignore.ts) | Hằng số và bộ lọc dùng chung toàn monorepo cho thư mục tạm (`.sync_tmp`, `.unsynced_local_backup`), file hệ thống và file khóa tạm. |
| **`@foldersync/shared`** | [`packages/shared/src/sync-progress.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/src/sync-progress.ts) | `SyncProgressTracker` và `formatSyncBytes` điều phối tiến độ tổng và tiến độ byte từng file (Dual-Bar Progress). |
| **`@foldersync/shared`** | [`packages/shared/src/sync-safety.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/src/sync-safety.ts) | Ngưỡng và hàm đánh giá `evaluateMassDeleteGuard`, tạo thông điệp cảnh báo `MISSING_LOCAL_FOLDER` & `MASS_DELETE_GUARD`. |
| **`@foldersync/shared`** | [`packages/shared/src/sync-protocol.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/src/sync-protocol.ts) | Hàm thuần giao thức dùng chung giữa Desktop & Mobile (`runWithConcurrency`, `reconcileLocalDeviceAcks`, `planEphemeralRelayCleanup`, `orderLanPeersForFile`, `mergeRemoteZonesIntoLocal`, `formatLowDiskTelegramAlert`). |
| **`@foldersync/desktop-agent`** | [`packages/desktop-agent/src/services/config-service.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/config-service.ts) | Quản lý `config.json` trên PC và tự động nạp biến môi trường từ `.env`. |
| **`@foldersync/desktop-agent`** | [`packages/desktop-agent/src/services/folder-service.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/folder-service.ts) | Chọn/đổi thư mục đồng bộ (`POINT_ONLY` / `COPY_EXISTING`) và 3 chế độ bảo vệ thư mục có sẵn dữ liệu. |
| **`@foldersync/desktop-agent`** | [`packages/desktop-agent/src/services/sync-coordinator.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/sync-coordinator.ts) | Bộ điều phối đồng bộ trung tâm trên PC: tải/đẩy file, theo dõi tiến độ 2 thanh, tự hủy file tạm trên Drive, tự xóa dòng `DELETED`. |
| **`@foldersync/desktop-agent`** | [`packages/desktop-agent/src/server.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/server.ts) | Node HTTP REST API (`node:http`) + WebSocket (`ws` tại `/ws`) + `/api/auth/mobile-bridge` + phục vụ tĩnh Web UI tại cổng `8384`. |
| **`@foldersync/web-ui`** | [`packages/web-ui/src/App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/web-ui/src/App.tsx) | Giao diện quản trị trên trình duyệt cho Linux & Windows (hỗ trợ Dual-Bar Progress & Multi-Zone). |
| **`@foldersync/mobile-app`** | [`packages/mobile-app/src/services/android-sync-engine.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/services/android-sync-engine.ts) | Lõi đồng bộ trên Android sử dụng SAF (quét đệ quy thư mục con), `SHA-256`, tiến độ byte native/`createDownloadResumable`, kết hợp `mobile-drive-api.ts` & `mobile-zones-service.ts`. |
| **`@foldersync/mobile-app`** | [`packages/mobile-app/src/components/`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/components) | Tập hợp UI component mô-đun (`UiPrimitives.tsx`, `ZonesModal.tsx`, `SettingsModal.tsx`, `FileModals.tsx`) tách khỏi `App.tsx`. |
| **`@foldersync/mobile-app`** | [`packages/mobile-app/src/storage/mobile-config.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/storage/mobile-config.ts) | Lưu trữ cấu hình Android (qua `platform-fs.ts`), liên kết 1-chạm với PC và tự động làm mới `accessToken` trên 4G/5G. |

---

## 5. Truyền Tải Trực Tiếp Qua Mạng LAN (`LAN Direct Transfer`) & Đồng Bộ Nền Mobile

### 5.1. Phát hiện cùng mạng & Truyền file LAN HTTP (`Task 6.13`)
- **Zero-Config Discovery (tương thích Expo Go, không cần mDNS/UDP)**:
  - `zones-registry.json` bổ sung `lanAuthSecret` (khóa ngẫu nhiên 32-byte dùng chung trong cùng tài khoản Google) và `lanPeers` (`deviceName`, `endpoints`, `zoneIds`, `updatedAt`).
  - Desktop Agent thu thập IPv4 LAN qua `os.networkInterfaces()` (`lan-transfer-service.ts`), công bố lên `zones-registry.json` và chia sẻ `lanAuthSecret` qua `/api/auth/mobile-bridge`.
  - Trước pha truyền file, thiết bị probe song song `GET /api/lan/ping` (kèm header `x-foldersync-lan-token`, timeout `700ms`).
- **3 chế độ kênh truyền tải (`TransferModePreference`)**:
  - `AUTO` (Mặc định): Ưu tiên tải/đẩy qua `GET/POST /api/lan/file`; nếu toàn bộ thành viên trong vùng đã nhận qua LAN thì bỏ qua bước đẩy file lên Google Drive (`driveFileId = '-'`). Nếu máy nhận đang offline hoặc khác mạng, tự động rơi về Google Drive.
  - `LAN_ONLY`: Chỉ truyền nội bộ qua mạng LAN, tuyệt đối không đẩy dữ liệu lên Google Drive.
  - `CLOUD_ONLY`: Bỏ qua LAN Direct, luôn trung chuyển qua Google Drive.

```mermaid
flowchart TD
    Start["Bắt đầu truyền file (AUTO / LAN_ONLY / CLOUD_ONLY)"] --> Mode{Chế độ?}
    Mode -- CLOUD_ONLY --> Cloud["☁️ Truyền qua Google Drive Relay"]
    Mode -- AUTO / LAN_ONLY --> Probe["🔍 Probe song song /api/lan/ping (700ms)"]
    Probe --> Found{Thấy máy cùng LAN?}
    Found -- Có --> LanTx["⚡ Stream trực tiếp GET/POST /api/lan/file"]
    LanTx --> AllGot{Tất cả máy trong vùng đã nhận?}
    AllGot -- Có --> DoneLan["✅ Hoàn tất qua LAN (0 byte lên Drive)"]
    AllGot -- Chưa / Lỗi --> Fallback{Chế độ là AUTO?}
    Found -- Không --> Fallback
    Fallback -- Có (AUTO) --> Cloud
    Fallback -- Không (LAN_ONLY) --> SkipWait["⏸️ Chờ thiết bị cùng mạng LAN"]
```

- **Kiểm soát xung đột, an toàn & bảo mật LAN (`Task 6.15` & `Task 6.16`)**:
  - `POST /api/lan/file` yêu cầu header `x-base-sha256` (nếu có baseline trước đó) và trả về `409 Conflict` khi bản cục bộ tại máy nhận cũng đã bị sửa khác baseline, buộc máy gửi fallback qua Google Drive để sinh bản `.conflict-*` an toàn.
  - Chặn nhận/gửi `list-file.md`, đường dẫn bị ignore (`.sync_tmp/...`) qua LAN (`400`), và từ chối ghi (`409`) khi vùng nhận đang tạm dừng vì `MISSING_LOCAL_FOLDER` / `MASS_DELETE_GUARD`.
  - **Bảo vệ đầy bộ nhớ (`LOW_DISK_SPACE`, `Task 6.16`)**: Trước khi tải file từ LAN/Drive hoặc nhận `POST /api/lan/file`, cả Desktop Agent (`fs.statfs`, đệm an toàn `100 MiB`) và Mobile (`FileSystem.getFreeDiskStorageAsync`, đệm `2x + 100 MiB`) kiểm tra dung lượng trống; nếu thiếu chỗ hoặc gặp `ENOSPC`, máy chỉ tạm dừng chiều **tải về** cho riêng vùng đó (trả HTTP **`507 Insufficient Storage`** cho peer LAN, vẫn giữ nguyên các máy khác và vẫn cho phép xóa/đẩy file cục bộ), chạy xóa trước tải sau, dọn sạch file `.tmp`, gửi 1 cảnh báo Telegram duy nhất, nhận diện lỗi `storageQuotaExceeded` của Drive, và **tự động tiếp tục đồng bộ (Auto-Resume)** ngay khi giải phóng đủ bộ nhớ.
  - Giới hạn CORS chỉ cho phép origin loopback (`localhost`/`127.0.0.1`/`[::1]`), và bảo vệ endpoint `/api/auth/mobile-bridge` từ LAN bằng mã PIN 6 số dùng 1 lần (hết hạn sau 5 phút).

### 5.2. Đồng bộ nền không khóa thao tác trên Mobile (`Task 6.14` & `Task 6.15`)
- Tách `pullRefreshing` khỏi `syncing` trên `FlatList` để loại bỏ vòng tròn xoay che màn hình trong suốt quá trình đồng bộ.
- `scanAndroidLocalFolder` dùng **Metadata Fast-Path** (`scanPlatformDirectoryFast(..., { includeStat: true })` kết hợp `localFileStatCache` lưu vào `mobile-config.json`) để bỏ qua đọc/băm lại các file không đổi `size` & `modifiedAt`, giữ nguyên entry `prev` khi gặp lỗi đọc SAF thay vì phát tombstone xóa nhầm, kết hợp `getBase64ByteLength()` O(1) và `yieldToUi()` giữa các file.
- Dùng `DocumentPicker` + `resolveUniqueUploadPath` để giữ nguyên tên file gốc khi tải lên từ Mobile (chỉ thêm `_YYYYMMDD-HHmmss` nếu trùng tên), tự động làm mới danh sách thành viên vùng (`memberDevices`), và chặn mở file chưa tải về máy cục bộ bằng thông báo `☁️ Chờ tải`.
- Mở khóa toàn bộ nút thao tác (`📤 Tải lên`, `+ Tạo file`, tìm kiếm, mở/sửa file, chuyển vùng, cài đặt) trong lúc đồng bộ nền; sử dụng `pendingSyncReasonRef` xếp hàng chạy bù và khóa `syncingZoneId` để chuyển vùng giữa chừng không bị ghi đè danh sách hiển thị.
