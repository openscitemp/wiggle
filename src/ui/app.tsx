import { useEffect, useRef, useState, type ReactNode } from "react";
import { Alert, Button, Checkbox, FormControlLabel, LinearProgress, Paper, StyledEngineProvider, ThemeProvider, createTheme } from "@mui/material";
import { QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useStore } from "zustand";
import { clearCachesAndReload, registerCacheWorker } from "./cache-control.ts";
import { duringLoad, loadingStore } from "./loading.ts";
import { changeView, connectHistory, createUiStore, toggleWidget, type UiStore } from "./state.ts";
import { landmarks, widgetAvailable, widgetNames, type WidgetName } from "./ui-url.ts";
import { createTerrainController, type TerrainController } from "./terrain-controller.ts";
import { loadTerrainData, sourceStatesKey, type TerrainData, type TerrainSourceState } from "./terrain-data.ts";

const theme = createTheme({
  palette: { mode: "dark", primary: { main: "#a9e1cf" }, background: { default: "#101820", paper: "#17222b" } },
  typography: { fontFamily: "Inter, ui-sans-serif, system-ui, sans-serif" },
  components: { MuiButton: { defaultProps: { disableElevation: true }, styleOverrides: { root: { textTransform: "none" } } } },
});
const queries = new QueryClient({ defaultOptions: { queries: {
  refetchOnWindowFocus: false, retry: false, networkMode: "always",
}, mutations: { networkMode: "always" } } });
const startupStore = createUiStore();
const viewTitles = { flat: "Flat map", globe: "Globe", section: "Cross-section" } as const;
const viewNames = ["flat", "globe", "section"] as const;
const widgetTitles = { water: "Water level", snow: "Snow and ice", inspect: "Inspect a location", projection: "Map projection", navigation: "Map navigation" };
const signedMetres = new Intl.NumberFormat("en", { maximumFractionDigits: 0, signDisplay: "exceptZero" });
const distanceMetres = new Intl.NumberFormat("en", { maximumFractionDigits: 0 });
const resolutionText = (seconds: number): string => seconds < 60 ? `${seconds}″` : `${seconds / 60}′`;
const coordinate = (value: number, negative: string, positive: string): string => `${Math.abs(value).toFixed(2)}° ${value < 0 ? negative : positive}`;

function Loading() {
  const { visible, percentage } = useStore(loadingStore);
  return <div id="loading" className="loading-indicator" hidden={!visible}>
    <LinearProgress id="loading-progress" aria-label="Loading data" variant="determinate" value={percentage} />
    <output id="loading-percent" aria-hidden="true">{percentage}%</output>
  </div>;
}

function CacheReset() {
  const reset = useMutation({ mutationFn: clearCachesAndReload });
  return <>
    <Button id="clear-caches" disabled={reset.isPending} onClick={() => reset.mutate()}>
      {reset.isPending ? "Clearing…" : "Clear cached app and data"}
    </Button>
    {reset.error && <Alert severity="error">Could not clear cached data. {reset.error.message}</Alert>}
  </>;
}

function Toolbar({ store, ready }: { store: UiStore; ready: boolean }) {
  const state = useStore(store);
  return <>
    <header className="toolbar">
      <nav className="views" aria-label="Terrain view">
        {viewNames.map(view => <Button key={view} data-view={view}
          aria-pressed={state.view === view} disabled={!ready} onClick={() => changeView(store, view)}>
          {viewTitles[view]}
        </Button>)}
      </nav>
      <Button id="tools-toggle" popoverTarget="widget-menu">Tools</Button>
    </header>
    <div id="widget-menu" className="widget-menu" popover="auto" role="group" aria-label="Choose terrain widgets">
      {widgetNames.map(widget => <FormControlLabel key={widget} label={widgetTitles[widget]} control={<Checkbox
        id={widget === "snow" ? "snow-toggle" : undefined} size="small" checked={state.widgets.includes(widget)}
        disabled={!ready || !widgetAvailable(widget, state.view)}
        slotProps={{ input: { "aria-controls": ready ? `${widget}-widget` : undefined } }}
        onChange={event => toggleWidget(store, widget, event.target.checked)} />} />)}
      <CacheReset />
    </div>
  </>;
}

