import { useMemo, useState } from "react";
import { Copy, ListTree, FileJson } from "lucide-react";
import { getLanguage, translate, useLanguage } from "@/i18n";
import { flattenPlan, type QueryPlan } from "@/lib/sqlExplain";
import { Button } from "./ui/button";

const format = (value: number | undefined, digits = 2) =>
  value === undefined
    ? ""
    : value.toLocaleString(getLanguage(), { maximumFractionDigits: Number.isInteger(value) ? 0 : digits });

/** An execution plan as an indented tree, each step with its share of the total cost or time. */
export function SqlPlanView({ plan }: { plan: QueryPlan }) {
  useLanguage();
  const [raw, setRaw] = useState(false);
  const [copied, setCopied] = useState(false);
  const rows = useMemo(() => flattenPlan(plan.roots), [plan]);
  // Bars compare each step with the most expensive one: by time when measured, else by cost.
  const measure = (node: (typeof rows)[number]["node"]) => (plan.analyzed ? node.actualMs : node.cost);
  const top = Math.max(0, ...rows.map(({ node }) => measure(node) ?? 0));
  const timed = rows.some(({ node }) => node.actualMs !== undefined);
  return (
    <div className="sql-plan">
      <div className="sql-result-tools">
        <span>
          {translate(plan.analyzed ? "Measured plan: the statement was run" : "Estimated plan: the statement was not run")}
        </span>
        <Button size="sm" variant={raw ? "outline" : "secondary"} aria-pressed={!raw} onClick={() => setRaw(false)}>
          <ListTree /> {translate("Tree")}
        </Button>
        <Button size="sm" variant={raw ? "secondary" : "outline"} aria-pressed={raw} onClick={() => setRaw(true)}>
          <FileJson /> {translate("Raw")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() =>
            void navigator.clipboard.writeText(plan.raw).then(
              () => setCopied(true),
              () => setCopied(false),
            )
          }
        >
          <Copy /> {translate(copied ? "Copied" : "Copy")}
        </Button>
      </div>
      {raw || !rows.length ? (
        <pre className="sql-plan-raw">{plan.raw}</pre>
      ) : (
        <div className="sql-plan-scroll">
          <table className="sql-plan-table">
            <thead>
              <tr>
                <th>{translate("Step")}</th>
                <th>{translate("Estimated rows")}</th>
                <th>{translate("Cost")}</th>
                {timed && <th>{translate("Actual rows")}</th>}
                {timed && <th>{translate("Time, ms")}</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map(({ node, depth }, index) => {
                const share = top > 0 ? (measure(node) ?? 0) / top : 0;
                return (
                  <tr key={index}>
                    <td>
                      <div className="sql-plan-step" style={{ paddingInlineStart: depth * 18 }}>
                        <span className="sql-plan-bar" style={{ width: Math.round(share * 100) + "%" }} aria-hidden="true" />
                        <strong>{node.label}</strong>
                        {node.object && <code>{node.object}</code>}
                        {node.details.map((detail, i) => (
                          <small key={i}>{detail}</small>
                        ))}
                      </div>
                    </td>
                    <td>{format(node.rows)}</td>
                    <td>{format(node.cost)}</td>
                    {timed && <td>{format(node.actualRows)}</td>}
                    {timed && <td>{format(node.actualMs, 3)}</td>}
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!!plan.summary.length && (
            <p className="sql-notice">{plan.summary.join(" · ")}</p>
          )}
        </div>
      )}
    </div>
  );
}
