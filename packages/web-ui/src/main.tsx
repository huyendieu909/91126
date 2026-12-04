/**
 * Điểm khởi chạy (entry point) của ứng dụng React Web Dashboard.
 * Mount component gốc <App /> vào phần tử #root trong DOM.
 */
import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import './index.css';

// Bọc trong React.StrictMode để phát hiện sớm side-effect không an toàn khi dev
ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
