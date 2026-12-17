import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { Check, Database, FileText, GitBranch, Rows3 } from "lucide-react";
import { getLanguage, translate } from "@/i18n";
import { useNativeTarget } from "@/lib/nativeTarget";
import type {
  ParseMultipleResult,
  DbfRelationshipGraph,
} from "@/api/api.types";
const LABELS = {
  redis: "Redis",
  mysql: "MySQL",
  mongo: "MongoDB",
  postgres: "PostgreSQL",
  mssql: "MSSQL",
};
function savedEngine(): keyof typeof LABELS {
  try {
    const value = localStorage.getItem("dbf-inspector:export-target");
    if (value && Object.hasOwn(LABELS, value)) return value as keyof typeof LABELS;
  } catch {
    /* Storage unavailable. */
  }
  return "mysql";
}
const SECTIONS = ["destination", "source", "review", "transfer"] as const;
type Section = (typeof SECTIONS)[number];

/** Highlights the step whose section is at the top of the viewport while the page scrolls. */
function useCurrentSection(active: boolean, sessionKey: string | null): Section {
  const [current, setCurrent] = useState<Section>("source");
  useEffect(() => {
    if (!active) return;
    const update = () => {
      const line = 140;
      let found: Section = "source";
      for (const id of SECTIONS) {
        if (id === "destination") continue;
        const element = document.getElementById(id);
        if (element && element.getBoundingClientRect().top <= line) found = id;
      }
      // At the very bottom the last step is the one being read, even if it is short.
      if (
        window.innerHeight + window.scrollY >=
          document.documentElement.scrollHeight - 4 &&
        document.getElementById("transfer")
      )
        found = "transfer";
      setCurrent(found);
    };
    update();
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [active, sessionKey]);
  return current;
}

export function WorkspaceOverview({
  session,
  graph,
  working,
  visible,
  actions,
}: {
  session: ParseMultipleResult | null;
  graph: DbfRelationshipGraph | null;
  working: boolean;
  visible: boolean;
  actions?: ReactNode;
}) {
  const target = useNativeTarget();
  const engine = target.active ?? savedEngine();
  const server = target.servers[engine];
  const records =
    session?.files.reduce((count, file) => count + file.totalRecords, 0) ?? 0;
  const links =
    graph?.relationships.filter((link) => !link.disabled).length ?? 0;
  const format = (value: number) => value.toLocaleString(getLanguage());
  const current = useCurrentSection(visible && !!session, session?.sessionId ?? null);
  const steps: {
    number: string;
    id: Section;
    label: string;
    detail: string;
    enabled: boolean;
    done: boolean;
  }[] = [
    {
      number: "01",
      id: "destination",
      label: translate("Database"),
      detail: server ? LABELS[engine] : translate("Optional"),
      enabled: true,
      done: !!server,
    },
    {
      number: "02",
      id: "source",
      label: translate("Source data"),
      detail: session
        ? translate("Session opened")
        : translate("Choose files"),
      enabled: true,
      done: !!session,
    },
    {
      number: "03",
      id: "review",
      label: translate("Verification"),
      detail: session ? translate("Relationships") : translate("After uploading"),
      enabled: !!session,
      done: false,
    },
    {
      number: "04",
      id: "transfer",
      label: translate("Transfer"),
      detail: session ? LABELS[engine] : translate("After uploading"),
      enabled: !!session,
      done: false,
    },
  ];
  const jump = (event: MouseEvent<HTMLAnchorElement>, id: Section) => {
    const element = document.getElementById(id);
    if (!element) return;
    event.preventDefault();
    const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    element.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
    history.replaceState(null, "", "#" + id);
  };
  return (
    <>
      <header className="workspace-intro workspace-files-intro">
        <div className="min-w-0">
          <h2>{translate("Table files")}</h2>
          <p className="workspace-description">
            {translate(
              "Add tables, review the data and choose a destination database.",
            )}
          </p>
        </div>
        <div className="workspace-intro-actions">
          <span className={"workspace-status " + (session ? "is-ready" : "")}>
            <span
              className={
                working
                  ? "workspace-status-dot is-working"
                  : "workspace-status-dot"
              }
            />
            {working
              ? translate("Uploading and reading…")
              : session
                ? translate("Session opened")
                : translate("Waiting for files")}
          </span>
          {actions}
        </div>
      </header>
      {session && (
        <dl
          className="workspace-metrics"
          aria-label={translate("Session summary")}
        >
          {[
            {
              icon: FileText,
              label: translate("Tables"),
              value: format(session.files.length),
            },
            {
              icon: Rows3,
              label: translate("Records (count)"),
              value: format(records),
            },
            {
              icon: GitBranch,
              label: translate("Active relationships"),
              value: format(links),
            },
            {
              icon: Database,
              label: translate("Destination DBMS"),
              value: LABELS[engine],
            },
          ].map((metric) => (
            <div key={metric.label} className="workspace-metric">
              <dt>
                <metric.icon size={13} aria-hidden="true" />
                {metric.label}
              </dt>
              <dd>{metric.value}</dd>
            </div>
          ))}
        </dl>
      )}
      <nav className="workspace-steps" aria-label={translate("Workflow")}>
        {steps.map((step) => {
          const isCurrent = !!session && step.id === current;
          return (
            <a
              key={step.number}
              href={step.enabled ? "#" + step.id : undefined}
              aria-disabled={!step.enabled}
              aria-current={isCurrent ? "step" : undefined}
              onClick={step.enabled ? (event) => jump(event, step.id) : undefined}
              className={
                step.enabled ? "workspace-step" : "workspace-step is-disabled"
              }
            >
              <span
                className={
                  "workspace-step-number " + (step.done ? "is-done" : "")
                }
              >
                {step.done ? <Check size={13} /> : step.number}
              </span>
              <span className="min-w-0">
                <strong>{step.label}</strong>
                <small>{step.detail}</small>
              </span>
            </a>
          );
        })}
      </nav>
    </>
  );
}
