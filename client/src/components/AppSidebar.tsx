import { useEffect, useState, type ReactNode } from "react";
import { Menu, PanelLeftClose, PanelLeftOpen, X } from "lucide-react";
import { translate, useLanguage } from "@/i18n";
import { LanguagePicker } from "@/components/LanguagePicker";
import { ThemeToggle } from "@/components/ThemeToggle";
import { SessionStatus } from "@/components/SessionStatus";
import { ClearDataButton } from "@/components/ClearDataButton";
import { DesktopUpdates } from "@/components/DesktopUpdates";
import { WorkspaceNavigation } from "@/components/WorkspaceNavigation";
import { pageLabel } from "@/lib/navigationGroups";
import type { WorkspacePage } from "@/lib/workspaceNavigation";

const COLLAPSED_KEY = "dbf-inspector:sidebar";

function savedCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === "collapsed";
  } catch {
    return false;
  }
}

/**
 * The app frame: a sidebar on wide screens (collapsible to icons), a slim bar with a
 * slide-out menu on narrow ones. It is the page's <header>, so its language picker stays
 * the first `header select`.
 */
export function AppSidebar({
  page,
  locked,
  busy,
  onNavigate,
  children,
}: {
  page: WorkspacePage;
  locked: boolean;
  busy: boolean;
  onNavigate: (page: WorkspacePage) => void;
  children: ReactNode;
}) {
  useLanguage();
  const [collapsed, setCollapsed] = useState(savedCollapsed);
  const [menuOpen, setMenuOpen] = useState(false);
  const toggleCollapsed = () =>
    setCollapsed((value) => {
      try {
        localStorage.setItem(COLLAPSED_KEY, value ? "expanded" : "collapsed");
      } catch {
        /* Storage unavailable: the choice lasts for this page only. */
      }
      return !value;
    });
  useEffect(() => {
    if (!menuOpen) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [menuOpen]);

  const collapseLabel = collapsed
    ? translate("Expand sidebar")
    : translate("Collapse sidebar");
  return (
    <div
      className="app-shell workspace-shell"
      data-sidebar={collapsed ? "collapsed" : "expanded"}
      data-menu-open={menuOpen || undefined}
    >
      <header className="app-sidebar">
        <div className="app-sidebar-brand">
          <span className="workspace-brand-mark">
            <img src="/favicon.svg" alt="" />
          </span>
          <div className="app-sidebar-title">
            <h1>Data Migrator</h1>
            <p>{translate(pageLabel(page))}</p>
          </div>
          <button
            type="button"
            className="app-sidebar-collapse"
            onClick={toggleCollapsed}
            aria-label={collapseLabel}
            title={collapseLabel}
          >
            {collapsed ? <PanelLeftOpen aria-hidden="true" /> : <PanelLeftClose aria-hidden="true" />}
          </button>
          <button
            type="button"
            className="app-sidebar-menu"
            onClick={() => setMenuOpen((value) => !value)}
            aria-expanded={menuOpen}
            aria-controls="app-sidebar-panel"
            aria-label={menuOpen ? translate("Close menu") : translate("Open menu")}
          >
            {menuOpen ? <X aria-hidden="true" /> : <Menu aria-hidden="true" />}
          </button>
        </div>
        <div id="app-sidebar-panel" className="app-sidebar-panel">
          <WorkspaceNavigation
            page={page}
            locked={locked}
            onNavigate={(next) => {
              setMenuOpen(false);
              onNavigate(next);
            }}
          />
          <div className="app-sidebar-footer">
            <DesktopUpdates />
            <SessionStatus />
            <LanguagePicker />
            <div className="app-sidebar-actions">
              <ThemeToggle />
              <ClearDataButton disabled={busy} />
            </div>
          </div>
        </div>
      </header>
      <button
        type="button"
        className="app-sidebar-backdrop"
        tabIndex={-1}
        aria-hidden="true"
        onClick={() => setMenuOpen(false)}
      />
      <div className="app-body">{children}</div>
    </div>
  );
}
