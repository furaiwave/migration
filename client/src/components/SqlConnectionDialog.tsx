import { useEffect, useRef } from "react";
import { Database, ListRestart, Loader2, Play, Save, Trash2, X } from "lucide-react";
import type { EditorConnection, EditorEngine } from "@/api/sql-editor.types";
import { translate, useLanguage } from "@/i18n";
import { ENGINE_NAMES, ENGINE_PORTS, type ConnectionProfile } from "@/lib/sqlEditor";
import { Button } from "./ui/button";

/**
 * Connection settings in a dialog, like a data source in a database IDE. Changing a field
 * only edits the draft; the open connection stays until Connect replaces it.
 */
export function SqlConnectionDialog({
  open,
  form,
  profiles,
  databases,
  connecting,
  error,
  onChange,
  onConnect,
  onLoadDatabases,
  onSaveProfile,
  onDeleteProfile,
  onPickProfile,
  onClose,
}: {
  open: boolean;
  form: EditorConnection;
  profiles: readonly ConnectionProfile[];
  databases: readonly string[];
  connecting: boolean;
  error: string;
  onChange(patch: Partial<EditorConnection>): void;
  onConnect(): void;
  onLoadDatabases(): void;
  onSaveProfile(): void;
  onDeleteProfile(id: string): void;
  onPickProfile(profile: ConnectionProfile): void;
  onClose(): void;
}) {
  useLanguage();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open && !element.open) element.showModal();
    if (!open && element.open) element.close();
  }, [open]);
  const same = (profile: ConnectionProfile) =>
    (["engine", "host", "port", "user", "database"] as const).every((key) => profile.connection[key] === form[key]);
  return (
    <dialog
      ref={dialog}
      className="sql-connection-dialog"
      aria-label={translate("Connection")}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header>
        <Database size={16} />
        <h3>{translate("Connection")}</h3>
        <Button variant="ghost" size="icon-sm" aria-label={translate("Close")} onClick={onClose}>
          <X />
        </Button>
      </header>
      <div className="sql-connection-body">
        <nav className="sql-profiles" aria-label={translate("Saved connections")}>
          <p>{translate("Saved connections")}</p>
          {profiles.map((profile) => (
            <div key={profile.id} className={"sql-profile" + (same(profile) ? " is-active" : "")}>
              <button type="button" disabled={connecting} onClick={() => onPickProfile(profile)}>
                <strong>{profile.connection.database || profile.connection.host}</strong>
                <small>
                  {ENGINE_NAMES[profile.connection.engine]} · {profile.connection.user}@{profile.connection.host}:{profile.connection.port}
                </small>
              </button>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={translate("Delete saved connection {0}", [profile.label])}
                title={translate("Delete")}
                onClick={() => onDeleteProfile(profile.id)}
              >
                <Trash2 />
              </Button>
            </div>
          ))}
          {!profiles.length && <small className="sql-sidebar-hint">{translate("Save a connection to reuse it here.")}</small>}
        </nav>
        <div className="sql-connection-form">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              onConnect();
            }}
          >
            <fieldset disabled={connecting}>
              <div className="sql-engine-choice" role="radiogroup" aria-label={translate("Database")}>
                {(Object.keys(ENGINE_NAMES) as EditorEngine[]).map((engine) => (
                  <label key={engine} className={form.engine === engine ? "is-active" : ""}>
                    <input
                      type="radio"
                      name="sql-engine"
                      checked={form.engine === engine}
                      onChange={() => onChange({ engine, port: ENGINE_PORTS[engine], database: "" })}
                    />
                    {ENGINE_NAMES[engine]}
                  </label>
                ))}
              </div>
              <div className="sql-host-fields">
                <label>
                  {translate("Host")}
                  <input autoComplete="off" required value={form.host} onChange={(e) => onChange({ host: e.target.value })} />
                </label>
                <label>
                  {translate("Port")}
                  <input
                    type="number"
                    required
                    min="1"
                    max="65535"
                    value={form.port || ""}
                    onChange={(e) => onChange({ port: Number(e.target.value) })}
                  />
                </label>
              </div>
              <div className="sql-host-fields is-even">
                <label>
                  {translate("User")}
                  <input autoComplete="off" required value={form.user} onChange={(e) => onChange({ user: e.target.value })} />
                </label>
                <label>
                  {translate("Password")}
                  <input
                    type="password"
                    autoComplete="off"
                    value={form.password}
                    onChange={(e) => onChange({ password: e.target.value })}
                  />
                </label>
              </div>
              <div className="sql-database-field">
                <label>
                  {translate("Database name")}
                  <input
                    autoComplete="off"
                    list="sql-editor-databases"
                    required
                    value={form.database}
                    onChange={(e) => onChange({ database: e.target.value })}
                  />
                </label>
                <Button type="button" variant="outline" title={translate("Load database list")} onClick={onLoadDatabases}>
                  <ListRestart />
                  {translate("Load database list")}
                </Button>
              </div>
              <datalist id="sql-editor-databases">
                {databases.map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>
              <div className="sql-tls-fields">
                <label className="sql-checkbox">
                  <input type="checkbox" checked={form.encrypt} onChange={(e) => onChange({ encrypt: e.target.checked })} />
                  TLS
                </label>
                {form.encrypt && (
                  <label className="sql-checkbox">
                    <input
                      type="checkbox"
                      checked={form.trustServerCertificate}
                      onChange={(e) => onChange({ trustServerCertificate: e.target.checked })}
                    />
                    {translate("Trust server certificate")}
                  </label>
                )}
              </div>
            </fieldset>
            {connecting && (
              <p role="status" className="sql-connection-state">
                <Loader2 className="animate-spin" size={14} />
                {translate("Connecting…")}
              </p>
            )}
            {error && (
              <p role="alert" className="sql-error">
                {translate(error)}
              </p>
            )}
            <p className="sql-sidebar-hint">{translate("Connection passwords are kept only in memory.")}</p>
            <div className="sql-connect-actions">
              <Button
                type="button"
                variant="outline"
                title={translate("Save connection")}
                aria-label={translate("Save connection")}
                onClick={onSaveProfile}
              >
                <Save />
                {translate("Save connection")}
              </Button>
              <span className="sql-toolbar-spacer" />
              <Button type="button" variant="ghost" onClick={onClose}>
                {translate("Cancel")}
              </Button>
              <Button type="submit" disabled={connecting}>
                <Play />
                {translate("Connect")}
              </Button>
            </div>
          </form>
        </div>
      </div>
    </dialog>
  );
}