function Widget({ name, children, hidden }: { name: WidgetName; children: ReactNode; hidden: boolean }) {
  return <Paper component="section" elevation={0} id={`${name}-widget`} className={`widget ${name === "inspect" ? "inspect-panel" : ""}`}
    aria-labelledby={`${name}-title`} hidden={hidden}>
    <h2 id={`${name}-title`}>{widgetTitles[name]}</h2>{children}
  </Paper>;
}

function WaterControls({ store, bounds }: { store: UiStore; bounds: TerrainData["bounds"] }) {
  const water = useStore(store, state => state.water);
  const number = useRef<HTMLInputElement>(null);
  const clamp = (value: number): number => Math.min(bounds.maxWaterLevel, Math.max(bounds.minWaterLevel, Math.round(value)));
  useEffect(() => {
    if (number.current && number.current.valueAsNumber !== water) number.current.value = String(water);
  }, [water]);
  const commit = (input: HTMLInputElement): void => {
    const next = clamp(Number.isFinite(input.valueAsNumber) ? input.valueAsNumber : store.getState().water);
    input.value = String(next);
    store.setState({ water: next });
  };
  return <>
    <div className="level-row"><label className="level-input">
      <span className="sr-only">Water level in metres</span>
      <input ref={number} id="water-number" type="number" inputMode="numeric" step="1" defaultValue={water}
        min={bounds.minWaterLevel} max={bounds.maxWaterLevel} aria-describedby="water-datum"
        onChange={event => {
          if (event.currentTarget.validity.valid && Number.isFinite(event.currentTarget.valueAsNumber)) {
            store.setState({ water: clamp(event.currentTarget.valueAsNumber) });
          }
        }} onBlur={event => commit(event.currentTarget)}
        onKeyDown={event => { if (event.key === "Enter") commit(event.currentTarget); }} /><span aria-hidden="true">m</span>
    </label></div>
    <p id="water-datum" className="subtle">Relative to the EGM2008 geoid</p>
    <label htmlFor="water-range" className="sr-only">Raise or lower water level</label>
    <input id="water-range" type="range" step="1" min={bounds.minWaterLevel} max={bounds.maxWaterLevel}
      value={water} aria-describedby="water-datum" onChange={event => store.setState({ water: clamp(event.currentTarget.valueAsNumber) })} />
  </>;
}

function stateText(state: TerrainSourceState | undefined): string {
  if (!state) return "Loading source status…";
  if (!state.enabled) return "Disabled";
  return state.failures > 0 ? "Temporarily unavailable" : "Enabled";
}

