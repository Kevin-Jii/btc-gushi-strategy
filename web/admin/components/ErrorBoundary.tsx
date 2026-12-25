/**
 * ErrorBoundary —— 前端渲染崩溃兜底（防黑屏）。
 * 职责：包住整个 App，子组件渲染/生命周期抛错时不让 React 把整页卸载成
 * 空白（深色主题下就是黑屏），改为显示与连接覆盖层同风格的错误卡：
 * 具体错误信息 + 「重新加载」按钮。
 * 协作：main.tsx 在 App 外层挂载本组件；样式复用 glass.css 的
 * .connection-overlay/.connection-card 令牌，深浅主题由 html[data-theme]
 * 决定（index.html 内联脚本在挂载前已定好，App 崩溃也不丢主题）。
 * 边界：只能捕获渲染期错误；事件回调、异步请求错误不经过这里，
 * 那些由各组件自己的错误提示处理。模块加载失败（JS 没跑起来）
 * 由 index.html 的首屏占位超时提示兜底。
 */
import { Component } from "react";
import type { ErrorInfo, ReactElement, ReactNode } from "react";

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  /** 捕获到的渲染错误；null 表示正常渲染子组件。 */
  error: Error | null;
  /** React 给出的组件栈，帮助定位是哪个组件崩的；可能为空。 */
  componentStack: string | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  public state: ErrorBoundaryState = { error: null, componentStack: null };

  /** 渲染期抛错时切换到错误卡，而不是整页卸载黑屏。 */
  public static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  /** 记录组件栈供页面展示与控制台排查；不吞错、不自动重试渲染。 */
  public componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("界面渲染崩溃，已显示兜底错误页：", error, info.componentStack);
    this.setState({ componentStack: info.componentStack ?? null });
  }

  /** 错误文案二次脱敏，与 ConnectionOverlay 同口径，绝不把凭据显示到页面上。 */
  private sanitize(text: string): string {
    return text.replace(/(api[-_ ]?key|secret|passphrase|token)\s*[:=]\s*\S+/gi, "$1=***");
  }

  public render(): ReactNode {
    const { error, componentStack } = this.state;
    if (!error) return this.props.children;
    const message = this.sanitize(error.message || String(error));
    const stack = componentStack ? this.sanitize(componentStack.trim()) : null;
    const card: ReactElement = (
      <div className="connection-overlay is-error" role="alertdialog" aria-modal="true" aria-label="界面出错">
        <div className="connection-card glass">
          <div className="connection-orbit" aria-hidden="true">
            <span className="orbit-ring" />
            <span className="orbit-core">!</span>
          </div>
          <h2 className="connection-title">界面出错</h2>
          <p className="connection-subtitle">页面渲染时发生错误，交易服务本身不受影响。重新加载即可恢复。</p>
          <p className="connection-error">{message}</p>
          {stack && (
            <details className="error-boundary-stack">
              <summary>组件栈（排查用）</summary>
              <pre>{stack}</pre>
            </details>
          )}
          <button type="button" className="btn primary connection-retry" onClick={() => window.location.reload()}>
            重新加载
          </button>
        </div>
      </div>
    );
    return card;
  }
}
