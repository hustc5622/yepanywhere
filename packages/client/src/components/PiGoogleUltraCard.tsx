import type { PiGoogleUltraLoginState } from "@yep-anywhere/shared";
import { useCallback, useEffect, useId, useState } from "react";
import { api } from "../api/client";
import { useI18n } from "../i18n";

const POLL_MS = 2_000;
const INSTALL_COMMAND =
  "npm install -g --ignore-scripts @earendil-works/pi-coding-agent@latest";

interface Props {
  onRefresh?: () => void | Promise<void>;
}

/**
 * Sign the official Pi CLI into Google AI Ultra from Yep.
 * The host runs `pi auth login`; Yep only shows the URL and an optional paste.
 */
export function PiGoogleUltraCard({ onRefresh }: Props) {
  const { t } = useI18n();
  const codeId = useId();
  const [installed, setInstalled] = useState<boolean | null>(null);
  const [authenticated, setAuthenticated] = useState(false);
  const [login, setLogin] = useState<PiGoogleUltraLoginState | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (fresh = false) => {
    const account = await api.getPiGoogleUltraAccount({ fresh });
    setInstalled(account.installed);
    setAuthenticated(account.authenticated);
    setLogin(account.login);
  }, []);

  useEffect(() => {
    void load().catch((loadError: Error) => setError(loadError.message));
  }, [load]);

  const settle = useCallback(async () => {
    await load(true);
    await onRefresh?.();
  }, [load, onRefresh]);

  const pending = login?.status === "pending" || login?.status === "submitting";
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(async () => {
      try {
        const next = await api.getPiGoogleUltraLogin();
        setLogin(next.login);
        if (next.login?.status === "completed") void settle();
      } catch {
        // Mobile networks drop polls; the next tick retries.
      }
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [pending, settle]);

  const run = useCallback(async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (actionError) {
      setError((actionError as Error).message);
    } finally {
      setBusy(false);
    }
  }, []);

  const startLogin = () =>
    run(async () => {
      setCode("");
      const response = await api.startPiGoogleUltraLogin();
      if (response.error) throw new Error(response.error);
      setLogin(response.login);
    });

  const submitCode = () =>
    run(async () => {
      setLogin((current) =>
        current ? { ...current, status: "submitting" } : current,
      );
      const response = await api.submitPiGoogleUltraCallback(code.trim());
      setLogin(response.login);
      setCode("");
      if (response.error) throw new Error(response.error);
      if (response.login?.status === "completed") await settle();
    });

  const cancelLogin = () =>
    run(async () => {
      await api.cancelPiGoogleUltraLogin();
      setLogin(null);
      setCode("");
    });

  const signOut = () => {
    if (!window.confirm(t("piGoogleUltraSignOutConfirm"))) return;
    void run(async () => {
      await api.logoutPiGoogleUltra();
      await settle();
    });
  };

  const statusText =
    installed === null
      ? t("agyAccountChecking")
      : !installed
        ? null
        : authenticated
          ? t("piGoogleUltraSignedIn")
          : t("piGoogleUltraSignedOut");

  return (
    <section className="codex-usage-card agy-account-card" aria-busy={busy}>
      <div className="codex-account-block agy-account-body">
        <div className="codex-account-heading">
          <div className="codex-account-identity">
            <strong>{t("piGoogleUltraTitle")}</strong>
            {statusText && (
              <span className="codex-usage-plan">{statusText}</span>
            )}
          </div>
        </div>
        <p className="codex-usage-state">{t("piGoogleUltraHint")}</p>

        {installed === false && (
          <div className="agy-account-install">
            <p className="codex-usage-state">
              {t("piGoogleUltraNotInstalled")}
            </p>
            <code>{INSTALL_COMMAND}</code>
          </div>
        )}

        {installed && login?.status === "pending" && login.authUrl && (
          <ol className="agy-account-steps">
            <li>
              <span>{t("piGoogleUltraStepOpen")}</span>
              <a
                className="codex-usage-refresh"
                href={login.authUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                {t("piGoogleUltraOpenLink")}
              </a>
            </li>
            <li>
              <label htmlFor={codeId}>{t("piGoogleUltraStepPaste")}</label>
              <form
                className="agy-account-code-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (code.trim()) void submitCode();
                }}
              >
                <input
                  id={codeId}
                  type="text"
                  autoComplete="off"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  value={code}
                  placeholder={t("piGoogleUltraCodePlaceholder")}
                  onChange={(event) => setCode(event.target.value)}
                  disabled={busy}
                />
                <div className="codex-account-login">
                  <button
                    type="submit"
                    className="codex-usage-refresh"
                    disabled={busy || !code.trim()}
                  >
                    {t("piGoogleUltraSubmit")}
                  </button>
                  <button
                    type="button"
                    className="codex-usage-refresh"
                    disabled={busy}
                    onClick={() => void cancelLogin()}
                  >
                    {t("piGoogleUltraCancel")}
                  </button>
                </div>
              </form>
            </li>
          </ol>
        )}

        {login?.status === "submitting" && (
          <p className="codex-usage-state" role="status">
            {t("piGoogleUltraVerifying")}
          </p>
        )}

        {installed && !pending && (
          <div className="codex-account-login">
            <button
              type="button"
              className="codex-usage-refresh"
              disabled={busy}
              onClick={() => void startLogin()}
            >
              {authenticated
                ? t("piGoogleUltraSignInAgain")
                : t("piGoogleUltraSignIn")}
            </button>
            {authenticated && (
              <button
                type="button"
                className="codex-usage-refresh"
                disabled={busy}
                onClick={signOut}
              >
                {t("piGoogleUltraSignOut")}
              </button>
            )}
          </div>
        )}

        <div aria-live="polite">
          {login?.status === "completed" && (
            <p className="codex-usage-state">
              {t("piGoogleUltraLoginCompleted")}
            </p>
          )}
          {login?.status === "failed" && (
            <p className="codex-usage-state">
              {t("piGoogleUltraLoginFailed", { error: login.error ?? "" })}
            </p>
          )}
          {login?.status === "canceled" && (
            <p className="codex-usage-state">
              {t("piGoogleUltraLoginCanceled")}
            </p>
          )}
          {error && <p className="codex-usage-state">{error}</p>}
        </div>
      </div>
    </section>
  );
}
