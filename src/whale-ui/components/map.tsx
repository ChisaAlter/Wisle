import { t } from "./locale";
import React, { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { reactive, useIsStreaming, useStateField } from "@whale-ui/react";
import { loadMapEngine, type MapController } from "../genui/client/map-lazy.ts";
import type { GenuiMap } from "../genui/client/spec.ts";
import { define, Feedback, Glyph } from "./common";

export type MarkerInfo = { label: string; lat: number; lng: number; category?: string; icon?: string };
export const MapMarker = define("MapMarker", { label: z.string(), lat: z.number(), lng: z.number(), category: z.string().optional(), icon: z.string().optional() }, "Map location with label, latitude, longitude and optional category/emoji.", p => <span className="whale-map-location">{p.icon ?? "📍"} {p.label}</span>);
export function markerData(value: any): MarkerInfo | null {
  const p = value?.props ?? value;
  return p && typeof p.label === "string" && typeof p.lat === "number" && Number.isFinite(p.lat) && Math.abs(p.lat) <= 90 && typeof p.lng === "number" && Number.isFinite(p.lng) && Math.abs(p.lng) <= 180 ? { label: p.label, lat: p.lat, lng: p.lng, category: p.category, icon: p.icon } : null;
}
// The host's existing route API publishes lat,lng pairs; GeoJSON requires lng,lat.
export const routeCoordinates = (points: [number, number][]): [number, number][] =>
  points.filter(pair => Array.isArray(pair) && pair.length === 2 && pair.every(Number.isFinite)).map(([lat, lng]) => [lng, lat]);
const MAP_STYLES = {
  light: "https://basemaps.cartocdn.com/gl/positron-gl-style/style.json",
  dark: "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json",
} as const;
function mapAppearance(): "light" | "dark" {
  return document.documentElement.dataset.theme === "dark" || document.body?.hasAttribute("data-ds-dark-theme") ? "dark" : "light";
}
function buildMapNode(markers: MarkerInfo[], route: [number, number][] | null): GenuiMap {
  return {
    type: "map",
    locations: markers.map((marker, index) => ({
      id: marker.label || String(index),
      label: marker.label,
      coordinates: [marker.lng, marker.lat],
    })),
    ...(route && route.length >= 2 ? { routes: [{ id: "whale-street-route", label: t("route"), coordinates: route }] } : {}),
    ...(markers.length === 1 ? { center: [markers[0].lng, markers[0].lat], zoom: 13 } : {}),
  };
}
function MapView(p: any) {
  const selected = useStateField("selected", p.selected), selectedRef = useRef(selected); selectedRef.current = selected;
  const host = useRef<HTMLDivElement>(null), controllerRef = useRef<MapController | null>(null), [error, setError] = useState(""), [retry, setRetry] = useState(0);
  const markers: MarkerInfo[] = p.markers.map(markerData).filter(Boolean);
  const markersRef = useRef(markers); markersRef.current = markers;
  const coords = markers.map(marker => `${marker.lng},${marker.lat}`).join(";");
  const prewarmed: [number, number][] | null = p.route && p.prewarmedRoute?.coords === coords ? p.prewarmedRoute.points : null;
  const [routeError, setRouteError] = useState(""), [route, setRoute] = useState<[number, number][] | null>(prewarmed);
  const routeRef = useRef(route); routeRef.current = route;
  const key = JSON.stringify(markers), routeKey = JSON.stringify(markers.map(({ lat, lng }) => [lng, lat]));
  const clickMarker = (marker: MarkerInfo) => selectedRef.current.setValue(marker.label);
  useEffect(() => {
    if (!p.route || markers.length < 2) { setRoute(null); setRouteError(""); return; }
    if (retry === 0 && p.prewarmedRoute?.coords === coords) { setRoute(p.prewarmedRoute.points); setRouteError(""); return; }
    const controller = new AbortController(); setRoute(null); setRouteError("");
    const load = async () => {
      try {
        const response = await fetch(`/api/street-route?coords=${encodeURIComponent(coords)}`, { signal: controller.signal }), json = await response.json();
        if (!response.ok) throw new Error(json.error?.message ?? t("streetRouteUnavailable"));
        const points = routeCoordinates(Array.isArray(json.points) ? json.points : []);
        if (points.length < 2) throw new Error(t("noRoute"));
        if (!controller.signal.aborted) setRoute(points);
      } catch (problem) { if (!controller.signal.aborted) setRouteError(problem instanceof Error ? problem.message : t("streetRouteUnavailable")); }
    };
    void load(); return () => controller.abort();
  }, [p.route, routeKey, retry, coords, p.prewarmedRoute]);
  useEffect(() => {
    let cancelled = false, controller: MapController | null = null, resize: ResizeObserver | undefined, themeObserver: MutationObserver | undefined;
    if (!host.current || !markers.length) return;
    setError("");
    const mount = async () => {
      try {
        const engine = await loadMapEngine();
        if (cancelled || !host.current) return;
        let appearance = mapAppearance();
        controller = engine.mountMap(
          host.current,
          buildMapNode(markersRef.current, routeRef.current),
          typeof selectedRef.current.value === "string" ? selectedRef.current.value : "",
          {
            config: { style: MAP_STYLES[appearance] },
            onSelect: (id) => selectedRef.current.setValue(id),
            onError: () => { if (!cancelled) setError(t("mapTilesUnavailable")); },
            onReady: () => {},
            markerLabel: (label) => label,
          },
        );
        controllerRef.current = controller;
        if (typeof MutationObserver !== "undefined") {
          themeObserver = new MutationObserver(() => {
            if (cancelled || !controller) return;
            const next = mapAppearance();
            if (next === appearance) return;
            appearance = next;
            controller.setStyle({ style: MAP_STYLES[appearance] });
          });
          const filter = { attributes: true, attributeFilter: ["data-theme", "data-ds-dark-theme"] };
          themeObserver.observe(document.documentElement, filter);
          if (document.body) themeObserver.observe(document.body, filter);
        }
        if (typeof ResizeObserver !== "undefined") { resize = new ResizeObserver(() => controller?.resize()); resize.observe(host.current); }
      } catch (problem) { if (!cancelled) setError(problem instanceof Error ? problem.message : t("mapFailed")); }
    };
    void mount();
    return () => {
      cancelled = true;
      themeObserver?.disconnect();
      resize?.disconnect();
      if (controller) {
        if (controllerRef.current === controller) controllerRef.current = null;
        controller.destroy();
      }
    };
  }, [key, retry]);
  useEffect(() => {
    controllerRef.current?.update(
      buildMapNode(markersRef.current, route),
      typeof selectedRef.current.value === "string" ? selectedRef.current.value : "",
    );
  }, [route]);
  useEffect(() => {
    controllerRef.current?.select(typeof selected.value === "string" ? selected.value : "");
  }, [selected.value, key]);
  const active = markers.find(marker => marker.label === selected.value);
  return <div className="whale-map"><div className="whale-map-canvas" ref={host} style={{ height: Math.max(160, p.height ?? 320) }} role="region" aria-label={t("streetMap")} />{!markers.length && <Feedback>{t("noLocations")}</Feedback>}{error && <Feedback error>{error} <button type="button" className="whale-button" data-variant="ghost" data-size="sm" onClick={() => setRetry(retry + 1)}>{t("retryMap")}</button></Feedback>}{routeError && <Feedback error>{routeError}</Feedback>}{p.route && markers.length >= 2 && !route && !routeError && <Feedback>{t("loadingRoute")}</Feedback>}<div className="whale-map-locations" role="list">{markers.map((marker, i) => <button key={`${marker.label}-${i}`} type="button" className="whale-map-location" data-selected={selected.value === marker.label || undefined} aria-pressed={selected.value === marker.label} onClick={() => { clickMarker(marker); controllerRef.current?.select(marker.label); }}><span className="whale-map-label-pin">{marker.icon ?? i + 1}</span><span>{marker.label}{marker.category && <span className="whale-caption">{marker.category}</span>}</span></button>)}</div>{active && <div className="whale-map-selected"><Glyph name="map-pin" size={16} /><span>{active.label}</span></div>}</div>;
}
const STREAMING_ROUTE_PREWARM_MS = 400;
type PrewarmedRoute = { coords: string; points: [number, number][] };
function MapGate(p: any) {
  const streaming = useIsStreaming();
  const prewarmedRef = useRef<PrewarmedRoute | null>(null);
  const markers: MarkerInfo[] = Array.isArray(p.markers) ? p.markers.map(markerData).filter(Boolean) : [];
  const coords = markers.length >= 2 ? markers.map(marker => `${marker.lng},${marker.lat}`).join(";") : "";
  useEffect(() => {
    if (!streaming) return;
    void loadMapEngine().catch(() => {});
  }, [streaming]);
  useEffect(() => {
    if (!streaming || !p.route || !coords) return;
    if (prewarmedRef.current?.coords === coords) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const response = await fetch(`/api/street-route?coords=${encodeURIComponent(coords)}`, { signal: controller.signal });
          if (!response.ok || controller.signal.aborted) return;
          const json = await response.json();
          const points = routeCoordinates(Array.isArray(json.points) ? json.points : []);
          if (!controller.signal.aborted && points.length >= 2) prewarmedRef.current = { coords, points };
        } catch { /* best-effort background pre-warm */ }
      })();
    }, STREAMING_ROUTE_PREWARM_MS);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [streaming, p.route, coords]);
  if (streaming) {
    const height = Math.max(160, Math.min(960, typeof p.height === "number" && Number.isFinite(p.height) ? Math.round(p.height) : 320));
    return (
      <div className="whale-streaming-placeholder" role="status" aria-busy="true" data-whale-streaming-kind="map" style={{ minHeight: `${height}px` }}>
        <span className="whale-streaming-placeholder-label">{t("streamingMap")}</span>
        <span className="whale-streaming-placeholder-bar" />
        <span className="whale-streaming-placeholder-bar short" />
      </div>
    );
  }
  return <MapView {...p} prewarmedRoute={prewarmedRef.current} />;
}
export const MapComponent = define("Map", { markers: z.array(MapMarker.ref), route: z.boolean().optional(), selected: reactive(z.string()).optional(), height: z.number().optional() }, "MapLibre street map fitted to markers. Optional street route follows marker order; clicking a marker updates the selected binding.", p => <MapGate {...p} />);
export const mapDefinitions = [MapComponent, MapMarker];