function SourceControls({ data, controller, store }: { data: TerrainData; controller: TerrainController; store: UiStore }) {
  const queryClient = useQueryClient();
  const snowEnabled = useStore(store, state => state.widgets.includes("snow"));
  const snow = useStore(controller.status);
  const sources = useQuery({ queryKey: sourceStatesKey, queryFn: data.sources, enabled: data.terrainSources.length > 0 });
  const retriedAt = useRef(new Map<number, number>());
  useEffect(() => {
    const timers = sources.data?.filter(source => source.enabled && source.failures > 0
      && source.retryAt !== retriedAt.current.get(source.sourceIndex)).map(source =>
      setTimeout(() => {
        retriedAt.current.set(source.sourceIndex, source.retryAt);
        controller.sourcesChanged();
      }, Math.max(0, source.retryAt - Date.now())));
    return () => timers?.forEach(timer => clearTimeout(timer));
  }, [sources.data, controller]);
  const toggle = useMutation({
    mutationFn: ({ index, enabled }: { index: number; enabled: boolean }) => duringLoad(() => data.toggleSource(index, enabled)),
    onMutate: () => queryClient.cancelQueries({ queryKey: sourceStatesKey }),
    onSuccess: states => { queryClient.setQueryData(sourceStatesKey, states); controller.sourcesChanged(); },
    onSettled: () => queryClient.invalidateQueries({ queryKey: sourceStatesKey }),
  });
  return <fieldset className="source-controls"><legend>Data sources</legend><div id="source-controls">
    {data.terrainSources.map((source, index) => {
      const current = sources.data?.find(sourceState => sourceState.sourceIndex === index + 1);
      const label = `${source.name} · ${resolutionText(source.arcSeconds)}`;
      return <FormControlLabel key={index} control={<Checkbox size="small" checked={current?.enabled ?? false}
        disabled={!current || toggle.isPending} slotProps={{ input: { "aria-label": label, "aria-describedby": `source-state-${index}` } }}
        onChange={event => toggle.mutate({ index: index + 1, enabled: event.target.checked })} />}
        label={<>{label}<small id={`source-state-${index}`}>{stateText(current)}</small></>} />;
    })}
    <FormControlLabel control={<Checkbox size="small" checked={snowEnabled}
      onChange={event => toggleWidget(store, "snow", event.target.checked)} />}
      label={<><span>{snow.snowSource.name} · {snow.snowSource.arcSeconds / 3_600}°</span><small>{snow.snowStatus}</small></>} />
    {(toggle.error ?? sources.error) && <Alert severity="error"
      action={<Button onClick={() => { toggle.reset(); void sources.refetch(); }}>Refresh</Button>}>
      Source controls could not update. {(toggle.error ?? sources.error)?.message}
    </Alert>}
  </div></fieldset>;
}

function Inspector({ data, store, controller }: { data: TerrainData; store: UiStore; controller: TerrainController }) {
  const state = useStore(store);
  const status = useStore(controller.status);
  const { elevation, source } = status.reading;
  const clearance = elevation - state.water;
  const distance = Math.abs(clearance);
  return <>
    <label htmlFor="place" className="sr-only">Location</label>
    <select id="place" value={landmarks.indexOf(state.point) < 0 ? "" : String(landmarks.indexOf(state.point))}
      onChange={event => { if (!event.currentTarget.value) return; const point = landmarks[Number(event.currentTarget.value)]; if (point) controller.focus(point); }}>
      <option value="" disabled>Selected point</option>
      {landmarks.map((point, index) => <option key={point.name} value={index}>{point.name}</option>)}
    </select>
    <dl className="readings">
      <div><dt>Coordinates</dt><dd id="coordinates">{coordinate(state.point.latitude, "S", "N")}, {coordinate(state.point.longitude, "W", "E")}</dd></div>
      <div><dt id="sample-grid">Elevation ({resolutionText(source.arcSeconds)})</dt><dd id="sample-height">{signedMetres.format(elevation)} m</dd></div>
      <div><dt>Source</dt><dd className="source-reading"><a id="sample-source" href={source.citationUrl}>{source.name}</a>
        <span id="sample-surface" className="subtle" hidden={source.surface === undefined}>{source.surface}</span></dd></div>
      <div><dt>Water coverage</dt><dd id="sample-status">{clearance < 0 ? "Submerged" : clearance > 0 ? "Exposed" : "Waterline"}</dd></div>
      <div><dt>Snow and ice</dt><dd id="sample-snow">{status.snowReading}</dd></div>
    </dl>
    <p className="subtle" id="sample-clearance">{clearance === 0 ? "At the water level"
      : `${distance < 1 ? "<1" : distanceMetres.format(distance)} m ${clearance < 0 ? "below" : "above"} water`}</p>
    <p className="subtle" id="sample-notice" hidden={source.notice === undefined}>{source.notice}</p>
    {status.readingError && <Alert severity="warning" action={<Button onClick={controller.sourcesChanged}>Retry</Button>}>
      Detailed elevation unavailable. {status.readingError}
    </Alert>}
    <SourceControls data={data} controller={controller} store={store} />
  </>;
}

