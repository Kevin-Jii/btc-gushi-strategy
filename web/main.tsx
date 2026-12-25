/**
 * main.tsx —— 前端入口。
 * 职责：挂载后台 App 并加载样式。毛玻璃主题在 admin/styles/glass.css，
 * UnoCSS 保留引入以兼容现有构建配置，新界面样式以 glass.css 为准。
 */
import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./admin/App.js";
import "uno.css";
import "./admin/styles/glass.css";

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
