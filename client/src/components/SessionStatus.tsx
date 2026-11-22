import { AlertTriangle, Check, Loader2 } from "lucide-react";
import { translate } from "@/i18n";
import { useAppSelector } from "@/state/hooks";
export function SessionStatus() {
  const phase = useAppSelector((state) => state.persistence.phase);
  return (
    <div
      className={
        "workspace-save-status " + (phase === "error" ? "is-error" : "")
      }
      data-session-save={phase}
      aria-live="polite"
    >
      {phase === "saving" ? (
        <Loader2 className="size-3 animate-spin" aria-hidden="true" />
      ) : phase === "error" ? (
        <AlertTriangle className="size-3" aria-hidden="true" />
      ) : (
        <Check className="size-3" aria-hidden="true" />
      )}
      <span>
        {translate(
          phase === "saving"
            ? "Saving session…"
            : phase === "saved"
              ? "Session saved"
              : phase === "error"
                ? "Latest changes could not be saved. Keep this window open."
                : "Active session",
        )}
      </span>
    </div>
  );
}
