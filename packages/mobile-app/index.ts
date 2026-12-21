/**
 * Điểm vào (entry point) của ứng dụng FolderSync Mobile trên Expo / React Native.
 * Đăng ký component `App` làm root component để Expo runtime khởi chạy trên Android.
 */
import { registerRootComponent } from 'expo';
import './src/services/mobile-background-sync';
import App from './App';

registerRootComponent(App);
