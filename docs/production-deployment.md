# Hướng Dẫn Triển Khai Production (Desktop Agent & Android APK)

## 1. Chạy Nền Desktop Agent Trên PC

### 1.1. Build toàn bộ dự án
```bash
pnpm install
pnpm build
```
Đảm bảo đã cấu hình `.env` ở thư mục gốc (sao chép từ `.env.example` với `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `PORT=8384`).

### 1.2. Linux (`systemd --user`)
Cài dịch vụ chạy nền tự khởi động cùng người dùng và tự restart nếu gặp sự cố:
```bash
pnpm service:install:linux
```
Kiểm tra log chạy nền:
```bash
journalctl --user -u foldersync-agent.service -f
```
Gỡ dịch vụ khi không dùng nữa:
```bash
pnpm service:uninstall:linux
```

### 1.3. Windows (Scheduled Task)
Mở PowerShell tại thư mục gốc của repo và chạy:
```powershell
powershell -ExecutionPolicy Bypass -File scripts/install-windows-startup.ps1
```
Gỡ bỏ tác vụ tự khởi động:
```powershell
powershell -ExecutionPolicy Bypass -File scripts/install-windows-startup.ps1 -Uninstall
```

---

## 2. Cấu Hình Google OAuth Cho Production
1. Mở Google Cloud Console → **APIs & Services** → **OAuth consent screen**.
2. Chuyển trạng thái ứng dụng từ **Testing** sang **In production** (Publish App).
   - Nếu vẫn để **Testing**, `refresh_token` sẽ tự hết hạn sau **7 ngày** và phải đăng nhập lại.
3. **Tạo Android OAuth Client ID cho đăng nhập 1-chạm trên APK**:
   - Vào **APIs & Services** → **Credentials** → **Create Credentials** → **OAuth client ID** → chọn **Android**.
   - **Package name**: `com.foldersync.app`
   - **SHA-1 certificate fingerprint**: Lấy từ keystore ký APK của EAS (`eas credentials -p android`) hoặc kiểm tra chứng chỉ APK.
   - Mở mục **Advanced settings** và tích bật **Enable custom URI scheme**.
   - Dán chuỗi **Client ID** (`...apps.googleusercontent.com`) vào `packages/mobile-app/app.json` tại `expo.extra.googleAndroidClientId` (đây là public ID không phải secret, an toàn để đưa vào APK).
4. Không chia sẻ file `.env` hoặc APK có chứa `EXPO_PUBLIC_GOOGLE_CLIENT_SECRET` ra công khai (chỉ dùng nội bộ/cá nhân).

---

## 3. Build Cài Đặt Android APK Độc Lập

### 3.1. Các cấu hình đã tích hợp sẵn
- [`packages/mobile-app/app.json`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/app.json): khai báo `com.foldersync.app`, icon/adaptiveIcon, plugin `expo-splash-screen` (nền `#020617`), quyền `INTERNET` / `RECEIVE_BOOT_COMPLETED` / `WAKE_LOCK`, `expo-background-task`, `usesCleartextTraffic: true` (cho LAN HTTP) và `enableMinifyInReleaseBuilds: false` kèm `extraProguardRules` giữ `ExpoModulesPackageList`.
- [`packages/mobile-app/metro.config.js`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/metro.config.js): dùng cấu hình chuẩn `expo/metro-config` tương thích tự động với `pnpm` monorepo (`@foldersync/shared`).
- [`packages/mobile-app/eas.json`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/eas.json): profile `preview` tạo thẳng file `.apk` cài trực tiếp lên điện thoại.
- [`packages/mobile-app/package.json`](file:///home/quyhx/Downloads/tmp/91126/packages/mobile-app/package.json): hook `eas-build-post-install` tự động build `@foldersync/shared` trên EAS Cloud sau `pnpm install`, và `build:apk` / `build:aab` tự động chạy [`scripts/bump-mobile-version.mjs`](file:///home/quyhx/Downloads/tmp/91126/scripts/bump-mobile-version.mjs) tăng `expo.version` + `expo.android.versionCode` trước khi gọi `npx --yes eas-cli` (có thể chạy riêng `pnpm --filter @foldersync/mobile-app run version:bump [patch|minor|major]`).

### 3.2. Lệnh build APK bằng EAS Build
```bash
npx eas-cli login
pnpm --filter @foldersync/mobile-app run build:apk
```
Sau khi build xong, tải file `.apk` về điện thoại và cài đặt.

### 3.3. Hoặc build APK cục bộ bằng Android Studio / Gradle
Nếu máy đã cài Android SDK (`ANDROID_HOME`):
```bash
cd packages/mobile-app
npx expo prebuild --platform android
cd android && ./gradlew assembleRelease
```
File APK nằm tại `packages/mobile-app/android/app/build/outputs/apk/release/app-release.apk`.

### 3.4. Lưu ý vận hành trên điện thoại
- **Khởi động lần đầu (Onboarding 2 bước bắt buộc)**: Khi cài mới APK, ứng dụng dẫn qua đúng 2 bước: **Bước 1** (Đăng nhập Google 1-chạm hoặc nhận khóa PC qua PIN) → **Bước 2** (Chọn/tạo vùng đồng bộ và chọn thư mục SAF; nếu thư mục đã có sẵn dữ liệu sẽ hiển thị hộp thoại chọn **Tạo thư mục con**, **Gộp chung**, hoặc **Chọn thư mục khác**).
- **LAN & PC Bridge**: Lần đầu nhận khóa từ PC, nhập đúng địa chỉ LAN hiện tại của PC (ví dụ `http://192.168.1.x:8384`).
- **Đồng bộ ngầm định kỳ (Background Sync) & Xem phiên bản**: Bật/tắt trực tiếp trong **Menu góc trên phải (biểu tượng 2 vòng tròn) → Đồng bộ ngầm** và chọn chu kỳ `15 / 30 / 60 phút`. Có thể xem phiên bản & mã build hiện tại tại **Menu góc trên phải → Thiết bị & Chung**. Trên một số máy Android (Xiaomi/OPPO/Vivo), nên tắt chế độ tiết kiệm pin cho app `FolderSync` để hệ điều hành không hoãn tác vụ nền.
