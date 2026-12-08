import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Helmet } from "react-helmet-async";
import cytoscape, { type Core, type ElementDefinition, type EventObject, type StylesheetJson } from "cytoscape";
import fcose from "cytoscape-fcose";
import { sectorByCode } from "@/config/sectors";
import { domainDisplayLabel } from "@/config/domains";
import { useDomain, useDomainMetadata, useDomainTermsAtVersion, useDomains, useSectors } from "@/hooks/useRegistry";
import { buildVersionQuery, deprecatedVersionTags } from "@/lib/registryClient";
import { languagesIn, pickLocalized } from "@/lib/localized";
import { appendContentLanguage, CONTENT_LANG_PARAM, useContentLanguages } from "@/hooks/useContentLanguage";
import { buildOntologyGraph, classifyTerm, type GraphEdge, type GraphNode, type GraphNodeKind, type GraphEdgeKind } from "@/lib/ontologyGraph";
import { Breadcrumbs } from "@/components/Breadcrumbs";
import { ContentLanguageSelect } from "@/components/ContentLanguageSelect";
import { LoadingBlock, ErrorBlock } from "@/components/StateBlocks";
import type { Artifact } from "@/types/registry";

cytoscape.use(fcose);

type LayoutName = "fcose" | "breadthfirst" | "concentric" | "circle";

/** Palette mirrors tailwind.config.ts (ink / signal / ledger) so the graph reads as part of the app. */
const C = {
  ink900: "#12181F",
  ink700: "#26313C",
  ink500: "#4C5B67",
  ink400: "#71818C",
  ink300: "#9DABB4",
  ink200: "#C7D1D7",
  ink100: "#E6EBEE",
  ink50: "#F5F7F8",
  signal: "#C97A2B",
  signalDim: "#8A5620",
  signalBg: "#F7EADB",
  teal: "#2C7A73",
  tealBg: "#DDEFEC",
  moss: "#6B7A3A",
  mossBg: "#ECEFDD",
  rust: "#A64B3C",
  datatype: "#B5962E",
  datatypeBg: "#FBF3D5",
};

const FONT = '"IBM Plex Sans", system-ui, sans-serif';