const compactWidgets = "(max-width: 640px), (pointer: coarse)";

function WidgetDock({ data, store, controller }: { data: TerrainData; store: UiStore; controller: TerrainController }) {
  const state = useStore(store);
  const status = useStore(controller.status);
  const dock = useRef<HTMLElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(() => window.matchMedia(compactWidgets).matches);
  const [expanded, setExpanded] = useState(false);
  const ordered = [...state.widgets, ...widgetNames.filter(widget => !state.widgets.includes(widget))];
  const visible = state.widgets.filter(widget => widgetAvailable(widget, state.view));
  const time = data.times[state.snowDay - 1];
  useEffect(() => {
    if (visible.length > 0) return;
    const frame = requestAnimationFrame(() => {
      if (dock.current) dock.current.scrollTop = 0;
      setExpanded(false);
    });
    return () => cancelAnimationFrame(frame);
  }, [visible.length]);
  useEffect(() => {
    const media = window.matchMedia(compactWidgets);
    const reset = (event: MediaQueryListEvent): void => {
      if (dock.current) dock.current.scrollTop = 0;
      setCompact(event.matches);
      setExpanded(false);
    };
    media.addEventListener("change", reset);
    return () => media.removeEventListener("change", reset);
  }, []);
  const contents: Record<WidgetName, ReactNode> = {
    water: <WaterControls store={store} bounds={data.bounds} />,
    snow: <>
      <div className="snow-date-row"><output id="snow-date" htmlFor="snow-day">{time?.label}</output><small id="snow-status" className="subtle" role="status">{status.snowStatus}</small></div>
      <label htmlFor="snow-day" className="sr-only">Date of satellite observation</label>
      <input id="snow-day" type="range" min="1" max={data.bounds.snowDays} step="1" value={state.snowDay}
        aria-valuetext={time?.label}
        onChange={event => store.setState({ snowDay: event.currentTarget.valueAsNumber })} />
      <p className="subtle">White shows land snow and ice from <a id="snow-source" href={status.snowSource.citationUrl}>{status.snowSource.name}</a>.{ " "}
        <a id="snow-asset" hidden={!status.snowAsset} href={status.snowAsset}>Download this day's native data</a></p>
    </>,
    inspect: <Inspector data={data} store={store} controller={controller} />,
    projection: <>
      <label htmlFor="projection" className="sr-only">Flat map projection</label>
      <select id="projection" value={state.projection} onChange={event => store.setState({ projection: event.currentTarget.value === "equal-earth" ? "equal-earth" : "equirectangular" })}>
        <option value="equirectangular">Equirectangular</option><option value="equal-earth">Equal Earth</option>
      </select>
    </>,
    navigation: <div className="zoom-controls">
      <Button id="zoom-in" aria-label="Zoom in" onClick={() => controller.navigate(1.35)}>+</Button>
      <Button id="zoom-out" aria-label="Zoom out" onClick={() => controller.navigate(1 / 1.35)}>−</Button>
      <Button id="reset-view" aria-label="Fit map to view" onClick={() => controller.navigate()}>Fit</Button>
    </div>,
  };
  return <aside ref={dock} id="terrain-widgets" className="widget-dock" aria-label="Terrain widgets" tabIndex={0} hidden={visible.length === 0}
    onScroll={event => setExpanded(event.currentTarget.scrollTop > 2)}>
    <div className="drawer-spacer" aria-hidden="true" /><div ref={sheet} className="widget-sheet">
      <button type="button" className="drawer-handle" aria-controls="widget-stack" aria-expanded={expanded}
        aria-label={expanded ? "Collapse widgets" : "Expand widgets"}
        onClick={() => {
          const behavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth";
          if (expanded) dock.current?.scrollTo({ top: 0, behavior });
          else sheet.current?.scrollIntoView({ block: "start", behavior });
        }} />
      <div id="widget-stack" className="widget-stack" inert={compact && !expanded}>{ordered.map(name =>
        <Widget key={name} name={name} hidden={!visible.includes(name)}>{contents[name]}</Widget>
      )}</div>
    </div>
  </aside>;
}

