# Chi Tiết Phase 6: Tiến Độ Đồng Bộ 2 Thanh (Dual-Bar Progress), Lệnh Ngắn Mobile Expo & Đồng Bộ Tài Liệu

> **Trạng thái**: ✅ Đã hoàn thành toàn bộ Phase 6 (`Task 6.1` -> `Task 6.17`)
> **Mục tiêu giai đoạn**:
> 1. Bổ sung thanh **Tiến độ tổng** song song với thanh **Chi tiết byte cho file đang xử lý** trên cả Desktop (`@foldersync/desktop-agent` + `@foldersync/web-ui`) và Mobile (`@foldersync/mobile-app` Android thật & Web Simulator).
> 2. Rút gọn lệnh khởi chạy Expo Mobile thật từ thư mục gốc monorepo (`pnpm mobile`) thay cho câu lệnh `npx --yes expo@...` dài dòng trước đây.
> 3. Rà soát & đồng bộ toàn bộ tài liệu (`README.md`, `AGENTS.md`, `docs/system-architecture.md`, `docs/phase-5-ui-web-and-mobile.md`, `docs/implementation_plan.md`) khớp 100% với mã nguồn hiện tại.

---

## 1. Thiết Kế Tiến Độ Đồng Bộ 2 Thanh (`SyncProgress` v2 & `SyncProgressTracker`)

### Vấn đề trước Phase 6
- `SyncProgress` chỉ có `current / total` theo **từng pha riêng lẻ** (download xong nhảy từ `downloadTotal` về `0` khi sang upload), gây cảm giác tiến độ bị reset nếu một chu kỳ có cả tải về và đẩy lên.
- Chưa có tiến độ theo **byte thực tế** khi truyền từng file (nhất là video hoặc file lớn vài chục MB trên mạng 4G/Wi-Fi).