const STYLE: StylesheetJson = [
  {
    selector: "node",
    style: {
      label: "data(label)",
      "font-family": FONT,
      "font-size": 11,
      color: C.ink900,
      "text-valign": "bottom",
      "text-halign": "center",
      "text-margin-y": 4,
      "text-wrap": "ellipsis",
      "text-max-width": "140px",
      "text-background-color": "#FFFFFF",
      "text-background-opacity": 0.75,
      "text-background-padding": "1px",
      "border-width": 1.5,
      "min-zoomed-font-size": 5,
      "transition-property": "opacity, border-width",
      "transition-duration": 120,
    },
  },
  {
    selector: 'node[kind = "class"]',
    style: { shape: "ellipse", width: "mapData(degree, 0, 20, 28, 64)", height: "mapData(degree, 0, 20, 28, 64)", "background-color": C.tealBg, "border-color": C.teal, "font-weight": 600, "font-size": 12 },
  },
  {
    selector: 'node[kind = "property"]',
    style: { shape: "round-rectangle", width: 16, height: 10, "background-color": C.signalBg, "border-color": C.signal, "font-size": 10, color: C.signalDim },
  },
  {
    selector: 'node[kind = "scheme"]',
    style: { shape: "round-hexagon", width: 34, height: 30, "background-color": C.mossBg, "border-color": C.moss, "font-weight": 600 },
  },
  {
    selector: 'node[kind = "concept"], node[kind = "individual"]',
    style: { shape: "ellipse", width: 12, height: 12, "background-color": "#FFFFFF", "border-color": C.moss, "font-size": 9, color: C.ink700 },
  },
  {
    selector: 'node[kind = "datatype"]',
    style: { shape: "rectangle", width: 14, height: 9, "background-color": C.datatypeBg, "border-color": C.datatype, "font-size": 9, "font-family": '"IBM Plex Mono", ui-monospace, monospace', color: C.ink500 },
  },
  {
    selector: 'node[kind = "external"]',
    style: { shape: "ellipse", width: 22, height: 22, "background-color": C.ink50, "border-color": C.ink400, "border-style": "dashed", color: C.ink500, "font-style": "italic" },
  },
  { selector: "node[?deprecated]", style: { "border-color": C.rust, "border-style": "double", "border-width": 3 } },

  {
    selector: "edge",
    style: {
      width: 1.2,
      "curve-style": "bezier",
      "line-color": C.ink300,
      "target-arrow-color": C.ink300,
      "target-arrow-shape": "vee",
      "arrow-scale": 0.8,
      "font-family": FONT,
      "font-size": 9,
      color: C.signalDim,
      "transition-property": "opacity, width",
      "transition-duration": 120,
    },
  },
  { selector: 'edge[kind = "subClassOf"], edge[kind = "subPropertyOf"]', style: { "line-color": C.ink500, "target-arrow-color": C.ink500, "target-arrow-shape": "triangle", "target-arrow-fill": "hollow", "arrow-scale": 1.1 } },
  { selector: 'edge[kind = "domain"]', style: { "line-color": C.signal, "target-arrow-color": C.signal, "line-style": "dashed", "target-arrow-shape": "none" } },
  { selector: 'edge[kind = "range"]', style: { "line-color": C.signal, "target-arrow-color": C.signal } },
  {
    selector: 'edge[kind = "property"]',
    style: {
      label: "data(label)",
      "line-color": C.signal,
      "target-arrow-color": C.signal,
      width: 1.6,
      "text-rotation": "autorotate",
      "text-background-color": "#FFFFFF",
      "text-background-opacity": 0.9,
      "text-background-padding": "2px",
      "text-wrap": "ellipsis",
      "text-max-width": "120px",
    },
  },
  { selector: 'edge[kind = "instanceOf"]', style: { "line-color": C.moss, "target-arrow-color": C.moss, "line-style": "dotted" } },
  { selector: 'edge[kind = "inScheme"]', style: { "line-color": C.mossBg, "target-arrow-color": C.moss, "line-style": "dotted", "target-arrow-shape": "circle", "arrow-scale": 0.5 } },
  { selector: 'edge[kind = "broader"], edge[kind = "narrower"], edge[kind = "related"]', style: { "line-color": C.moss, "target-arrow-color": C.moss } },
  { selector: 'edge[kind = "equivalent"]', style: { "line-color": C.teal, "line-style": "dashed", "target-arrow-shape": "none", "source-arrow-shape": "none", width: 2 } },
  { selector: 'edge[kind = "seeAlso"], edge[kind = "usedWithLinkType"]', style: { "line-color": C.ink200, "target-arrow-color": C.ink200, "line-style": "dashed", width: 1 } },

  { selector: ".faded", style: { opacity: 0.12 } },
  { selector: "node.hover, node.match", style: { "border-width": 3, "border-color": C.signal, "z-index": 10 } },
  { selector: "edge.hover", style: { width: 2.6, "z-index": 10 } },
  { selector: "node.match", style: { "background-color": C.signalBg, "font-weight": 700 } },
];

const NODE_KINDS: GraphNodeKind[] = ["class", "property", "scheme", "concept", "individual", "datatype", "external"];
const EDGE_KINDS: GraphEdgeKind[] = [
  "subClassOf",
  "subPropertyOf",
  "domain",
  "range",
  "property",
  "instanceOf",
  "inScheme",
  "broader",
  "narrower",
  "related",
  "equivalent",
  "seeAlso",
  "usedWithLinkType",
];

function layoutOptions(name: LayoutName, nodeCount: number): cytoscape.LayoutOptions {
  const animate = nodeCount < 250;
  switch (name) {
    case "breadthfirst":
      return { name, directed: true, spacingFactor: 1.15, padding: 30, animate, animationDuration: 400 } as cytoscape.LayoutOptions;
    case "concentric":
      return {
        name,
        padding: 30,
        minNodeSpacing: 18,
        concentric: (n: cytoscape.NodeSingular) => n.degree(false),
        levelWidth: () => 2,
        animate,
        animationDuration: 400,
      } as cytoscape.LayoutOptions;
    case "circle":
      return { name, padding: 30, animate, animationDuration: 400 } as cytoscape.LayoutOptions;
    default:
      return {
        name: "fcose",
        quality: "proof",
        randomize: true,
        animate,
        animationDuration: 600,
        padding: 30,
        nodeDimensionsIncludeLabels: true,
        nodeRepulsion: () => 9000,
        idealEdgeLength: (e: cytoscape.EdgeSingular) => (e.data("kind") === "property" ? 160 : 70),
        edgeElasticity: () => 0.45,
        gravity: 0.3,
        numIter: 2500,
      } as unknown as cytoscape.LayoutOptions;
  }
}

