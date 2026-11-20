# Chi Tiết Phase 6: Tiến Độ Đồng Bộ 2 Thanh (Dual-Bar Progress), Lệnh Ngắn Mobile Expo & Đồng Bộ Tài Liệu

> **Trạng thái**: ✅ Đã hoàn thành toàn bộ Phase 6 (`Task 6.1` -> `Task 6.8`)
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
