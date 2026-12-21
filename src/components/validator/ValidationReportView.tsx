import { useState } from "react";
import { useTranslation } from "react-i18next";
import clsx from "clsx";
import type { ShapeCoverageEntry, ValidationReport, ValidationResultItem } from "@/validator-core";

function localName(iri: string | undefined): string {
  if (!iri) return "—";
  const cut = Math.max(iri.lastIndexOf("#"), iri.lastIndexOf("/"));
  return cut >= 0 ? iri.slice(cut + 1) : iri;
}

function severityTone(severity: ValidationResultItem["severity"]): string {
  if (severity === "Violation") return "text-ledger-rust";
  if (severity === "Warning") return "text-signal-dim";
  return "text-ink-400";
}

function ResultRow({ result }: { result: ValidationResultItem }) {
  const { t } = useTranslation("common");
  const [open, setOpen] = useState(false);

  return (
    <li className="border-b border-ink-50 last:border-b-0">
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-ink-50"
      >
        <span className={clsx("status-dot mt-1.5 shrink-0", severityTone(result.severity), "bg-current")} aria-hidden />
        <span className="min-w-0 flex-1">
          <span
            className={clsx(
              "block text-sm",
              result.messageSource === "engine" ? "italic text-ink-500" : "text-ink-800"
            )}
            title={result.messageSource === "engine" ? t("validator.engineMessageHint") : undefined}
          >
            {result.message || t("validator.noMessage")}
            {result.messageSource === "parentShape" && (
              <span className="ml-1.5 text-[11px] not-italic text-ink-400">{t("validator.messageFromParentShape")}</span>
            )}
          </span>
          <span className="term-id mt-0.5 block truncate text-xs text-ink-400">
            {localName(result.path)} · {t("validator.onNode")} {localName(result.focusNode)}
          </span>
        </span>
        <span className={clsx("term-id shrink-0 text-[11px] font-medium uppercase", severityTone(result.severity))}>
          {result.severity}
        </span>
      </button>
      {open && (
        <dl className="grid grid-cols-1 gap-x-6 gap-y-2 border-t border-ink-50 bg-ink-50 px-4 py-3 text-xs sm:grid-cols-2">
          <div>
            <dt className="text-ink-400">{t("validator.focusNode")}</dt>
            <dd className="term-id break-all text-ink-700">{result.focusNode || "—"}</dd>
          </div>
          <div>
            <dt className="text-ink-400">{t("validator.path")}</dt>
            <dd className="term-id break-all text-ink-700">{result.path || "—"}</dd>
          </div>
          <div>
            <dt className="text-ink-400">{t("validator.sourceShape")}</dt>
            <dd className="term-id break-all text-ink-700">{result.sourceShape || "—"}</dd>
          </div>
          <div>
            <dt className="text-ink-400">{t("validator.constraint")}</dt>
            <dd className="term-id break-all text-ink-700">{localName(result.sourceConstraintComponent)}</dd>
          </div>
          {result.value && (
            <div className="sm:col-span-2">
              <dt className="text-ink-400">{t("validator.offendingValue")}</dt>
              <dd className="term-id break-all text-ink-700">{result.value}</dd>
            </div>
          )}
          {result.engineMessage && (
            <div className="sm:col-span-2">
              <dt className="text-ink-400">{t("validator.engineMessage")}</dt>
              <dd className="text-ink-700">{result.engineMessage}</dd>
            </div>
          )}
          {result.shapeSource && (
            <div className="sm:col-span-2">
              <dt className="text-ink-400">{t("validator.shapeSource")}</dt>
              <dd>
                <pre className="term-id mt-1 max-h-80 overflow-auto rounded border border-ink-100 bg-white p-3 text-[11px] leading-relaxed text-ink-700">
                  {result.shapeSource}
                </pre>
              </dd>
            </div>
          )}
        </dl>
      )}
    </li>
  );
}

function describeTarget(target: ShapeCoverageEntry["targets"][number]): string {
  return `${target.kind} ${localName(target.value)}`;
}

function CoverageRow({ entry }: { entry: ShapeCoverageEntry }) {
  const { t } = useTranslation("common");
  const unmatched = entry.focusNodeCount === 0;
  return (
    <li className="flex items-baseline gap-3 py-1">
      <span className={clsx("term-id shrink-0 text-[11px]", unmatched ? "text-signal-dim" : "text-ledger-teal")}>
        {t("validator.coverageNodes", { count: entry.focusNodeCount })}
      </span>
      <span className="min-w-0 flex-1 text-ink-700" title={entry.shape}>
        {entry.name ?? localName(entry.shape)}
        <span className="term-id ml-2 text-ink-400">{entry.targets.map(describeTarget).join(", ")}</span>
      </span>
    </li>
  );
}

