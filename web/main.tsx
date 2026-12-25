/**
 * main.tsx —— 前端入口。
 * 职责：挂载后台 App 并加载样式。毛玻璃主题在 admin/styles/glass.css，
 * UnoCSS 保留引入以兼容现有构建配置，新界面样式以 glass.css 为准。
 */
import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./admin/App.js";
import { ErrorBoundary } from "./admin/components/ErrorBoundary.js";
import "uno.css";
import "./admin/styles/glass.css";

// ErrorBoundary 包住 App：渲染崩溃显示错误卡+重新加载，不整页黑屏。
// index.html 的首屏占位在 #root 内，React 首次渲染会整体替换它，不残留。
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
