import { useEffect, useRef, useState } from "react";
import { Alert, Button } from "@mui/material";
import { scalarAt } from "../fields/coordinates.ts";
import { FieldError, type FieldMetadata, type ScientificFieldService } from "../fields/protocols.ts";
import { openScenarioProfile, type ScenarioProfile } from "../scenarios/profiles.ts";
import type { ScenarioResult, ScenarioService } from "../scenarios/protocols.ts";
import { beginDisplayWork } from "./loading.ts";
import type { TerrainController } from "./terrain-controller.ts";
import type { ViewName } from "./ui-url.ts";

interface Props {
  controller: TerrainController;
  fields: ScientificFieldService;
  profile: ScenarioProfile;
  scenarios: ScenarioService;
  view: ViewName;
}

export function ScenarioControls({ controller, fields, profile, scenarios, view }: Props) {
  const [parameters, setParameters] = useState(() => Object.fromEntries(profile.parameters.map(parameter => [parameter.id, parameter.value])));
  const [month, setMonth] = useState(new Date().getUTCMonth() + 1);
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState("Scenario ready to run.");
  const [error, setError] = useState<string>();
  const [frame, setFrame] = useState<{ result: ScenarioResult; metadata: FieldMetadata }>();
  const [selected, setSelected] = useState<string>();
  const [visible, setVisible] = useState(true);
  const opacity = useRef(0.85);
  const running = useRef<AbortController | undefined>(undefined);
  const epoch = useRef(0);
  const mounted = useRef(false);
  const variable = frame?.metadata.variables.find(variable => variable.id === selected) ?? frame?.metadata.variables[0];
  const batch = variable ? frame?.result.outputs[variable.id] : undefined;
  const style = variable ? profile.styles?.[variable.id] : undefined;
  const shown = visible && view !== "section";
  const year = new Date().getUTCFullYear();
  const references = [...new Map([...profile.references, ...(frame?.metadata.provenance ?? []),
    ...Object.values(frame?.result.forcing ?? {}).flatMap(forcing => forcing.provenance)].flatMap(reference => {
    const url = "url" in reference && reference.url ? reference.url
      : "id" in reference && /^https?:\/\//u.test(reference.id) ? reference.id : undefined;
    return url ? [[url, { label: reference.label, url }] as const] : [];
  })).values()];
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; running.current?.abort(); };
  }, []);
  useEffect(() => {
    return () => controller.setField({ id: profile.id }, view);
  }, [controller, profile.id, shown, view]);
  useEffect(() => {
    if (!shown) return;
    if (!frame || !batch) { controller.setField({ id: profile.id }, view); return; }
    controller.setField({ id: profile.id, metadata: frame.metadata, batch, style: { ...style, opacity: opacity.current } }, view);
  }, [batch, controller, frame, profile.id, shown, style, view]);
  useEffect(() => {
    if (!shown || batch?.kind !== "scalar" || !variable) return;
    return controller.setFieldInspector(profile.id, { name: `${variable.name} · ${profile.grid.width}×${profile.grid.height} model`,
      read: point => Promise.resolve({ value: scalarAt(batch, point.longitude, point.latitude) ?? null, units: batch.units }) });
  }, [batch, controller, profile.grid.height, profile.grid.width, profile.id, shown, variable]);

  async function run(): Promise<void> {
    if (running.current) return;
    const abort = new AbortController();
    running.current = abort;
    const generation = ++epoch.current;
    setPending(true);
    setError(undefined);
    setFrame(undefined);
    setStatus("Opening scenario inputs…");
    const work = beginDisplayWork();
    let session: Awaited<ReturnType<typeof openScenarioProfile>> | undefined;
    let latest: ScenarioResult | undefined;
    const current = () => mounted.current && epoch.current === generation;
    try {
      session = await openScenarioProfile(profile, { ...parameters }, fields, scenarios, abort.signal);
      const count = profile.spinupYears * 12 + month;
      for (let index = 0; index < count; index++) {
        abort.signal.throwIfAborted();
        const calendarYear = year - profile.spinupYears + Math.floor(index / 12);
        const calendarMonth = index % 12 + 1;
        if (current()) setStatus(calendarYear < year ? `Spin-up · month ${calendarMonth} of 12`
          : `Simulating ${year} · month ${calendarMonth} of ${month}`);
        const result = await scenarios.advance(session.scenarioId,
          { date: `${calendarYear}-${String(calendarMonth).padStart(2, "0")}-01T00:00:00Z`, months: 1 }, abort.signal);
        latest = result;
        if (current() && calendarYear === year) setFrame({ result, metadata: session.metadata });
        work.report(100 * (index + 1) / count);
      }
      if (current()) setStatus(`Committed through ${latest!.date}`);
    } catch (reason) {
      if (current() && !abort.signal.aborted) setError(reason instanceof FieldError ? `${reason.code} · ${reason.message}`
        : reason instanceof Error ? reason.message : String(reason));
    } finally {
      try { await session?.close(); }
      catch (reason) { if (current()) setError(`Scenario cleanup failed: ${String(reason)}`); }
      work.finish();
      if (current() && abort.signal.aborted) setStatus(latest ? `Stopped · committed through ${latest.date}` : "Stopped before the first committed step.");
      if (running.current === abort) running.current = undefined;
      if (mounted.current) setPending(false);
    }
  }

  return <form className="field-widget" aria-label={profile.name} onSubmit={event => { event.preventDefault(); void run(); }}>
    <h3>{profile.name}</h3>
    <p className="subtle">Monthly climatology {profile.period[0]}–{profile.period[1]} · simulation year {year}</p>
    <p className="subtle">Zero initial snow water equivalent · {profile.spinupYears} annual spin-up cycle · {profile.grid.width}×{profile.grid.height} model grid</p>
    <label>Target month in {year}
      <input type="range" min="1" max="12" step="1" value={month} disabled={pending}
        onChange={event => setMonth(event.target.valueAsNumber)} />
      <output>{new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" }).format(new Date(Date.UTC(year, month - 1)))}</output>
    </label>
    <details><summary>Model parameters and assumptions</summary>
      {profile.description.map(text => <p className="subtle" key={text}>{text}</p>)}
      <div className="field-axes">{profile.parameters.map(parameter => <label key={parameter.id}>{parameter.label} ({parameter.units})
        <input type="number" required min={parameter.min} step={parameter.step} disabled={pending}
          value={Number.isFinite(parameters[parameter.id]) ? parameters[parameter.id] : ""}
          onChange={event => setParameters({ ...parameters, [parameter.id]: event.target.valueAsNumber })} />
      </label>)}</div>
    </details>
    <div className="field-options">
      <Button type="submit" disabled={pending}>Run scenario</Button>
      {pending && <Button onClick={() => {
        if (!running.current || running.current.signal.aborted) return;
        running.current.abort();
        setStatus("Stopping scenario…");
      }}>Cancel run</Button>}
      <Button onClick={() => { epoch.current++; running.current?.abort(); setFrame(undefined); setError(undefined); setStatus("Scenario reset."); }}>Reset scenario</Button>
      <label><input type="checkbox" checked={visible} onChange={event => setVisible(event.target.checked)} />Show scenario</label>
      <label>Scenario opacity<input type="range" min="0" max="1" step="0.01" defaultValue="0.85" onChange={event => {
        opacity.current = event.target.valueAsNumber;
        controller.setOpacity(profile.id, opacity.current);
      }} /></label>
    </div>
    {frame && variable && <>
      <label>Scenario output<select value={variable.id} onChange={event => setSelected(event.target.value)}>
        {frame.metadata.variables.map(variable => <option key={variable.id} value={variable.id}>{variable.name}</option>)}
      </select></label>
      <p className="subtle">Last committed result · {frame.result.date}{style?.colorRange
        ? ` · colour range ${style.colorRange[0]}–${style.colorRange[1]} ${variable.units ?? ""}` : ""}</p>
    </>}
    {view === "section" && <p className="subtle">Scenario overlays are available in map and globe views.</p>}
    {error ? <Alert severity="warning">{error}</Alert> : <p role="status" aria-label="Scenario status" className="subtle">{status}</p>}
    <details><summary>Scientific sources</summary>{references.map(reference =>
      <p className="subtle" key={reference.url}><a href={reference.url}>{reference.label}</a></p>)}</details>
  </form>;
}
