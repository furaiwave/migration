import { FilePlus, FolderOpen } from "lucide-react";
import { translate } from "@/i18n";
import { desktopBridge, type SqliteFileChoice } from "@/lib/desktopBridge";
import { Button } from "./ui/button";

/** A SQLite file the person picks in the desktop app: an existing one, or a new one for a destination. */
export function SqliteFileField({
  fileName,
  allowCreate,
  onChoose,
}: {
  /** The chosen file's name; empty before a choice. */
  fileName: string | undefined;
  allowCreate: boolean;
  onChoose(choice: SqliteFileChoice): void;
}) {
  const choose = async (create: boolean) => {
    const files = desktopBridge()?.files;
    const choice = await (create ? files?.createSqlite() : files?.openSqlite());
    if (choice) onChoose(choice);
  };
  return (
    <div className="flex min-w-0 flex-col gap-2 text-xs" data-sqlite-file>
      <span>{translate("SQLite file")}</span>
      <strong className="truncate text-sm font-normal">
        {fileName || translate("No file chosen")}
      </strong>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void choose(false)}
        >
          <FolderOpen />
          {translate("Choose file…")}
        </Button>
        {allowCreate && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void choose(true)}
          >
            <FilePlus />
            {translate("New file…")}
          </Button>
        )}
      </div>
    </div>
  );
}
