import { useEffect, useRef, useState } from "react";
import { Loader2, ShieldCheck, Trash2, X } from "lucide-react";
import { getLanguage, translate, useLanguage } from "@/i18n";
import { clearAllData } from "@/lib/privacy";
import { errorMessage } from "@/lib/errors";
import { formatMigrationSize } from "@/lib/migrationSize";
import { Button } from "./ui/button";

/** Carries the result across the reload that drops every in-memory reference. Never stored. */
const RESULT_HASH = /^#cleared=(\d+),(\d+),(\d+),(rust|node)$/;

function readResult(): { files: number; bytes: number; failed: number; engine: string } | null {
  const match = RESULT_HASH.exec(window.location.hash);
  if (!match) return null;
  history.replaceState(null, "", window.location.pathname + window.location.search);
  return { files: Number(match[1]), bytes: Number(match[2]), failed: Number(match[3]), engine: match[4] };
}

/** "Clear data": wipes the server's temporary files (overwritten by the Rust connector) and the browser. */
export function ClearDataButton({ disabled }: { disabled: boolean }) {
  useLanguage();
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState(readResult);

  useEffect(() => {
    if (open) dialog.current?.showModal();
    else dialog.current?.close();
  }, [open]);
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(null), 10000);
    return () => clearTimeout(timer);
  }, [result]);

  const clear = () => {
    setPending(true);
    setError(null);
    clearAllData()
      .then((r) => {
        // A fresh page holds nothing of the previous work: files, tables, drafts, SQL results.
        window.location.hash = `cleared=${r.files},${r.bytes},${r.failed},${r.engine}`;
        window.location.reload();
      })
      .catch((err: unknown) => {
        setError(err);
        setPending(false);
      });
  };

  return (
    <>
      <Button
        variant="outline"
        size="sm"
        disabled={disabled}
        title={disabled ? translate("Wait for the transfer to finish, then clear the data.") : translate("Remove all data of this work from this computer")}
        onClick={() => setOpen(true)}
        data-clear-data
      >
        <Trash2 /> {translate("Clear data")}
      </Button>
      <dialog
        ref={dialog}
        className="workspace-clear-dialog"
        aria-labelledby="clear-data-title"
        onCancel={(e) => {
          if (pending) e.preventDefault();
          else setOpen(false);
        }}
      >
        {open && (
          <>
            <h2 id="clear-data-title">{translate("Clear all data?")}</h2>
            <p>
              {translate(
                "Uploaded tables and their temporary copies, transfer and data tool results, the activity log, SQL tabs and saved connection profiles are removed from this computer. Temporary files are overwritten before they are deleted. Databases you transferred data to are not changed.",
              )}
            </p>
            {error !== null && <p role="alert" className="text-destructive">{errorMessage(error)}</p>}
            <div className="workspace-clear-actions">
              <Button variant="outline" size="sm" disabled={pending} onClick={() => setOpen(false)}>
                {translate("Cancel")}
              </Button>
              <Button variant="destructive" size="sm" disabled={pending} onClick={clear} data-clear-confirm>
                {pending ? <Loader2 className="animate-spin" /> : <Trash2 />}
                {translate(pending ? "Clearing…" : "Clear data")}
              </Button>
            </div>
          </>
        )}
      </dialog>
      {result && (
        <div role="status" className="workspace-clear-result" data-clear-result>
          <ShieldCheck className="size-4 shrink-0" aria-hidden="true" />
          <span>
            {result.files > 0
              ? translate("Data cleared: {0} of temporary files overwritten and deleted by {1}.", [
                  formatMigrationSize(result.bytes, getLanguage()),
                  result.engine === "rust" ? "Rust" : "Node.js",
                ])
              : translate("Data cleared. No temporary files were left.")}
            {result.failed > 0 && " " + translate("Some entries are still in use; they are removed when the app exits.")}
          </span>
          <Button variant="ghost" size="icon-sm" aria-label={translate("Close")} onClick={() => setResult(null)}>
            <X />
          </Button>
        </div>
      )}
    </>
  );
}