function TerrainApp({ data }: { data: TerrainData }) {
  const queryClient = useQueryClient();
  const [store] = useState(() => createUiStore(window.location.search, data.bounds));
  const [controller] = useState(() => createTerrainController(data, store, queryClient));
  const state = useStore(store);
  const status = useStore(controller.status);
  const stage = useRef<HTMLElement>(null);
  const flat = useRef<HTMLDivElement>(null);
  const globeSurface = useRef<HTMLDivElement>(null);
  const globeMarker = useRef<HTMLDivElement>(null);
  const profile = useRef<HTMLCanvasElement>(null);
  useEffect(() => connectHistory(store, window, data.bounds, controller.restoreFocus), [store, data.bounds, controller]);
  useEffect(() => {
    if (!stage.current || !flat.current || !globeSurface.current || !globeMarker.current || !profile.current) return;
    return controller.mount({ stage: stage.current, flat: flat.current, section: profile.current,
      globe: { surface: globeSurface.current, marker: globeMarker.current } });
  }, [controller]);
  const limit = state.view === "section" ? undefined : status.limits[state.view];
  const error = status.errors[state.view];
  return <main ref={stage} id="stage" className="stage" aria-label="Earth visualization">
    <div ref={flat} id="flat-map" className="map-panel" tabIndex={0} hidden={state.view !== "flat"} aria-label="Projected map. Pinch to zoom or click to inspect a location." />
    <div id="map-panel" className="map-panel" hidden={state.view !== "globe"}>
      <div ref={globeSurface} id="globe-surface" tabIndex={0} aria-label="Terrain globe. Drag to rotate, pinch to zoom, or click to inspect a location." />
      <div ref={globeMarker} id="globe-marker" aria-hidden="true" hidden />
    </div>
    <div id="section-panel" className="section-panel" hidden={state.view !== "section"}>
      <canvas ref={profile} id="profile" tabIndex={0} aria-label="Atlantic terrain profile along 35 degrees north. Click or use arrow keys to inspect the transect." />
    </div>
    <Loading />
    <p id="detail-limit" className="detail-limit" role="status" aria-live="polite" hidden={!limit?.reached}>Maximum detail reached · {resolutionText(limit?.resolution ?? 0)}</p>
    <div id="error" className="view-error" hidden={!error}>
      {error && <Alert severity="error" action={state.view === "section" ? <Button onClick={controller.sourcesChanged}>Retry</Button> : undefined}>
        {viewTitles[state.view]} could not update. {error}
      </Alert>}
    </div>
    <Toolbar store={store} ready />
    <WidgetDock data={data} store={store} controller={controller} />
  </main>;
}

function Bootstrap() {
  const [data, setData] = useState<TerrainData>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => { void registerCacheWorker().catch(console.error); }, []);
  useEffect(() => {
    let active = true;
    void loadTerrainData().then(result => {
      if (active) setData(result);
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => { active = false; };
  }, [attempt]);
  if (data) return <TerrainApp data={data} />;
  return <main id="stage" className="stage" aria-label="Earth visualization"><Loading />
    <div id="error" className="view-error" hidden={!error}>
      {error && <Alert severity="error" action={<Button onClick={() => { setError(undefined); setAttempt(attempt + 1); }}>Retry</Button>}>
        Wiggle could not open the Earth view. {error}
      </Alert>}
    </div>
    <Toolbar store={startupStore} ready={false} />
  </main>;
}

export function App() {
  return <StyledEngineProvider injectFirst><ThemeProvider theme={theme}>
    <QueryClientProvider client={queries}><Bootstrap /></QueryClientProvider>
  </ThemeProvider></StyledEngineProvider>;
}
