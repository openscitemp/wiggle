import { useEffect, useRef, useState } from "react";
import { Alert, Button } from "@mui/material";
import { useStore } from "zustand";
import { FieldError, type ScientificFieldService } from "../fields/protocols.ts";
import { viewportRequests } from "../fields/viewport.ts";
import { beginDisplayWork } from "./loading.ts";
import { axisText, fieldRequest, nativeSize, openLayer, sharedScalarRange, sliceAxes, type FieldControls } from "./scientific-layer.ts";
import type { TerrainController } from "./terrain-controller.ts";
import type { ViewName } from "./ui-url.ts";
import type { ScenarioService } from "../scenarios/protocols.ts";
import { scenarioProfiles } from "../scenarios/profiles.ts";
import { ScenarioControls } from "./scenario-controls.tsx";

interface Props {
  controller: TerrainController;
  service: ScientificFieldService;
  view: ViewName;
}

function failure(error: unknown): string {
  if (error instanceof FieldError) return `${error.code} · ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

type Source = Awaited<ReturnType<typeof openLayer>>;

function LayerSettings({ id, source, service, controller, view }: Props & { id: string; source: Source }) {
  const { metadata, fieldId } = source;
  const [controls, setControls] = useState<FieldControls>({ variable: metadata.variables[0], indices: {}, contours: false });
  const [visible, setVisible] = useState(true);
  const [animate, setAnimate] = useState(false);
  const opacity = useRef(0.72);
  const published = useRef(new Set<string>());
  const viewport = useStore(controller.status, state =>
    view === "section" || metadata.defaultKind === "features" ? undefined : state.viewport);
  const [result, setResult] = useState<{ view: ViewName; controls: FieldControls; text: string; error?: boolean }>();
  const { variable, indices, contours } = controls;
  const axes = sliceAxes(variable);
  const time = axes.find(axis => axis.role === "time");
  const current = result?.view === view && result.controls === controls ? result : undefined;
  const available = view !== "section" || metadata.defaultKind === "scalar";
  const shown = visible && available;
  const provenance = metadata.provenance[0];
  useEffect(() => () => {
    for (const layerId of published.current) controller.setField({ id: layerId }, view);
    published.current.clear();
  }, [controller, id, view, shown]);
  useEffect(() => {
    if (!shown || view === "section" || metadata.defaultKind !== "scalar") return;
    return controller.setFieldInspector(id, { name: metadata.name, read: (point, signal) =>
      service.probe(fieldId, { ...fieldRequest(metadata, view, controls), ...point }, signal) });
  }, [controller, controls, fieldId, id, metadata, service, shown, view]);
  useEffect(() => {
    if (!shown) return;
    const abort = new AbortController();
    const request = fieldRequest(metadata, view, controls);
    const windows = request.kind === "section" || request.kind === "features" ? [request]
      : viewport ? viewportRequests(viewport).map(window => ({ ...request, ...window })) : [];
    if (windows.length === 0) return;
    const display = beginDisplayWork();
    void (async () => {
      const batches = [];
      for (const window of windows) {
        batches.push(await service.read(fieldId, window, abort.signal));
        display.report(Math.round(100 * batches.length / windows.length));
      }
      return sharedScalarRange(batches);
    })().then(batches => {
      if (abort.signal.aborted) return;
      const ids = batches.map((_, index) => index === 0 ? id : `${id}:part:${index}`);
      for (const old of published.current) if (!ids.includes(old)) controller.setField({ id: old }, view);
      published.current = new Set(ids);
      batches.forEach((batch, index) => controller.setField({ id: ids[index], metadata, batch, style: { opacity: opacity.current } }, view));
      const first = batches[0];
      const size = first?.kind === "scalar" ? ` · ${batches.reduce((sum, batch) => sum + (batch.kind === "scalar" ? batch.width : 0), 0)}×${first.height} rendered` : "";
      setResult({ view, controls, text: `${metadata.name} · ${first?.kind}${size}` });
    }).catch((error: unknown) => {
      if (abort.signal.aborted) return;
      for (const layerId of published.current) controller.setField({ id: layerId }, view);
      published.current.clear();
      setResult({ view, controls, text: failure(error), error: true });
      setAnimate(false);
    }).finally(display.finish);
    return () => {
      abort.abort();
      display.finish();
    };
  }, [service, controller, controls, fieldId, id, metadata, shown, view, viewport]);
  useEffect(() => {
    if (!shown || !animate || !time || !current || current.error) return;
    const timer = window.setTimeout(() => {
      setControls({ ...controls, indices: { ...indices, [time.name]: ((indices[time.name] ?? 0) + 1) % time.length } });
    }, 800);
    return () => window.clearTimeout(timer);
  }, [animate, controls, current, indices, shown, time]);
  return <>
    <div className="field-options">
      {variable && <label>Variable
        <select id={`${id}-variable`} value={variable.id} onChange={event => {
          const selected = metadata.variables.find(candidate => candidate.id === event.target.value);
          setControls({ ...controls, variable: selected });
        }}>
          {metadata.variables.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>}
      <label><input id={`${id}-visible`} type="checkbox" checked={visible}
        onChange={event => setVisible(event.target.checked)} />Visible</label>
      {metadata.defaultKind === "scalar" && <>
        <label><input id={`${id}-contours`} type="checkbox" checked={contours} disabled={view === "section"}
          onChange={event => setControls({ ...controls, contours: event.target.checked })} />Contours</label>
        <label>Opacity<input type="range" min="0" max="1" step="0.01" defaultValue="0.72"
          disabled={contours && view !== "section"} onChange={event => {
            opacity.current = event.target.valueAsNumber;
            for (const layerId of published.current) controller.setOpacity(layerId, opacity.current);
          }} /></label>
      </>}
      {time && <label><input id={`${id}-animate`} type="checkbox" checked={animate}
        onChange={event => setAnimate(event.target.checked)} />Animate time</label>}
    </div>
    <div id={`${id}-axes`} className="field-axes">{axes.map(axis => {
      const index = Math.min(axis.length - 1, indices[axis.name] ?? 0);
      const text = axisText(axis, index);
      return <label key={axis.name}>{axis.name}
        <input type="range" name={axis.name} min="0" max={axis.length - 1} value={index} aria-valuetext={text}
          onChange={event => setControls({ ...controls, indices: { ...indices, [axis.name]: event.target.valueAsNumber } })} />
        <output>{text}</output>
      </label>;
    })}</div>
    <p id={`${id}-provenance`} className="subtle">Source · <a id={`${id}-source`} href={provenance?.url ?? source.url}>
      {provenance?.label ?? metadata.name}</a>{nativeSize(metadata, variable)}</p>
    {shown && current?.error
      ? <Alert id={`${id}-status`} severity="warning">{current.text}</Alert>
      : <p id={`${id}-status`} role="status" className="subtle">{!visible ? "Layer hidden" : !available
        ? "Available in map and globe views" : current?.text ?? "Reading field…"}</p>}
  </>;
}

function Layer({ id, ...props }: Props & { id: string }) {
  const { service } = props;
  const file = useRef<HTMLInputElement>(null);
  const url = useRef<HTMLInputElement>(null);
  const [request, setRequest] = useState<{ file?: File; url: string }>();
  const [result, setResult] = useState<{ source?: Source; error?: string }>();
  const source = result?.source;
  const error = result?.error;
  const pending = !!request && !result;
  useEffect(() => {
    if (!request) return;
    const abort = new AbortController();
    let opened: Source | undefined;
    void openLayer(service, request.file, request.url, abort.signal).then(layer => {
      if (abort.signal.aborted) {
        void service.close(layer.fieldId).catch(console.error);
        return;
      }
      opened = layer;
      setResult({ source: layer });
    }).catch((reason: unknown) => {
      if (!abort.signal.aborted) setResult({ error: failure(reason) });
    });
    return () => {
      abort.abort();
      if (opened) void service.close(opened.fieldId).catch(console.error);
    };
  }, [request, service]);
  function open(): void {
    setResult(undefined);
    setRequest({ file: file.current?.files?.[0], url: url.current?.value ?? "" });
  }
  return <div className="field-widget" role="group" aria-label={source?.metadata.name ?? "Layer source"}>
    <label htmlFor={`${id}-file`}>Local file (up to 100 MB)</label>
    <input id={`${id}-file`} type="file" ref={file} onChange={() => { if (url.current) url.current.value = ""; }} />
    <label htmlFor={`${id}-url`}>Or direct URL</label>
    <input id={`${id}-url`} type="url" ref={url} placeholder="https://…" onChange={() => { if (file.current) file.current.value = ""; }} />
    <Button id={`${id}-load`} disabled={pending} onClick={open}>Open layer</Button>
    {source ? <LayerSettings {...props} id={id} source={source} /> : error
      ? <Alert id={`${id}-status`} severity="warning">{error}</Alert>
      : <p id={`${id}-status`} className="subtle" role="status">{pending ? "Opening field…" : "No scientific layer open."}</p>}
    {(pending || source) && <Button onClick={() => {
      setRequest(undefined);
      setResult(undefined);
    }}>{pending ? "Cancel" : "Close layer"}</Button>}
  </div>;
}

export function ScientificLayers({ scenarios, ...props }: Props & { scenarios: ScenarioService }) {
  const [count, setCount] = useState(1);
  return <>
    {scenarioProfiles.map(profile => <ScenarioControls key={profile.id} {...props} fields={props.service} profile={profile} scenarios={scenarios} />)}
    {["field", "field-2", "field-3"].slice(0, count).map(id => <Layer {...props} key={id} id={id} />)}
    {count < 3 && <Button onClick={() => setCount(count + 1)}>Add layer</Button>}
  </>;
}
