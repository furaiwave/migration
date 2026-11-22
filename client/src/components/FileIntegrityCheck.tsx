import { useEffect, useRef, useState } from "react";
import { Loader2, ShieldCheck, Square } from "lucide-react";
import { apiRequest } from "@/client/client";
import { errorMessage } from "@/lib/errors";
import { translate } from "@/i18n";
import { downloadText } from "@/lib/sqlEditor";
import { Button } from "./ui/button";
export function FileIntegrityCheck({
  files,
  disabled,
  onBusy,
}: {
  files: File[];
  disabled: boolean;
  onBusy(busy: boolean): void;
}) {
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<{
    files: File[];
    value: Record<string, unknown>;
  } | null>(null);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      request.current?.abort();
      onBusy(false);
    },
    [onBusy],
  );
  const check = async () => {
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    onBusy(true);
    setError("");
    setReport(null);
    try {
      const body = new FormData();
      files.forEach((file) => body.append("files", file));
      const value = await apiRequest("POST /dbf/tools/integrity", {
        body,
        signal: controller.signal,
      });
      if (!controller.signal.aborted) setReport({ files, value });
    } catch (error) {
      if (!controller.signal.aborted) setError(errorMessage(error));
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
        onBusy(false);
      }
    }
  };
  const result = report?.files === files ? report.value : null;
  const issues = Array.isArray(result?.issues)
    ? (result.issues as Record<string, unknown>[])
    : [];
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled || !files.length || busy}
          onClick={() => void check()}
        >
          {busy ? <Loader2 className="animate-spin" /> : <ShieldCheck />}
          {translate("Check integrity")}
        </Button>
        {busy && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => request.current?.abort()}
          >
            <Square />
            {translate("Stop")}
          </Button>
        )}
        {result && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() =>
              downloadText(
                "file-integrity.json",
                JSON.stringify(result, null, 2),
                "application/json",
              )
            }
          >
            {translate("Download report")}
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {translate(error)}
        </p>
      )}
      {result && (
        <details
          className="max-h-80 overflow-auto border p-3 text-xs"
          open={result.passed === false}
        >
          <summary>
            {translate("File integrity")} · {translate("Errors")}:{" "}
            {String(result.errors)} · {translate("Warnings")}:{" "}
            {String(result.warnings)}
          </summary>
          {issues.map((issue, i) => (
            <p key={i} className="my-2 break-all font-mono">
              {String(issue.file)} · {String(issue.code)} ·{" "}
              {translate("Record")}: {String(issue.record ?? "")} ·{" "}
              {translate("Offset")}: {String(issue.offset)} ·{" "}
              {String(issue.field ?? "")}
            </p>
          ))}
        </details>
      )}
    </div>
  );
}
