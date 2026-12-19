import { useEffect, useState } from "react";
import { Download, ExternalLink, Loader2, RefreshCw, RotateCw, TriangleAlert } from "lucide-react";
import { translate, useLanguage } from "@/i18n";
import { desktopBridge, RELEASES_URL, type UpdateState } from "@/lib/desktopBridge";
import { Button } from "./ui/button";

/** Version and updates of the desktop app; renders nothing in a browser. */
export function DesktopUpdates() {
  useLanguage();
  const bridge = desktopBridge();
  const [state, setState] = useState<UpdateState | null>(null);
  useEffect(() => {
    if (!bridge) return;
    let live = true;
    void bridge.updates.get().then((value) => live && setState(value));
    const stop = bridge.updates.onChange(setState);
    return () => {
      live = false;
      stop();
    };
  }, [bridge]);
  if (!bridge || !state) return null;
  const act = (run: () => Promise<UpdateState>) => void run().then(setState);
  const { status } = state;
  const offered = status === "available" || status === "ready";
  return (
    <div className={"app-update" + (offered ? " is-offered" : "")} role="status" aria-live="polite">
      <div className="app-update-line">
        <span className="app-update-version">{translate("Version {0}", [state.current])}</span>
        {(status === "idle" || status === "latest" || status === "error") && (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={translate("Check for updates")}
            title={translate("Check for updates")}
            onClick={() => act(bridge.updates.check)}
          >
            <RefreshCw />
          </Button>
        )}
      </div>
      {status === "checking" && (
        <p className="app-update-note">
          <Loader2 className="animate-spin" size={12} /> {translate("Checking for updates…")}
        </p>
      )}
      {status === "latest" && <p className="app-update-note">{translate("This is the latest version.")}</p>}
      {status === "error" && (
        <p className="app-update-note is-error" title={state.error}>
          <TriangleAlert size={12} /> {translate("Could not check for updates.")}
        </p>
      )}
      {status === "available" && (
        <>
          <p className="app-update-note">{translate("Version {0} is available.", [state.version ?? ""])}</p>
          <Button size="sm" onClick={() => act(bridge.updates.download)}>
            <Download /> {translate("Download update")}
          </Button>
        </>
      )}
      {status === "downloading" && (
        <>
          <p className="app-update-note">{translate("Downloading version {0}: {1}%", [state.version ?? "", state.percent ?? 0])}</p>
          <div
            className="app-update-progress"
            role="progressbar"
            aria-label={translate("Download progress")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={state.percent ?? 0}
          >
            <span style={{ width: (state.percent ?? 0) + "%" }} />
          </div>
        </>
      )}
      {status === "ready" && (
        <>
          <p className="app-update-note">{translate("Version {0} is ready. It installs when you restart or quit.", [state.version ?? ""])}</p>
          <Button size="sm" onClick={() => act(bridge.updates.install)}>
            <RotateCw /> {translate("Restart and install")}
          </Button>
        </>
      )}
      {status === "unsupported" && (
        <a className="app-update-note app-update-link" href={RELEASES_URL} target="_blank" rel="noreferrer">
          <ExternalLink size={12} /> {translate("New versions are on the releases page")}
        </a>
      )}
    </div>
  );
}