### Giải pháp ở `@foldersync/shared`
- Mở rộng [`SyncProgress`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/src/types.ts#L226-L246) tương thích ngược 100% với UI cũ:
  - Nhóm **Tiến độ tổng**: `overallCurrent`, `overallTotal`, `overallPercent`, `overallBytesDone`, `overallBytesTotal`.
  - Nhóm **File hiện tại**: `fileBytesDone`, `fileBytesTotal`, `filePercent`.
- Xây dựng [`SyncProgressTracker`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/src/sync-progress.ts) + `formatSyncBytes`:
  - Cộng dồn mọi tác vụ của một chu kỳ sync (`conflicts + toDownload + toDeleteLocally + toUpload + reuploadCandidates + toMarkDeletedRemotely`).
  - Duy trì `Map` các file đang truyền song song (`concurrency = 8`), không cho tiến độ giật lùi và tự điều chỉnh nếu `Content-Length` thực tế vượt ước tính ban đầu.
  - Giữ trần ở `99%` cho đến khi file cuối cùng hoàn tất (`completeTask`), chỉ đạt `100%` khi xong toàn bộ.
  - Throttle cập nhật mỗi `120ms` trong suốt quá trình truyền byte (nhưng luôn emit ngay khi bắt đầu/hoàn tất mỗi file) để giữ mượt WebSocket `/ws` và UI React/React Native.

### Truyền tải byte-level trên Desktop & Mobile
- **Desktop ([`GoogleDriveProvider`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/google-drive-service.ts))**:
  - `uploadFile` -> `uploadMultipartBuffer` dùng `ReadableStream` chunk `64 KB` (`duplex: 'half'` + header `Content-Length`) để báo byte đang gửi theo từng chunk.
  - `downloadFile` đọc stream `res.body.getReader()` ghi trực tiếp xuống file handle (`fs.open`) để vừa tiết kiệm RAM vừa cập nhật `loadedBytes / expectedTotal`.
- **Mobile ([`platform-fs.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/storage/platform-fs.ts) & [`android-sync-engine.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/services/android-sync-engine.ts))**:
  - Tải về: dùng `FileSystem.createDownloadResumable` trên Android thật (có callback `totalBytesWritten / totalBytesExpectedToWrite`, kèm stub tương ứng trong [`expo-stubs.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/web-sim/expo-stubs.ts)) và stream `res.body.getReader()` trên Web Simulator.
  - Đẩy lên: dùng `XMLHttpRequest` (`xhr.upload.onprogress`) khi cần báo tiến độ byte và quy đổi từ kích thước payload `base64/multipart` về đúng dung lượng file gốc (`expectedFileBytes`).
- **Quy tắc hiển thị trên UI ([`web-ui/src/App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/web-ui/src/App.tsx) & [`mobile-app/App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/App.tsx))**:
  - Khi `overallTotal > 1`: hiển thị rõ **2 thanh tiến độ** — Thanh 1 (`Tiến độ tổng · X/Y file · dung lượng · %`) và Thanh 2 (file đang xử lý · đường dẫn · byte đã truyền / tổng byte · `%`).
  - Khi `overallTotal === 1`: hiển thị gọn 1 thanh chi tiết byte của file đó để tránh trùng lặp trực quan.

---

## 2. Lệnh Ngắn Khởi Chạy Expo Mobile Từ Root (`pnpm mobile`)

- Thêm script trong root [`package.json`](file:///home/quyhx/Downloads/tmp/91126/package.json):
  - `"mobile": "pnpm --filter @foldersync/mobile-app exec expo start --lan"` — chạy trực tiếp Expo CLI đã cài sẵn trong `packages/mobile-app` với chế độ `--lan`, không cần tải lại qua `npx --yes expo@...`.
  - `"sim:mobile": "pnpm --filter @foldersync/web-ui dev:mobile"` (giữ nguyên `"dev:mobile"` để tương thích ngược).
- Thêm `"start:lan": "expo start --lan"` trong [`packages/mobile-app/package.json`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/package.json).

---

## 3. Rà Soát & Đồng Bộ Tài Liệu Theo Code

- [`docs/system-architecture.md`](file:///home/quyhx/Downloads/tmp/91126/docs/system-architecture.md): Cập nhật server Desktop từ tên nhầm "Fastify" thành `Node HTTP (node:http) + ws`, cập nhật lưu trữ cấu hình Mobile từ `AsyncStorage` thành `FileSystem JSON (foldersync-mobile-config.json) / Web Simulator localStorage`, chuẩn hóa mẫu bảng `list-file.md` tiếng Việt khớp 100% với `list-file-codec.ts`, và bổ sung mục 4.8 về Dual-Bar Progress.
- [`docs/phase-5-ui-web-and-mobile.md`](file:///home/quyhx/Downloads/tmp/91126/docs/phase-5-ui-web-and-mobile.md): Chốt trạng thái Phase 5 đã merge vào `main` và cập nhật phiên bản `expo@~58.0.25`.
- [`docs/implementation_plan.md`](file:///home/quyhx/Downloads/tmp/91126/docs/implementation_plan.md): Loại bỏ tham chiếu cũ tới Capacitor, phản ánh đúng 4 package hiện tại.
- [`README.md`](file:///home/quyhx/Downloads/tmp/91126/README.md) & [`AGENTS.md`](file:///home/quyhx/Downloads/tmp/91126/AGENTS.md): Đồng bộ đủ biến `.env` từ `.env.example`, bổ sung danh sách tính năng mới và cập nhật lệnh ngắn `pnpm mobile` / `pnpm sim:mobile`.

---

## 4. Hỗ Trợ Nút Back Android & Chạm Nền Đóng Modal Trên Mobile App (`Task 6.6`)

- Gắn `onRequestClose` cho toàn bộ 7 `<Modal>` trong [`packages/mobile-app/App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/App.tsx) (Xem/Sửa file, Quản lý vùng, Đổi thư mục, Cài đặt, Menu `⋮`, Tạo file mới, Bảng tải lên kiểu Messenger) để bấm nút/vuốt Back trên Android là đóng modal tự nhiên thay vì bắt buộc bấm `✕`.
- Dùng `BackHandler.addEventListener('hardwareBackPress', ...)` để lùi ra thư mục cha khi đang duyệt thư mục con (`browseMode === 'FOLDER' && currentSubDir`) thay vì thoát thẳng khỏi ứng dụng.
- Hỗ trợ chạm vùng nền tối bên ngoài (`<Pressable style={StyleSheet.absoluteFill} />`) để đóng nhanh các modal xem ảnh, đổi thư mục, menu `⋮` và bottom sheet tải lên (giữ an toàn cho form nhập liệu/trình sửa text).
- Cập nhật [`rn-web-shim.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/web-sim/rn-web-shim.tsx) hỗ trợ phím `Escape` (`onRequestClose`), `Pressable`, `BackHandler` và `StyleSheet.absoluteFill` cho Web Simulator.

---

## 5. Format Đường Dẫn SAF Thân Thiện & Tìm Kiếm / Lọc Vùng Sync (`Task 6.7`)

- Sửa `formatDisplayFolderPath` trong [`packages/mobile-app/App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/App.tsx) hỗ trợ cả `devfs://` (Web Simulator) và áp dụng chung cho dòng đường dẫn bên trong Modal **"🌐 Mạng Lưới Vùng Đồng Bộ"**, đổi từ URI gốc `content://com.android.externalstorage.documents/...` sang dạng thân thiện `Bộ nhớ máy / ...`.
- Bổ sung thanh **tìm kiếm vùng** (theo tên vùng, `zoneId`, mô tả, đường dẫn, thiết bị thành viên) + **3 nút lọc nhanh (`Tất cả` · `Đã tham gia` · `Chưa tham gia`)** và tự động đưa vùng đang chọn/đã tham gia lên đầu trên cả Mobile ([`App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/App.tsx)) lẫn Web Dashboard ([`SyncZonesPanel.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/web-ui/src/components/SyncZonesPanel.tsx)).

---

## 6. Quản Lý & Gỡ Thiết Bị Thành Viên Khỏi Vùng Khi Số Máy Lớn (`Task 6.8`)

- **Backend Desktop ([`SyncCoordinator.removeZoneDevices`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/sync-coordinator.ts) & `POST /api/zones/remove-devices`)** + **Mobile Engine ([`removeAndroidZoneDevices`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/services/android-sync-engine.ts))**:
  - Cho phép gỡ 1 hoặc nhiều thiết bị đã chết/Simulator khỏi `zones-registry.json` (`memberDevices`) và khỏi `knownDevices` + `syncedDevices` trong `list-file.md` của vùng.
  - Tự động kích hoạt ngay bước dọn **Ephemeral Relay Auto-Purge** & **DELETED Tombstone Cleanup**: xóa hẳn các file tạm trên Google Drive và dòng `DELETED` bị treo do chờ thiết bị không còn hoạt động.
  - Đồng thời sửa `leaveAndroidZone` tự gỡ tên thiết bị khỏi Cloud (`zones-registry.json` & `list-file.md`) khi rời vùng trên điện thoại tương đồng với PC.
- **UI hỗ trợ số lượng thành viên lớn ([`SyncZonesPanel.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/web-ui/src/components/SyncZonesPanel.tsx) & [`packages/mobile-app/App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/App.tsx))**:
  - Thẻ vùng chỉ hiển thị tóm tắt tối đa 3 thiết bị đầu (`+N khác`) tránh vỡ layout.
  - Nút **`Quản lý`** mở giao diện chuyên biệt cho từng vùng (Modal Portal trên Web / sub-view trong Modal Vùng trên Mobile) hỗ trợ tìm kiếm theo tên máy, ghim `"Máy này"` lên đầu, **chọn nhiều thiết bị / chọn tất cả theo từ khóa lọc** và **gỡ hàng loạt trong 1 thao tác**.

---

## 7. Khắc Phục Lag & Race Condition Khi Chuyển Vùng Liên Tục Trên Mobile (`Task 6.9`)

- **Nguyên nhân trước đây**: Mỗi lần bấm đổi vùng, `reloadLocalState` gọi `scanAndroidLocalFolder` đọc toàn bộ file sang Base64 + tính `SHA-256` trên JS thread, và không hủy lượt quét cũ khi bấm liên tiếp.
- **Giải pháp ([`platform-fs.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/storage/platform-fs.ts), [`vite.mobile.config.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/web-ui/vite.mobile.config.ts), [`android-sync-engine.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/services/android-sync-engine.ts), [`packages/mobile-app/App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/App.tsx))**:
  - Bổ sung [`scanPlatformDirectoryFast`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/storage/platform-fs.ts) (route `/__mobile_dev_fs/list` trên Web Simulator) + [`readAndroidLocalListFast`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/services/android-sync-engine.ts) chỉ quét cấu trúc URI và đọc duy nhất file text `list-file.md` khi duyệt xem/chuyển vùng (giữ nguyên full Base64/SHA-256 chỉ chạy khi thực sự Đồng bộ).
  - Bổ sung RAM cache `zoneViewCacheRef` theo `zoneId` (hiển thị danh sách tức thì `0ms`), cơ chế optimistic switch (`handleSwitchActiveZone`), và `reloadSeqRef` latest-wins hủy kết quả của các lượt quét cũ khi người dùng bấm chuyển vùng liên tục.

---

## 8. Card Vùng 2 Nút, Đổi Tên Vùng & Xóa Vùng Theo Đồng Thuận `>= 2/3` (`Task 6.10`)

- **Cấu trúc đồng thuận tại `@foldersync/shared` ([`types.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/src/types.ts), [`list-file-codec.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/src/list-file-codec.ts))**:
  - Thêm `deleteVotes?: string[]` vào `SyncZoneMetadata` & `LocalZoneBinding`, kèm [`computeZoneDeleteQuorum`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/src/list-file-codec.ts) tính ngưỡng `Math.ceil((memberCount * 2) / 3)` (tự loại bỏ phiếu không còn nằm trong `memberDevices`).
- **Backend & Engine ([`SyncCoordinator`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/sync-coordinator.ts), [`server.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/server.ts), [`android-sync-engine.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/services/android-sync-engine.ts))**:
  - `POST /api/zones/rename` / `renameAndroidZone`: đổi `zoneName` trên `zones-registry.json` & cấu hình cục bộ mà giữ nguyên `zoneId` và `driveFolderId`.
  - `POST /api/zones/vote-delete` / `voteDeleteAndroidZone`: bỏ phiếu/rút phiếu xóa vùng; khóa không cho xóa `default-zone`; khi đủ `>= 2/3` thành viên (hoặc khi gỡ/rời bớt thành viên làm tỷ lệ phiếu đạt `>= 2/3`), xóa thư mục `Zone_<zoneId>` trên Drive + xóa khỏi `zones-registry.json` và **giữ nguyên toàn bộ file dữ liệu cá nhân trên ổ cứng/điện thoại**. Các máy khác tự gỡ vùng đã xóa khi gọi `discoverZones` / `discoverAndroidZones`.
- **Giao diện đồng nhất trên Mobile & Web ([`SyncZonesPanel.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/web-ui/src/components/SyncZonesPanel.tsx), [`packages/mobile-app/App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/App.tsx))**:
  - Mỗi card vùng thu gọn còn đúng **2 nút**: **`Xem vùng`** *(hoặc `Đang xem` / `Tham gia vùng`)* và **`Quản lý`** *(rút gọn để không bị xuống dòng trên màn hình nhỏ)*.
  - Màn hình **`Quản lý vùng`**: bấm trực tiếp vào **Tên vùng** để sửa tên tại chỗ, xem/tìm kiếm/chọn nhiều/gỡ thành viên (nút **`Gỡ`** đỏ từng dòng), cùng 2 nút đáy **`Xóa vùng (X/Y)`** và **`Rời vùng`**.

---

## 9. Lớp Bảo Vệ Mất Thư Mục Gốc, Chống Xóa Hàng Loạt & Rút Gọn Nút Quản Lý (`Task 6.11`)

- **Dùng `baselineHashes` làm trí nhớ chống mất `list-file.md` ([`list-file-codec.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/src/list-file-codec.ts))**:
  - Khi một file cũ biến mất khỏi đĩa kèm theo việc `list-file.md` cục bộ bị xóa (VD: `Ctrl+A -> Delete` toàn bộ nội dung thư mục), `diffListFiles` đối chiếu `baselineHashes` lưu ngoài thư mục sync: nếu bản trên Cloud vẫn khớp hash cũ (`remote.sha256 === baseHash`) thì nhận diện đúng là đã xóa cục bộ (`toMarkDeletedRemotely`) thay vì tự ý tải ngược lại gây trộn lẫn; nếu Cloud đã có sửa đổi mới hơn (`remote.sha256 !== baseHash`) thì ưu tiên tải bản mới để tránh mất dữ liệu.
- **Khóa bảo vệ an toàn ([`sync-safety.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/src/sync-safety.ts), [`SyncCoordinator`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/sync-coordinator.ts), [`android-sync-engine.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/services/android-sync-engine.ts))**:
  - **`MISSING_LOCAL_FOLDER`**: Đối với vùng đã từng đồng bộ (`baselineCount > 0` hoặc `lastSyncedRevision > 0`), nếu thư mục gốc không còn tồn tại hoặc mất quyền Android SAF, hệ thống **tuyệt đối không tự tạo lại thư mục rỗng**, tạm dừng đồng bộ riêng vùng đó và phát cảnh báo cho người dùng chọn: **`Tạo lại & Khôi phục`** / **`Chọn lại thư mục`** / **`Rời vùng`**.
  - **`MASS_DELETE_GUARD`**: Nếu phát hiện xóa sạch toàn bộ file cũ (với vùng có `>= 3` file baseline) hoặc xóa `>= 80%` (với vùng có `>= 5` file baseline) — kể cả trường hợp xóa hết rồi copy loạt file mới vào — hệ thống tạm dừng trước khi ghi lên Drive, hiển thị thông báo kèm 2 lựa chọn: **`Khôi phục file cũ & Giữ file mới`** (`RESTORE_MISSING_KEEP_NEW`) hoặc **`Xác nhận thay thế / Đồng bộ xóa`** (`CONFIRM_REPLACE_DELETE`).
- **Tự phục hồi Watcher (`chokidar`) ([`folder-watcher.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/folder-watcher.ts))**:
  - Lắng nghe `unlinkDir` và kiểm tra tồn tại thư mục trước khi quét; hỗ trợ `reattachZoneWatcher` gắn lại `chokidar` khi thư mục bị xóa rồi tạo lại/chọn lại (hoặc tự phục hồi trong `pollRemoteChangesOnce` khi ổ đĩa gắn lại).
- **UI & API ([`server.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/server.ts), [`web-ui/src/App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/web-ui/src/App.tsx), [`SyncZonesPanel.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/web-ui/src/components/SyncZonesPanel.tsx), [`mobile-app/App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/App.tsx))**:
  - Thêm `POST /api/zones/resolve-safety`, sự kiện WebSocket `safetyAlertChanged`, Banner/Card cảnh báo an toàn trên Web UI & Mobile App, đồng thời rút gọn nút card vùng thành **`Quản lý`** (`numberOfLines={1}`) cho gọn đẹp trên màn hình nhỏ.

---

## 10. Phát Hiện Cùng Mạng & Truyền File Trực Tiếp Qua LAN HTTP (`Task 6.13`)

- **Kiểu dữ liệu & Codec (`@foldersync/shared`)**:
  - Thêm `TransferModePreference` (`'AUTO' | 'LAN_ONLY' | 'CLOUD_ONLY'`), `ActiveTransferTransport` (`'LAN' | 'CLOUD' | 'MIXED' | 'IDLE'`), `LanPeerInfo`, `ReachableLanPeer`, `TransferRuntimeStatus` trong [`types.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/src/types.ts).
  - Mở rộng `ZonesRegistryDocument` (`lanAuthSecret`, `lanPeers`), `AppConfig` / `PublicAppConfig` (`transferMode`, ẩn `lanAuthSecret`), `SyncProgress.transport`, `SyncStatusSnapshot.transfer`, `SyncRunSummary` (`lanFilesCount`, `cloudFilesCount`, `transportUsed`).
- **Desktop Agent ([`lan-transfer-service.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/lan-transfer-service.ts), [`sync-coordinator.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/sync-coordinator.ts), [`server.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/server.ts))**:
  - Cung cấp 3 endpoint LAN xác thực bằng `x-foldersync-lan-token` (`timingSafeTokenEqual`): `GET /api/lan/ping`, `GET /api/lan/file`, `POST /api/lan/file` (stream nguyên tử + kiểm tra SHA-256 + Anti-Loop `withWriteLock`), cùng `POST /api/transfer/probe` và sự kiện WebSocket `transferStatusChanged`.
  - Khi cùng mạng LAN, ưu tiên tải/đẩy trực tiếp qua HTTP nội bộ; nếu tất cả thành viên khác trong vùng đã nhận file qua LAN thì **không đẩy file lên Google Drive** (`driveFileId = '-'`).
- **Mobile & Web UI ([`SettingsModals.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/web-ui/src/components/SettingsModals.tsx), [`web-ui/src/App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/web-ui/src/App.tsx), [`android-sync-engine.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/services/android-sync-engine.ts), [`mobile-app/App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/App.tsx))**:
  - Hiển thị badge kênh đang dùng (`⚡ LAN` / `☁️ Drive`) trên thanh tiêu đề và thanh tiến độ.
  - Bổ sung mục **Kênh Truyền Tải (Mạng LAN / Google Drive)** trong Cài đặt trên cả Web UI lẫn Mobile App với 3 lựa chọn thủ công (`Tự động`, `Chỉ LAN`, `Chỉ Drive`), danh sách thiết bị LAN kèm độ trễ `ms` và nút **Dò lại mạng LAN**.

---

## 11. Đồng Bộ Nền Không Khóa Thao Tác Trên Mobile (`Task 6.14`)

- **Loại bỏ vòng tròn xoay & khóa nút ([`mobile-app/App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/App.tsx))**:
  - Tách `pullRefreshing` riêng khỏi `syncing` trên `FlatList` để chỉ nháy khi người dùng tự kéo làm mới, không phủ spinner trong suốt chu kỳ đồng bộ.
  - Gỡ `syncing` khỏi `disabled` của nút `📤 Tải lên`, thêm `pendingSyncReasonRef` xếp hàng chạy bù và kiểm tra `syncingZoneId` để người dùng có thể cuộn, tìm kiếm, mở/sửa/tải file hoặc chuyển vùng thoải mái ngay cả khi đang đồng bộ nền.
- **Chống lag JS thread ([`platform-fs.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/storage/platform-fs.ts), [`android-sync-engine.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/services/android-sync-engine.ts))**:
  - Nâng cấp `scanAndroidLocalFolder` dùng **Metadata Fast-Path** (`scanPlatformDirectoryFast(..., { includeStat: true })`) bỏ qua đọc Base64 & tính SHA-256 cho file không đổi `size`/`modifiedAt`, dùng `getBase64ByteLength()` O(1) và nhả event loop bằng `yieldToUi()`.

---

## 12. Vá Lỗi Code Review & Trải Nghiệm Thực Tế Mobile (`Task 6.15`)

- **An toàn dữ liệu & Ngăn xung đột LAN ([`server.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/server.ts), [`sync-coordinator.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/sync-coordinator.ts), [`lan-transfer-service.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/lan-transfer-service.ts))**:
  - **C1 (`409 Conflict` khi sửa 2 đầu)**: `POST /api/lan/file` kiểm tra `x-base-sha256` với `baselineHashes` của máy nhận; nếu cả 2 máy cùng sửa sau baseline, server trả `409` để máy gửi fallback lên Google Drive và tạo `.conflict-*` không mất dữ liệu.
  - **C2 (Chặn lặp vô hạn `LAN_ONLY`)**: Loại trừ file `@NEED_UPLOAD` khi không có peer LAN trong `LAN_ONLY` khỏi tính toán tăng `revision` và spam thông báo Telegram.
  - **C3 (Giữ `prev` khi lỗi SAF trên Mobile)**: Nếu đọc file SAF trên Android lỗi, `scanAndroidLocalFolder` giữ nguyên entry `prev` thay vì phát sinh tombstone xóa file trên toàn mạng.
  - **H1-H3 & L5**: Đổi sang idle timeout `15s` cho LAN stream, chặn `POST /api/lan/file` khi vùng đang pause (`MISSING_LOCAL_FOLDER`/`MASS_DELETE_GUARD`), chặn đường dẫn `list-file.md`/ignore, và dọn file tạm `lan_rx_*.tmp` khi ngắt kết nối.
- **Bảo mật & Hiệu năng ([`server.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/server.ts), [`mobile-config.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/storage/mobile-config.ts), [`sync-progress.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/src/sync-progress.ts))**:
  - **S1**: Khóa CORS chỉ cho phép loopback (`localhost`/`127.0.0.1`/`[::1]`) và bảo vệ `/api/auth/mobile-bridge` từ LAN bằng mã PIN 6 số (hiệu lực 5 phút, cấp tại Cài đặt Web UI).
  - **M1-M7 & L1**: Cache probe LAN 20s (chỉ cache khi thấy peer), serialize ghi `sync-state.json` bằng `enqueueStateWrite` + `pendingLanBaselines`, dùng `FileSystem.createUploadTask` streaming native trên Android, lưu `localFileStatCache` + `patchMobileConfig` chống race condition, thêm `SyncProgressTracker.resetTransfer()`, và lọc card mạng ảo/CGNAT.
- **3 Sửa Lỗi Thực Tế Mobile ([`filename-utils.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/src/filename-utils.ts), [`mobile-app/App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/App.tsx), [`SyncZonesPanel.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/web-ui/src/components/SyncZonesPanel.tsx))**:
  - **Giữ nguyên tên file gốc khi tải lên**: Dùng `DocumentPicker` + `resolveUniqueUploadPath` giữ nguyên tên thật (chỉ thêm `_YYYYMMDD-HHmmss` khi trùng tên).
  - **Cập nhật thành viên vùng tức thì**: Đẩy/hợp nhất `memberDevices` hai chiều qua `zones-registry.json`, phát sự kiện `zonesUpdated` qua WebSocket và tự làm mới danh sách thành viên trên Web UI & Mobile App.
  - **Chặn mở file chưa tải về điện thoại**: Kiểm tra `resolvePlatformFileUri` & `localAvailablePaths`, hiển thị nhãn `☁️ Chờ tải` và thông báo rõ ràng thay vì lỗi `Unsupported scheme for location ''`.

---

## 13. Bảo Vệ Đầy Bộ Nhớ Cục Bộ (`LOW_DISK_SPACE`), Auto-Resume & HTTP `507` LAN (`Task 6.16`)

- **Kiểm tra dung lượng trước khi tải & xử lý `ENOSPC` ([`sync-safety.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/src/sync-safety.ts), [`sync-coordinator.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/sync-coordinator.ts), [`android-sync-engine.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/services/android-sync-engine.ts))**:
  - Desktop Agent dùng `fs.statfs` (`fileSize + 100 MiB`), Mobile dùng `FileSystem.getFreeDiskStorageAsync()` / `/__mobile_dev_fs/free-space` (`fileSize * 2 + 100 MiB` trên Android thật).
  - Thực hiện xóa cục bộ (`toDeleteLocally`) **trước** pha tải file mới (`toDownload`) để giải phóng không gian lưu trữ.
  - Khi thiếu chỗ hoặc gặp `ENOSPC`, chỉ tạm dừng chiều **tải về** cho riêng vùng trên máy bị đầy (`LOW_DISK_SPACE`), các máy khác và các vùng trên ổ đĩa khác vẫn hoạt động bình thường; vẫn cho phép xóa/đẩy file cục bộ khi còn tối thiểu `5 MiB` metadata.
- **Dọn `.tmp`, HTTP `507`, Telegram 1 lần & Google Drive Quota ([`server.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/server.ts), [`google-drive-service.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/google-drive-service.ts), [`telegram-service.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/telegram-service.ts))**:
  - `POST /api/lan/file` trả **HTTP `507 Insufficient Storage`** (`code: 'DISK_FULL'`) khi máy nhận đầy bộ nhớ; xóa sạch mọi file `.tmp` dang dở và dọn `*.tmp` quá hạn trong `.sync_tmp/`.
  - Gửi 1 thông báo Telegram duy nhất khi mới đầy bộ nhớ (không spam) và nhận diện lỗi `storageQuotaExceeded` của Google Drive.
- **Auto-Resume & Giao diện ([`web-ui/src/App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/web-ui/src/App.tsx), [`mobile-app/App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/App.tsx), [`platform-fs.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/storage/platform-fs.ts))**:
  - `pollRemoteChangesOnce` / `FolderWatcher` trên PC và `AppState` foreground trên Mobile tự kiểm tra lại dung lượng trống; ngay khi đủ ngưỡng cần thiết sẽ tự động gỡ cảnh báo `LOW_DISK_SPACE` và đồng bộ bù, đồng thời hỗ trợ 3 nút thủ công: **`Thử lại`**, **`Đổi thư mục`** và **`Rời vùng`**.
  - Đổi `DocumentPicker.getDocumentAsync` sang `copyToCacheDirectory: false` kèm fallback `fetch(asset.uri)` để tránh lỗi sandbox `ExponentFileSystem.copyAsync ... isn't readable` trên Expo Go mà vẫn giữ nguyên tên file gốc, và tự động dò lại LAN nhẹ (`probeLanStatusSilently`) khi mở app hoặc quay lại từ nền để nhãn `⚡ LAN` luôn cập nhật theo mạng hiện tại.

---

## 14. Lưu Nhánh `legacy/mobile-web-sim` & Gỡ Bỏ Android Web Simulator (`Task 6.17`)

- Tạo nhánh `legacy/mobile-web-sim` lưu trữ trọn vẹn trạng thái có bộ giả lập Android trên trình duyệt.
- Xóa bỏ `packages/web-ui/vite.mobile.config.ts`, thư mục `packages/mobile-app/web-sim/`, các script `dev:mobile` / `sim:mobile` / `web:sim`, cùng toàn bộ nhánh `isWebSimulator()` / `/__mobile_dev_fs/*` trong `@foldersync/mobile-app` để app Mobile thuần 100% Native Android Expo (giữ nguyên Web Dashboard PC tại `packages/web-ui/src/*`).
