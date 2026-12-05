import { useState } from "react";

declare global {
  interface Window {
    /** Exposed by the Electron preload script (apps/desktop/src/preload.ts). */
    desktopAuth?: {
      getCredentials(): { username: string; password: string } | null;
    };
  }
}

export function LoginView({
  busy,
  error,
  onLogin
}: {
  busy: boolean;
  error: string | null;
  onLogin: (username: string, password: string) => Promise<void>;
}) {
  const [prefill] = useState(() => {
    try {
      return typeof window === "undefined" ? null : window.desktopAuth?.getCredentials() ?? null;
    } catch {
      return null;
    }
  });
  const [username, setUsername] = useState(prefill?.username ?? "");
  const [password, setPassword] = useState(prefill?.password ?? "");

  return (
    <div className="login-shell">
      <div className="login-card">
        <div className="login-brand-row">
          <div className="activity-brand">KB</div>
          <div>
            <p className="title-overline">Tokyo Night · Material Workbench</p>
            <h1>Knowledge Base Studio</h1>
          </div>
        </div>
        <p className="body-muted">登录以进入文章编辑、公式实时预览与 AI 辅助写作工作台。</p>
        <form
          className="login-form"
          onSubmit={async (event) => {
            event.preventDefault();
            await onLogin(username, password);
          }}
        >
          <label>
            <span>Username</span>
            <input
              autoComplete="username"
              placeholder="admin"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
            />
          </label>
          <label>
            <span>Password</span>
            <input
              autoComplete="current-password"
              type="password"
              placeholder="••••••••"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
          {error ? <p className="error-text">{error}</p> : null}
          <button className="action-button primary login-submit" disabled={busy} type="submit">
            {busy ? "Signing in..." : "Sign In"}
          </button>
        </form>
      </div>
    </div>
  );
}