interface HoverInfo {
  x: number;
  y: number;
  title: string;
  subtitle?: string;
  description?: string;
  action?: string;
}

export function OntologyGraphPage() {
  const { domainSlug = "" } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const { t } = useTranslation(["common", "sectors", "errors"]);
  const contentLanguages = useContentLanguages();

  const status = (searchParams.get("status") as Artifact["status"]) || "current";
  const { data: manifest, isLoading, isError, domain } = useDomain(domainSlug);
  const versionTags = domain ? deprecatedVersionTags(domain) : [];
  const versionTag = status === "deprecated" ? searchParams.get("v") ?? versionTags[0] : undefined;
  const termsQuery = useDomainTermsAtVersion(domain, status, versionTag);
  const meta = useDomainMetadata(domain);
  const sectorsQuery = useSectors();
  const domainsQuery = useDomains();

  const [propertiesAsEdges, setPropertiesAsEdges] = useState(false);
  const [includeIndividuals, setIncludeIndividuals] = useState(false);
  const [includeExternal, setIncludeExternal] = useState(true);
  const [includeAnnotations, setIncludeAnnotations] = useState(false);
  const [layout, setLayout] = useState<LayoutName>("fcose");
  const [query, setQuery] = useState("");
  const [hover, setHover] = useState<HoverInfo | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const wrapperRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const cyRef = useRef<Core | null>(null);

  const graph = useMemo(
    () =>
      buildOntologyGraph(termsQuery.data ?? [], {
        propertiesAsEdges,
        includeIndividuals,
        includeExternal,
        includeAnnotations,
        languages: contentLanguages,
        knownDomains: manifest?.domains ?? [],
      }),
    [termsQuery.data, propertiesAsEdges, includeIndividuals, includeExternal, includeAnnotations, contentLanguages, manifest]
  );

  const availableLanguages = useMemo(
    () => languagesIn(...(termsQuery.data ?? []).flatMap((term) => [term.labels, term.descriptions])),
    [termsQuery.data]
  );

  // Code-list values / individuals hidden by default — shown as a count so it's clear they exist.
  const hiddenIndividuals = useMemo(
    () => (includeIndividuals ? 0 : (termsQuery.data ?? []).filter((term) => ["concept", "individual"].includes(classifyTerm(term))).length),
    [termsQuery.data, includeIndividuals]
  );

  // Query string carried into every term link, so the detail view opens at the same version/language.
  const termQueryString = appendContentLanguage(buildVersionQuery(status, versionTag), searchParams.get(CONTENT_LANG_PARAM));

  // Latest navigation callbacks, read from inside Cytoscape event handlers (which are bound once per instance).
  const openRef = useRef<(data: { termLocalName?: string; otherDomain?: GraphNode["otherDomain"]; externalUrl?: string }) => void>(() => {});
  openRef.current = (data) => {
    if (data.termLocalName) navigate(`/${domainSlug}/${data.termLocalName}${termQueryString}`);
    else if (data.otherDomain) navigate(`/${data.otherDomain.slug}/${data.otherDomain.localName}${appendContentLanguage("", searchParams.get(CONTENT_LANG_PARAM))}`);
    else if (data.externalUrl) window.open(data.externalUrl, "_blank", "noopener,noreferrer");
  };
  const actionLabelRef = useRef<(data: { termLocalName?: string; otherDomain?: GraphNode["otherDomain"]; externalUrl?: string }) => string | undefined>(() => undefined);
  actionLabelRef.current = (data) =>
    data.termLocalName
      ? t("graph.clickToOpen")
      : data.otherDomain
        ? t("graph.clickToOpenOtherDomain", { domain: data.otherDomain.slug })
        : data.externalUrl
          ? t("graph.clickToOpenExternal")
          : undefined;
  const kindLabelRef = useRef<(kind: string) => string>((k) => k);
  kindLabelRef.current = (kind) => t(`graph.kind.${kind}`);

  // (Re)build the Cytoscape instance whenever the graph model changes.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || graph.nodes.length === 0) return;

    const degree = new Map<string, number>();
    for (const e of graph.edges) {
      degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
      degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
    }
    const elements: ElementDefinition[] = [
      ...graph.nodes.map((n) => ({
        group: "nodes" as const,
        data: { ...n, degree: degree.get(n.id) ?? 0, clickable: Boolean(n.termLocalName || n.otherDomain || n.externalUrl) },
      })),
      ...graph.edges.map((e: GraphEdge) => ({ group: "edges" as const, data: { ...e, clickable: Boolean(e.termLocalName) } })),
    ];

    const cy = cytoscape({
      container,
      elements,
      style: STYLE,
      minZoom: 0.08,
      maxZoom: 3,
      boxSelectionEnabled: false,
      autoungrabify: false,
    });
    cyRef.current = cy;
    cy.layout(layoutOptions(layout, graph.nodes.length)).run();

    const clearHover = () => {
      cy.elements().removeClass("faded hover");
      setHover(null);
      container.style.cursor = "default";
    };

    cy.on("mouseover", "node, edge", (evt: EventObject) => {
      const el = evt.target as cytoscape.SingularElementArgument;
      const neighbourhood = el.isNode() ? el.closedNeighborhood() : el.union(el.connectedNodes());
      cy.elements().addClass("faded");
      neighbourhood.removeClass("faded");
      el.addClass("hover");
      const data = el.data();
      const pos = evt.renderedPosition ?? { x: 0, y: 0 };
      const kindText = kindLabelRef.current(data.kind);
      setHover({
        x: pos.x,
        y: pos.y,
        title: data.label ?? kindText,
        subtitle: [kindText, data.typeHint && data.typeHint !== data.label ? data.typeHint : undefined, data.termLocalName].filter(Boolean).join(" · "),
        description: data.description,
        action: actionLabelRef.current(data),
      });
      if (data.clickable) container.style.cursor = "pointer";
    });
    cy.on("mouseout", "node, edge", clearHover);
    cy.on("tap", "node, edge", (evt: EventObject) => openRef.current(evt.target.data()));
    cy.on("tap", (evt: EventObject) => {
      if (evt.target === cy) clearHover();
    });
    cy.on("pan zoom", () => setHover(null));

    return () => {
      cy.destroy();
      cyRef.current = null;
    };
    // `layout` is applied separately below without rebuilding the whole graph.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph]);

  // Switching layout only re-runs the layout.
  const firstLayoutRun = useRef(true);
  useEffect(() => {
    if (firstLayoutRun.current) {
      firstLayoutRun.current = false;
      return;
    }
    const cy = cyRef.current;
    if (cy) cy.layout(layoutOptions(layout, cy.nodes().length)).run();
  }, [layout]);

  // Search: highlight matching nodes and zoom to them.
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy) return;
    cy.nodes().removeClass("match");
    const q = query.trim().toLowerCase();
    if (!q) return;
    const matches = cy.nodes().filter((n) => {
      const d = n.data();
      return [d.label, d.termLocalName, d.iri].some((v) => typeof v === "string" && v.toLowerCase().includes(q));
    });
    matches.addClass("match");
    if (matches.length > 0) cy.animate({ fit: { eles: matches.closedNeighborhood(), padding: 60 } }, { duration: 300 });
  }, [query, graph]);

  // Keep the canvas sized correctly when toggling fullscreen.
  useEffect(() => {
    const onChange = () => {
      setIsFullscreen(document.fullscreenElement === wrapperRef.current);
      window.setTimeout(() => {
        cyRef.current?.resize();
        cyRef.current?.fit(undefined, 30);
      }, 50);
    };
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void wrapperRef.current?.requestFullscreen?.();
  };

  const zoomBy = (factor: number) => {
    const cy = cyRef.current;
    if (!cy) return;
    cy.zoom({ level: cy.zoom() * factor, renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 } });
  };

  const exportPng = () => {
    const cy = cyRef.current;
    if (!cy) return;
    const uri = cy.png({ full: true, scale: 2, bg: "#FFFFFF" });
    const a = document.createElement("a");
    a.href = uri;
    a.download = `${domainSlug}-ontology-graph.png`;
    a.click();
  };

  const setStatus = (s: Artifact["status"]) => {
    const next = new URLSearchParams(searchParams);
    if (s === "current") next.delete("status");
    else next.set("status", s);
    next.delete("v");
    setSearchParams(next, { replace: true });
  };

  if (isLoading) return <LoadingBlock />;
  if (isError) return <ErrorBlock title={t("manifestLoadFailed", { ns: "errors" })} />;
  if (!manifest || !domain) return <ErrorBlock title={t("domainNotFound", { ns: "errors", slug: domainSlug })} />;

  const sector = domain.sectorCode ? sectorByCode(sectorsQuery.data ?? [], domain.sectorCode) : undefined;
  const domainLabel = domainDisplayLabel(domainsQuery.data ?? [], domain.slug, domain.label);
  const title = pickLocalized(meta.data?.titles, contentLanguages)?.text ?? meta.data?.title ?? domainLabel;
  const backToDomain = `/${domain.slug}${appendContentLanguage("", searchParams.get(CONTENT_LANG_PARAM))}`;

  const availableStatuses: Artifact["status"][] = ["current", "staging"];
  if (domain.artifacts.some((a) => a.status === "deprecated")) availableStatuses.push("deprecated");

  const presentNodeKinds = NODE_KINDS.filter((k) => graph.nodes.some((n) => n.kind === k));
  const presentEdgeKinds = EDGE_KINDS.filter((k) => graph.edges.some((e) => e.kind === k));

  return (
    <div>
      <Helmet>
        <title>{`${t("graph.title")} — ${domainLabel} — ${t("app.title")}`}</title>
      </Helmet>
      <Breadcrumbs
        items={[
          { label: t("breadcrumb.home"), to: "/" },
          ...(sector ? [{ label: t(`sector.${sector.codeValue}`, { ns: "sectors" }), to: `/sector/${sector.codeValue.toLowerCase()}` }] : []),
          { label: domainLabel, to: backToDomain },
          { label: t("graph.title") },
        ]}
      />

      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-semibold text-ink-900">{title}</h1>
          <p className="mt-1 text-[14px] text-ink-500">{t("graph.subtitle")}</p>
          <p className="term-id mt-1 text-xs text-ink-400">
            {t("graph.stats", { nodes: graph.nodes.length, edges: graph.edges.length })}
            {hiddenIndividuals > 0 && <> · {t("graph.hiddenIndividuals", { count: hiddenIndividuals })}</>}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <ContentLanguageSelect languages={availableLanguages} />
          <div className="flex gap-1 rounded border border-ink-100 bg-white p-1 text-xs">
            {availableStatuses.map((s) => (
              <button
                key={s}
                onClick={() => setStatus(s)}
                className={`rounded-sm px-2.5 py-1 font-medium ${status === s ? "bg-ink-900 text-ink-50" : "text-ink-500 hover:bg-ink-50"}`}
              >
                {t(`status.${s}`)}
              </button>
            ))}
          </div>
          <Link
            to={backToDomain}
            className="rounded border border-ink-200 bg-white px-3 py-1.5 text-xs font-medium text-ink-700 hover:border-ink-400"
          >
            ← {t("graph.backToList")}
          </Link>
        </div>
      </div>

      <div
        ref={wrapperRef}
        className={`mt-6 overflow-hidden rounded border border-ink-100 bg-white shadow-card ${isFullscreen ? "flex flex-col" : ""}`}
      >
        {/* Toolbar */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-ink-100 bg-ink-50/60 px-3 py-2 text-xs text-ink-600">
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("graph.searchPlaceholder") ?? ""}
            aria-label={t("graph.searchPlaceholder") ?? ""}
            className="w-52 rounded border border-ink-200 bg-white px-2.5 py-1 text-sm outline-none focus:border-signal"
          />
          <label className="flex items-center gap-1.5">
            <span className="text-ink-400">{t("graph.layout")}</span>
            <select
              value={layout}
              onChange={(e) => setLayout(e.target.value as LayoutName)}
              className="rounded border border-ink-200 bg-white px-1.5 py-1 text-xs text-ink-700"
            >
              {(["fcose", "breadthfirst", "concentric", "circle"] as LayoutName[]).map((l) => (
                <option key={l} value={l}>
                  {t(`graph.layouts.${l}`)}
                </option>
              ))}
            </select>
          </label>
          <Toggle checked={propertiesAsEdges} onChange={setPropertiesAsEdges} label={t("graph.propertiesAsEdges")} />
          <Toggle checked={includeIndividuals} onChange={setIncludeIndividuals} label={t("graph.showIndividuals")} />
          <Toggle checked={includeExternal} onChange={setIncludeExternal} label={t("graph.showExternal")} />
          <Toggle checked={includeAnnotations} onChange={setIncludeAnnotations} label={t("graph.showAnnotations")} />
          <div className="ml-auto flex items-center gap-1">
            <ToolButton onClick={() => zoomBy(1.25)} label={t("graph.zoomIn")}>+</ToolButton>
            <ToolButton onClick={() => zoomBy(0.8)} label={t("graph.zoomOut")}>−</ToolButton>
            <ToolButton onClick={() => cyRef.current?.animate({ fit: { eles: cyRef.current.elements(), padding: 30 } }, { duration: 300 })} label={t("graph.fit")}>
              ⤢
            </ToolButton>
            <ToolButton onClick={() => cyRef.current?.layout(layoutOptions(layout, cyRef.current.nodes().length)).run()} label={t("graph.relayout")}>
              ↻
            </ToolButton>
            <ToolButton onClick={exportPng} label={t("graph.exportPng")}>PNG</ToolButton>
            <ToolButton onClick={toggleFullscreen} label={isFullscreen ? t("graph.exitFullscreen") : t("graph.fullscreen")}>
              {isFullscreen ? "✕" : "⛶"}
            </ToolButton>
          </div>
        </div>

        {/* Canvas */}
        <div className={`relative ${isFullscreen ? "flex-1" : "h-[70vh] min-h-[480px]"}`}>
          {termsQuery.isLoading && (
            <div className="absolute inset-0 grid place-items-center">
              <LoadingBlock />
            </div>
          )}
          {termsQuery.isError && (
            <div className="p-6">
              <ErrorBlock title={t("domainLoadFailed", { ns: "errors" })} />
            </div>
          )}
          {termsQuery.data && graph.nodes.length === 0 && (
            <p className="p-6 text-sm text-ink-400">{t("graph.empty", { status: t(`status.${status}`) })}</p>
          )}
          <div ref={containerRef} className="absolute inset-0" data-testid="ontology-graph" />

          {hover && (
            <div
              className="pointer-events-none absolute z-10 rounded border border-ink-200 bg-white/95 px-3 py-2 text-xs shadow-card"
              style={tooltipPosition(hover, containerRef.current)}
            >
              <p className="font-display text-[13px] font-semibold text-ink-900">{hover.title}</p>
              {hover.subtitle && <p className="term-id mt-0.5 text-[11px] text-ink-400">{hover.subtitle}</p>}
              {hover.description && <p className="mt-1 line-clamp-4 leading-relaxed text-ink-600">{hover.description}</p>}
              {hover.action && <p className="mt-1.5 font-medium text-signal-dim">{hover.action}</p>}
            </div>
          )}
        </div>

        {/* Legend */}
        {(presentNodeKinds.length > 0 || presentEdgeKinds.length > 0) && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-ink-100 px-3 py-2 text-[11px] text-ink-500">
            <span className="font-medium uppercase tracking-wide text-ink-400">{t("graph.legend")}</span>
            {presentNodeKinds.map((k) => (
              <span key={k} className="flex items-center gap-1.5">
                <NodeSwatch kind={k} />
                {t(`graph.kind.${k}`)}
              </span>
            ))}
            {presentEdgeKinds.map((k) => (
              <span key={k} className="flex items-center gap-1.5">
                <EdgeSwatch kind={k} />
                {t(`graph.edge.${k}`)}
              </span>
            ))}
          </div>
        )}
      </div>
      <p className="mt-2 text-xs text-ink-400">{t("graph.hint")}</p>
    </div>
  );
}

