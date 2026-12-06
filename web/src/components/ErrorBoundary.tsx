import { Component } from "react";
import type { ErrorInfo, ReactNode } from "react";

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Top-level React error boundary so an unexpected render error displays a
 * recoverable fallback card instead of a dead blank window.
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[ui] uncaught render error:", error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div
          role="alert"
          style={{
            minHeight: "100vh",
            display: "grid",
            placeItems: "center",
            padding: 24,
            background: "var(--bg, #121212)",
            color: "var(--text, #f5f5f5)",
          }}
        >
          <div
            style={{
              maxWidth: 460,
              width: "100%",
              padding: 24,
              borderRadius: 12,
              border: "1px solid var(--border, #2a2a2a)",
              background: "var(--panel, #181818)",
            }}
          >
            <h2 style={{ margin: "0 0 8px", fontSize: 20 }}>Something went wrong</h2>
            <p className="hint" style={{ margin: "0 0 16px" }}>
              {this.state.error.message || "An unexpected UI error occurred."}
            </p>
            <button
              type="button"
              className="btn primary"
              onClick={() => window.location.reload()}
            >
              Reload Opera Music
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
