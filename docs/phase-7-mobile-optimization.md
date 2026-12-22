# Phase 7: Tối Ưu Mã Nguồn & Cải Tiến Giai Đoạn Mới

> **Trạng thái**: ✅ Hoàn thành & Đã chốt Phase 7 (`Tasks 7.1 – 7.10`). Các thay đổi tiếp theo sẽ chuyển sang Phase 8.

## 1. Tối Ưu & Cắt Giảm Mã Nguồn `mobile-app` (`Task 7.1`)

- **Kết quả cắt giảm (đo tại thời điểm hoàn tất Task 7.1)**: Tổng số dòng `.ts`/`.tsx` của `@foldersync/mobile-app` giảm từ **8,614 → 7,462 dòng** (`App.tsx`: `4,126 → 1,505`, `android-sync-engine.ts`: `2,847 → 1,349`, `platform-fs.ts`: `1,196 → 826`, `mobile-config.ts`: `445 → 369`), giữ nguyên 100% tính năng và luồng UI/UX.
- **Dọn dead code & dependencies**: Gỡ `expo-auth-session`, `expo-image-picker` khỏi [`package.json`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/package.json); xóa các hàm/fallback/style thừa (`scanNativeSafRecursive`, `scanPlatformDirectory`, `recreatePlatformDirectory`, `inferExtensionFromMime`, `memberRemoveMiniBtn`).
- **Gom giao thức dùng chung vào [`@foldersync/shared`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/src/sync-protocol.ts)**: Tái sử dụng `runWithConcurrency`, `reconcileLocalDeviceAcks`, `planEphemeralRelayCleanup`, `orderLanPeersForFile`, `mergeRemoteZonesIntoLocal`, `formatLowDiskTelegramAlert` cho cả [`sync-coordinator.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/services/sync-coordinator.ts) và [`android-sync-engine.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/services/android-sync-engine.ts), kèm unit test tại [`sync-protocol.test.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/shared/test/sync-protocol.test.ts).
- **Tách module gọn sạch trong `mobile-app`**:
  - [`mobile-drive-api.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/services/mobile-drive-api.ts): Client Google Drive REST/Multipart & Telegram.
  - [`mobile-zones-service.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/services/mobile-zones-service.ts): Quản lý vùng, đổi thư mục, dò LAN, xử lý Safety Alert.
  - [`styles.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/styles.ts) & [`src/components/`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/components): Tách `UiPrimitives.tsx`, `ZonesModal.tsx`, `SettingsModal.tsx`, `FileModals.tsx` khỏi [`App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/App.tsx), đảm bảo tuân thủ React Rules of Hooks.

---

## 2. Cuộn Toàn Màn Hình Mobile & Gọn Banner Trạng Thái (`Task 7.2`)

- **Bố cục cuộn toàn trang ([`App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/App.tsx), [`styles.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/styles.ts))**:
  - Giữ cố định ở đỉnh màn hình phần **Header** (`FolderSync`, `Cloud OK`, `⚡ LAN`, `⚙️`) và dải **Zone Pills** để chuyển vùng 1 chạm bất kỳ lúc nào.
  - Gộp Card Vùng/Đồng bộ, Card Safety Alert và phần đầu Card TỆP vào `ListHeaderComponent` (truyền dạng React element giữ focus bàn phím cho thanh tìm kiếm) của một `<FlatList>` duy nhất, giữ nguyên pull-to-refresh và giao diện bo góc Card TỆP (`explorerCardTop`, `explorerItemWrap`, `explorerEmptyWrap`, `explorerCardBottom`).
  - Bọc màn Onboarding trong `<ScrollView>` để tránh bị che trên màn hình nhỏ khi mở bàn phím.
- **Thu gọn Card Vùng & banner thông báo**:
  - Giảm nhẹ padding/margin giữa các card và nút để hiển thị được nhiều file hơn ngay từ đầu.
  - `statusBanner` mặc định giới hạn 3 dòng (`numberOfLines={3}`), chạm để xem đầy đủ (`statusExpanded`) và có nút `✕` đóng nhanh.

---

## 3. Điều Hướng Nhanh Cho Danh Sách Tệp Dài (`Task 7.3`)

- **Nút nổi `↑` & chạm Header/pill về đầu trang ([`App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/App.tsx), [`styles.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/styles.ts))**:
  - Theo dõi `onScroll` của `FlatList` với hysteresis (`y > 200` hiện cụm 2 nút nổi ở góc dưới bên phải, `y < 150` ẩn); chạm vào `↑`, tiêu đề `FolderSync`, phụ đề thiết bị hoặc pill vùng đang chọn sẽ cuộn mượt về đầu trang (`offset: 0`).
- **Nút đồng bộ nhanh trong cụm FAB (`syncFab`)**:
  - Đặt nút tròn `🔄` (hiển thị `⏳` khi đang đồng bộ nền) ngay phía trên nút `↑` trong cụm FAB góc dưới bên phải khi cuộn qua Card Vùng, giữ Header gọn với 1 nút `⚙️` duy nhất để không chạm vào nhãn `⚡ LAN`.
- **Thanh công cụ Card TỆP dính nổi (`stickyExplorerBar`)**:
  - Khi cuộn vượt qua đầu Card TỆP, hiển thị thanh nổi gọn dạng overlay (không làm nhảy layout `FlatList`) gồm ô chạm mở nhanh tìm kiếm (cuộn tới thanh tìm kiếm và tự `focus` qua `inputRef` của [`UiPrimitives.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/components/UiPrimitives.tsx)), `+ File` và `📤 Tải lên`.

