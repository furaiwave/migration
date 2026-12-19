import { translate } from "@/i18n";
import { navigationGroups } from "@/lib/navigationGroups";
import { dbfEditAvailable } from "@/lib/desktopBridge";
import {
  followWorkspaceLink,
  workspaceHref,
  type WorkspacePage,
} from "@/lib/workspaceNavigation";

export function WorkspaceNavigation({
  page,
  locked,
  onNavigate,
}: {
  page: WorkspacePage;
  locked: boolean;
  onNavigate: (page: WorkspacePage) => void;
}) {
  return (
    <div className="workspace-navigation-shell">
      <nav
        className="workspace-navigation"
        aria-label={translate("Main navigation")}
      >
        {navigationGroups.map((group, index) => (
          <div key={group.label ?? index} className="workspace-navigation-group">
            {group.label && (
              <p className="workspace-navigation-label">
                {translate(group.label)}
              </p>
            )}
            {group.items.filter((item) => !item.desktopOnly || dbfEditAvailable()).map(({ page: next, icon: Icon, label }) => (
              <a
                key={next}
                href={workspaceHref(next)}
                data-workspace-link={next}
                aria-current={page === next ? "page" : undefined}
                aria-disabled={locked || undefined}
                tabIndex={locked ? -1 : undefined}
                title={translate(label)}
                onClick={(event) =>
                  followWorkspaceLink(event, next, locked, onNavigate)
                }
              >
                <Icon aria-hidden="true" />{" "}
                <span className="workspace-navigation-text">
                  {translate(label)}
                </span>
              </a>
            ))}
          </div>
        ))}
      </nav>
      {locked && (
        <p role="status" className="workspace-navigation-notice">
          {translate(
            "Navigation is available after the current operation finishes.",
          )}
        </p>
      )}
    </div>
  );
}