const TOOLTIP_WIDTH = 320;
const TOOLTIP_HEIGHT = 150;

/** Places the tooltip beside the cursor, flipping left/up near the canvas edges so it never covers the hovered element. */
function tooltipPosition(hover: HoverInfo, container: HTMLElement | null): CSSProperties {
  const width = container?.clientWidth ?? 1000;
  const height = container?.clientHeight ?? 700;
  const left = hover.x + 16 + TOOLTIP_WIDTH > width ? Math.max(4, hover.x - 16 - TOOLTIP_WIDTH) : hover.x + 16;
  const top = hover.y + 16 + TOOLTIP_HEIGHT > height ? Math.max(4, hover.y - 16 - TOOLTIP_HEIGHT) : hover.y + 16;
  return { left, top, width: TOOLTIP_WIDTH };
}

function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <label className="flex cursor-pointer select-none items-center gap-1.5">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="accent-[#C97A2B]" />
      {label}
    </label>
  );
}

function ToolButton({ onClick, label, children }: { onClick: () => void; label: string; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      className="min-w-[28px] rounded border border-ink-200 bg-white px-1.5 py-0.5 text-xs font-medium text-ink-700 hover:border-signal hover:text-signal-dim"
    >
      {children}
    </button>
  );
}

function NodeSwatch({ kind }: { kind: GraphNodeKind }) {
  const style: Record<GraphNodeKind, CSSProperties> = {
    class: { background: C.tealBg, border: `1.5px solid ${C.teal}`, borderRadius: "50%", width: 12, height: 12 },
    property: { background: C.signalBg, border: `1.5px solid ${C.signal}`, borderRadius: 3, width: 14, height: 9 },
    scheme: { background: C.mossBg, border: `1.5px solid ${C.moss}`, borderRadius: 3, width: 12, height: 12 },
    concept: { background: "#fff", border: `1.5px solid ${C.moss}`, borderRadius: "50%", width: 9, height: 9 },
    individual: { background: "#fff", border: `1.5px solid ${C.moss}`, borderRadius: "50%", width: 9, height: 9 },
    datatype: { background: C.datatypeBg, border: `1.5px solid ${C.datatype}`, width: 14, height: 9 },
    external: { background: C.ink50, border: `1.5px dashed ${C.ink400}`, borderRadius: "50%", width: 12, height: 12 },
  };
  return <span aria-hidden className="inline-block" style={style[kind]} />;
}