---

## 4. Chuẩn Bị Build Production & Đồng Bộ Ngầm Android (`Task 7.4`)

- **Cấu hình đóng gói APK ([`app.json`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/app.json), [`eas.json`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/eas.json), [`metro.config.js`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/metro.config.js), `assets/*.png`)**:
  - Tạo bộ icon/adaptive-icon/splash 1024×1024, dùng plugin `expo-splash-screen` chuẩn Expo SDK 58 (nền tối `#020617`) và `expo-system-ui`, bật `usesCleartextTraffic: true` qua `expo-build-properties` để LAN HTTP hoạt động trên Android 9+ release APK, tắt R8 (`enableMinifyInReleaseBuilds: false` kèm `extraProguardRules` giữ `ExpoModulesPackageList`) để không bị xóa reflection list của Expo Modules, cấu hình Metro chuẩn `expo/metro-config` và bỏ IP dev hardcode `10.10.10.66`.
- **Đồng bộ ngầm định kỳ bật/tắt trên Mobile ([`mobile-background-sync.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/services/mobile-background-sync.ts), [`SettingsModal.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/components/SettingsModal.tsx))**:
  - Nạp an toàn `expo-background-task` + `expo-task-manager` trong `try/catch` để không bao giờ gây văng app khi khởi động, bọc [`App.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/App.tsx) bằng `AppErrorBoundary`, đăng ký tác vụ nền `FOLDERSYNC_BACKGROUND_SYNC_TASK` ngay tại [`index.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/index.ts), hỗ trợ `targetZoneId` & khóa `isAndroidSyncRunning()` trong [`android-sync-engine.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/services/android-sync-engine.ts), và thêm công tắc bật/tắt + chọn chu kỳ `15 / 30 / 60 phút` trong Cài đặt.
- **Vận hành PC đa nền tảng ([`index.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/desktop-agent/src/index.ts), `scripts/`, [`production-deployment.md`](file:///home/quyhx/Downloads/tmp/91126/docs/production-deployment.md))**:
  - Vá nhận diện `isMainModule` chuẩn Windows bằng `pathToFileURL`, bổ sung graceful shutdown (`SIGINT`/`SIGTERM`), và thêm script autostart cho Linux (`systemd --user`) & Windows (Scheduled Task).

---

## 5. Đăng Nhập Google 1-Chạm Chuẩn Android Native PKCE (`Task 7.5`)

- **Cấu hình deep-link & Chrome Custom Tabs ([`app.json`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/app.json), `expo-web-browser`)**:
  - Khai báo `"scheme": "com.foldersync.app"` và `extra.googleAndroidClientId` (public Android OAuth Client ID, không cần `client_secret`).
- **Luồng PKCE 1-chạm ([`mobile-config.ts`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/storage/mobile-config.ts), [`SettingsModal.tsx`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/src/components/SettingsModal.tsx))**:
  - Tạo `code_verifier` + `code_challenge` (`S256`) qua `expo-crypto`, mở `WebBrowser.openAuthSessionAsync(..., 'com.foldersync.app:/oauth2redirect')` để người dùng bấm **Cho phép** là tự quay lại app và đổi `refresh_token`, bỏ hoàn toàn bước copy/paste link thủ công.
  - Cập nhật `getValidMobileAccessToken` chỉ gửi `client_secret` khi dùng client từ PC Bridge, tự động bỏ qua `client_secret` với Android Native Client.

---

## 6. Menu Popup Ngữ Cảnh & Material Vector Icons (`Task 7.6`)

- Nút Cài đặt trên Header (`SettingsMenuButton` trong `SettingsModal.tsx`): đổi sang biểu tượng 2 vòng tròn rỗng xếp dọc tối giản, kèm chấm đỏ góc trên phải khi chưa kết nối Google Drive hoặc đang có cảnh báo an toàn.
- Menu Popup ngữ cảnh (`SettingsContextMenu`): thả xuống từ góc trên phải, chia Cài đặt thành 5 mục riêng biệt (`Tài khoản & PC`, `Truyền tải LAN & Cloud`, `Đồng bộ ngầm`, `Thông báo Telegram`, `Thiết bị & Chung`), bấm vào mục nào mở thẳng đúng section đó trong `SettingsModal`.
- Chuẩn hóa toàn bộ icon trên `App.tsx`, `UiPrimitives.tsx`, `SettingsModal.tsx`, `ZonesModal.tsx`, `FileModals.tsx` từ emoji hệ thống sang `MaterialIcons` (`@expo/vector-icons`) và nạp sẵn `MaterialIcons.font` qua `expo-font` khi khởi động.

---

## 7. Vá Race Condition Tạo Thư Mục SAF & Lệch Revision Telegram Đa Vùng (`Task 7.7`)

- Bổ sung `createKeyedSingleFlight` và `createKeyedMutex` vào `@foldersync/shared` (`sync-protocol.ts`) + unit test kiểm chứng.
- Áp dụng single-flight theo `(parentDirUri, dirName.normalize('NFC'))` cho `ensureNativeSafSubdirectory` và mutex theo đường dẫn cho `writePlatformFile` trong `packages/mobile-app/src/storage/platform-fs.ts` để chặn tình trạng tải song song nhiều file vào thư mục con mới sinh ra thư mục nhân bản (`dir (1)`, `dir (2)`).
- Tách hàng đợi gom thông báo trong `TelegramService` (`packages/desktop-agent/src/services/telegram-service.ts`) theo từng vùng (`pendingByZone`) và xóa sạch trạng thái sau mỗi lần `flushNotification()` để revision cao của vùng khác (như `default-zone` `Rev #71`) không bị ghim sang thông báo của vùng mới (`sync2`).

---

## 8. Tự Động Nâng Phiên Bản Khi Build APK/AAB & Hiển Thị Phiên Bản Trong App (`Task 7.8`)

- Thêm `scripts/bump-mobile-version.mjs` (hỗ trợ `patch`/`minor`/`major` và `--dry-run`) đồng bộ tăng `expo.version`, `expo.android.versionCode` trong `app.json` và `version` trong `packages/mobile-app/package.json`.
- Gắn tự động vào script `build:apk` và `build:aab` (kèm lệnh `version:bump`), bổ sung hiển thị `Phiên bản: v{version} (build {versionCode})` trong mục **Thiết bị & Cài đặt chung** (`SettingsModal.tsx`), và ghi thành quy tắc cố định trong `AGENTS.md`.

---

## 9. Vá Lỗi Mất File Do Tombstone Cũ (`diffListFiles`) & Thùng Rác An Toàn `.sync_trash/` (`Task 7.9`)

- Sửa `diffListFiles` (`packages/shared/src/list-file-codec.ts`) ở Trường hợp 4 (`local.status === 'DELETED' && remote.status === 'ACTIVE'`): bỏ phép so sánh `|| localTime >= remoteTime`; chỉ cho phép lan truyền lệnh xóa khi `baseHash` khớp `remote.sha256`. Nếu `!baseHash` hoặc hash Cloud khác baseline, luôn ưu tiên tải bản `ACTIVE` về bảo toàn dữ liệu (tránh tombstone cũ xóa nhầm file vừa khôi phục có `mtime` cũ).
- Bổ sung `SYNC_TRASH_DIR_NAME = '.sync_trash'` vào `sync-ignore.ts` và cập nhật `SyncCoordinator` (`sync-coordinator.ts`) di chuyển file bị xóa từ xa (`DELETE_LOCAL`) vào `.sync_trash/<YYYY-MM-DD>/` (tự dọn sau 7 ngày, xóa thẳng khi ổ sắp đầy).

---

## 10. Onboarding 2 Bước Bắt Buộc & Cảnh Báo Thư Mục SAF Có Sẵn Dữ Liệu (`Task 7.10`)

- Bổ sung `OnboardingFlow.tsx` bắt buộc người dùng đi đúng thứ tự: **Bước 1 (Đăng nhập Google / nhận khóa PC)** → **Bước 2 (Tự tải danh sách vùng từ Drive, chọn vùng hoặc tạo vùng mới + chọn thư mục SAF)** trước khi vào màn hình chính.
- Bổ sung kiểm tra dữ liệu sẵn có trên SAF (`inspectSafDirectoryExistingFiles`, `pickSafFolderWithInspection`) và hộp thoại `ExistingFolderDataModal` (`FileModals.tsx`) với 3 lựa chọn khi thư mục đã có sẵn tệp: **Tạo thư mục con riêng (`FolderSync_<vùng>`)**, **Gộp chung (`MERGE_ALL`)**, hoặc **Chọn thư mục khác**.
- Căn giữa dọc các modal ngắn (`modalScroll` `flexGrow: 0`), thêm `flexShrink: 1` cho `IconLabel` và rút gọn nhãn các nút/chip để không bị tràn sát lề trên màn hình nhỏ.
