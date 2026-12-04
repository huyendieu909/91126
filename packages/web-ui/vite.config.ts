/**
 * Cấu hình Vite cho giao diện Web Dashboard (desktop web-ui).
 * Thiết lập dev server và proxy chuyển tiếp REST API + WebSocket sang desktop-agent.
 */
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // Proxy các request /api và /ws sang desktop-agent (cổng 8384) để tránh lỗi CORS khi dev tách rời
    proxy: {
      '/api': {
        target: 'http://localhost:8384',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://localhost:8384',
        // Bật chuyển tiếp WebSocket để nhận sự kiện realtime từ agent
        ws: true,
      },
    },
  },
});
