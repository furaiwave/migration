import { ShieldCheck } from "lucide-react";
import { translate, useLanguage } from "@/i18n";

/** The workspace is never written to browser storage; say so where "Session saved" used to be. */
export function SessionStatus() {
  useLanguage();
  return (
    <div
      className="workspace-save-status"
      data-session-save="memory"
      title={translate(
        "Nothing is written to browser storage. Temporary files on this computer are wiped when the session ends.",
      )}
    >
      <ShieldCheck className="size-3" aria-hidden="true" />
      <span>{translate("Not saved: kept in memory only")}</span>
    </div>
  );
}