function EdgeSwatch({ kind }: { kind: GraphEdgeKind }) {
  const colour: Partial<Record<GraphEdgeKind, string>> = {
    subClassOf: C.ink500,
    subPropertyOf: C.ink500,
    domain: C.signal,
    range: C.signal,
    property: C.signal,
    instanceOf: C.moss,
    inScheme: C.moss,
    broader: C.moss,
    narrower: C.moss,
    related: C.moss,
    equivalent: C.teal,
  };
  const dash = kind === "domain" || kind === "equivalent" || kind === "seeAlso" || kind === "usedWithLinkType" ? "4 3" : kind === "instanceOf" || kind === "inScheme" ? "1.5 2.5" : undefined;
  const c = colour[kind] ?? C.ink300;
  const hollow = kind === "subClassOf" || kind === "subPropertyOf";
  return (
    <svg aria-hidden width="26" height="8" viewBox="0 0 26 8">
      <line x1="1" y1="4" x2="19" y2="4" stroke={c} strokeWidth="1.5" strokeDasharray={dash} />
      {kind !== "domain" && kind !== "equivalent" && (
        <path d="M19 1 L25 4 L19 7 Z" fill={hollow ? "#fff" : c} stroke={c} strokeWidth="1" />
      )}
    </svg>
  );
}