/**
 * Shows *how much* was actually validated. SHACL's conforms=true is also
 * returned when no shape selected any node, so this section — and the
 * "nothing checked" header state — is what makes a green result meaningful.
 */
function CoverageSection({ report }: { report: ValidationReport }) {
  const { t } = useTranslation("common");
  const { coverage } = report;
  const unmatched = coverage.shapes.filter((s) => s.focusNodeCount === 0);
  const [showAll, setShowAll] = useState(false);
  if (coverage.totalShapes === 0 && report.sparqlConstraintCount === 0) return null;

  return (
    <div className="border-t border-ink-100 px-4 py-3 text-xs">
      <p className="font-display text-[11px] font-semibold uppercase tracking-wide text-ink-400">
        {t("validator.coverageTitle")}
      </p>
      {report.sparqlConstraintCount > 0 && (
        <p className="mt-1.5 text-ink-500">{t("validator.sparqlEvaluated", { count: report.sparqlConstraintCount })}</p>
      )}
      {report.importedGraphs?.map((g) => (
        <p key={g.url} className="mt-1.5 break-all text-ink-500">
          {t("validator.importedShapes", { url: g.url, count: g.tripleCount })}
        </p>
      ))}
      {report.inferredTypeCount > 0 && (
        <p className="mt-1.5 text-ink-500">{t("validator.inferredTypes", { count: report.inferredTypeCount })}</p>
      )}
      {unmatched.length > 0 ? (
        <>
          <p className="mt-1.5 text-signal-dim">{t("validator.coverageUnmatched", { count: unmatched.length })}</p>
          <ul className="mt-1">
            {unmatched.map((entry) => (
              <CoverageRow key={entry.shape} entry={entry} />
            ))}
          </ul>
        </>
      ) : (
        <p className="mt-1.5 text-ink-500">{t("validator.coverageAllMatched")}</p>
      )}
      {coverage.matchedShapes > 0 && (
        <>
          <button onClick={() => setShowAll((v) => !v)} className="mt-2 text-ink-400 underline hover:text-ink-700">
            {showAll ? t("validator.coverageHide") : t("validator.coverageShow")}
          </button>
          {showAll && (
            <ul className="mt-1">
              {coverage.shapes
                .filter((s) => s.focusNodeCount > 0)
                .map((entry) => (
                  <CoverageRow key={entry.shape} entry={entry} />
                ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

export function ValidationReportView({ report }: { report: ValidationReport }) {
  const { t } = useTranslation("common");
  // conforms=true with zero focus nodes is vacuous: nothing was validated.
  const nothingChecked = report.conforms && report.coverage.totalFocusNodes === 0;
  const state: "ok" | "fail" | "empty" = nothingChecked ? "empty" : report.conforms ? "ok" : "fail";

  return (
    <div className="rounded border border-ink-100 bg-white">
      <div
        className={clsx(
          "flex flex-wrap items-center justify-between gap-3 border-b border-ink-100 px-4 py-3",
          state === "ok" && "bg-ledger-teal/5",
          state === "fail" && "bg-ledger-rust/5",
          state === "empty" && "bg-signal/5"
        )}
      >
        <div>
          <p
            className={clsx(
              "font-display text-sm font-semibold",
              state === "ok" && "text-ledger-teal",
              state === "fail" && "text-ledger-rust",
              state === "empty" && "text-signal-dim"
            )}
          >
            {state === "empty"
              ? t("validator.nothingChecked")
              : state === "ok"
                ? t("validator.conforms")
                : t("validator.doesNotConform")}
          </p>
          {state !== "empty" && (
            <p className="mt-0.5 text-xs text-ink-500">
              {t("validator.coverageSummary", {
                nodes: report.coverage.totalFocusNodes,
                matched: report.coverage.matchedShapes,
                total: report.coverage.totalShapes,
              })}
            </p>
          )}
        </div>
        <div className="flex gap-4 text-xs text-ink-500">
          <span className="text-ledger-rust">
            {report.counts.violations} {t("validator.violations")}
          </span>
          <span className="text-signal-dim">
            {report.counts.warnings} {t("validator.warnings")}
          </span>
          <span className="text-ink-400">
            {report.counts.infos} {t("validator.infos")}
          </span>
        </div>
      </div>

      {state === "empty" ? (
        <p className="px-4 py-4 text-sm text-signal-dim">
          {t("validator.nothingCheckedHint", { total: report.coverage.totalShapes })}
        </p>
      ) : report.results.length === 0 ? (
        <p className="px-4 py-6 text-sm text-ink-400">{t("validator.noResults")}</p>
      ) : (
        <ul>
          {report.results.map((r, i) => (
            <ResultRow key={i} result={r} />
          ))}
        </ul>
      )}

      <CoverageSection report={report} />
    </div>
  );
}
