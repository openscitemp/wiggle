# Architecture implementation index

## Implementation Guide

This index is not the full contract. Do not implement from this file alone; follow the artifact paths below.

### Global artifacts

- `.github/modernize/rearchitecture/artifacts/unit_graph.yaml`
  - who reads: every implementation worker
  - use for: entry points, dependencies, public signatures, dynamic entry points, and shared-field whitelists
  - how to consume: find the assigned unit, then follow its source anchors, dependency edges, and exact shared refs
- `.github/modernize/rearchitecture/artifacts/migration_boundary.yaml`
  - who reads: every implementation worker
  - use for: authorized implementation scope and the stop conditions around unrelated UI and ambiguous scientific metadata
  - how to consume: implement `must_rewrite` plus necessary new foundation/fixture files; source anchors are not rewrite targets
- `.github/modernize/rearchitecture/artifacts/wire_contracts.yaml`
  - who reads: workers touching page, worker, file, network, service-worker, or CLI boundaries
  - use for: existing and target request/result/error shapes and semantic divergence
  - how to consume: filter rows where `unit` matches the assigned unit
- `.github/modernize/rearchitecture/artifacts/shared_modules.yaml`
  - who reads: workers using shared code
  - use for: public field inventory, split/wrap/copy strategy, and terrain compatibility boundaries
  - how to consume: filter rows where `used_by_units` includes the assigned unit; use only the fields whitelisted by `unit_graph.yaml`
- `.github/modernize/rearchitecture/artifacts/cross_unit_state.yaml`
  - who reads: page and service-worker implementers
  - use for: preserved application-cache flow and mandatory removal of persistent scientific-cache state
  - how to consume: filter flows where writer or reader matches the assigned unit and obey `must_preserve`
- `.github/modernize/rearchitecture/artifacts/seams.yaml`
  - who reads: workers touching the data/worker/view, terrain/overlay, storage, external-metadata, or renderer cuts
  - use for: authoritative declared boundaries, frozen-side rules, conversion mappings, edge cases, and fallbacks
  - how to consume: filter rows whose `cut_between` or bridge source locations touch the assigned unit; declared seams override inferred structure
- `.github/modernize/rearchitecture/artifacts/project-structure.md`
  - who reads: planning and integration workers
  - use for: current entry points, source layers, file counts, configuration, and functional domains
- `.github/modernize/rearchitecture/artifacts/tech-stack.md`
  - who reads: dependency, build, decoder, renderer, and test workers
  - use for: current versions and existing runtime/build constraints only
- `.github/modernize/rearchitecture/artifacts/deferred-fieldglass-vectors.md`
  - who reads: field-decoder, renderer, and follow-on Fieldglass workers
  - use for: the user-approved vector and Zarr-axis boundaries and their no-shoehorn exit criteria

No `data-model.md` exists because Wiggle has no database, ORM, or persistent application entity schema.

### Follow-up from the [original build discussion](codex://threads/01a27222-e70b-7bd3-8d51-c9df5137a6a1)

- Terrain and interactive scalar overlays request viewport detail. GeoTIFF display reads select available overviews and split native decode windows; GeoTIFF and NetCDF inspection read the native source grid. Globe bounds crossing the date line use separate generic layer parts. Zarr tight-window sampling and native inspection remain blocked on Fieldglass point location and interpolation-aware window planning; see `native-raster-and-scenarios.md`.
- The built-in observation archive is preserved in main's history through `3575627`. A separate model for present-day snow and ice scenarios still needs an agreed scientific method. Replaying observations cannot simulate changes in snow or ice levels.

### Approved scenario architecture, 2026-12-14

The user approved a generic worker `ScenarioService` owning simulation state, forcing bindings, parameters, advance/reset, and output as existing field batches. `ScientificFieldService` continues to own data reads. The implemented service and independently checked SNOW-17 candidate adapter are described in `native-raster-and-scenarios.md`; this does not establish a complete global snow/ice product or authorize a satellite replay substitution.

The subsequently approved forcing provider switches explicit dated or climatological URL frames while preserving model state. It owns one source handle, preserves borrowed-field ownership, and distinguishes hourly steps from calendar months. Committed results carry selected forcing intervals, reference periods and provenance. SNOW-17 rejects calendar-month forcing; no monthly physical model, sea-ice model or glacier-dynamics model is supplied by this architecture implementation.

### Visualization composition

- `docs/visualization.md` describes the typed renderer factories and native terrain appearance providers. `FieldLayer`/`FieldBatch`, scientific readers/models, and worker/storage contracts remain the data boundary. Providers are selected at mount time and can be replaced by disposing and remounting.

### Unit: terrain-explorer-page

- Read first:
  - `.github/modernize/rearchitecture/artifacts/units/terrain-explorer-page/behavior.yaml` — preserve view, water, inspection, source, attribution, accessibility, fallback, redraw, and error behavior.
  - `.github/modernize/rearchitecture/artifacts/units/terrain-explorer-page/bindings.yaml` — preserve DOM entry, listeners, runtime URLs, and renderer asset configuration.
  - `.github/modernize/rearchitecture/artifacts/units/terrain-explorer-page/unit_decomposition.yaml` — optional split evidence only; it is not a committed target structure.
- Filter global rows:
  - `wire_contracts.yaml`: `unit == terrain-explorer-page`
  - `shared_modules.yaml`: `used_by_units` includes `terrain-explorer-page`
  - `cross_unit_state.yaml`: writer or reader is `terrain-explorer-page`
  - `seams.yaml`: page shell, terrain compatibility, storage, and renderer payload cuts
- Completion evidence: existing browser interactions and accessible names remain; layer IDs permit independent add/update/remove across flat map, globe, and section; scalar inspection, visibility, palette/opacity, feature/contour, point, time, and vertical selections use shared overlay calls; dormant vector render contracts remain source-independent under the documented deferral; moving views cancel stale detail/constraint work and settle one replacement query; released buffers are not reused; no source, provider, snow/ice, or file-format branch appears in a view; no historical dataset is introduced.

### Unit: terrain-worker-api

- Read first:
  - `.github/modernize/rearchitecture/artifacts/units/terrain-worker-api/behavior.yaml` — preserve terrain validation, composition, fallback, backoff, provenance, transfer, cancellation, and worker failure semantics.
  - `.github/modernize/rearchitecture/artifacts/units/terrain-worker-api/bindings.yaml` — preserve module-worker construction and operation dispatch while enforcing byte budgets.
  - `.github/modernize/rearchitecture/artifacts/units/terrain-worker-api/unit_decomposition.yaml` — evidence for separating source, decode, coordinate, sample, transport, and cache concerns; no target-unit commitment.
- Filter global rows:
  - `wire_contracts.yaml`: `unit == terrain-worker-api`
  - `shared_modules.yaml`: `used_by_units` includes `terrain-worker-api`
  - `cross_unit_state.yaml`: none currently
  - `seams.yaml`: every declared scientific foundation seam and the inferred renderer payload seam
- Completion evidence: architecture tests show every production decoder and view reaches the shared dataset/render-batch/layer contracts, while both terrain and overlay GeoTIFF paths reach the shared coordinate mapper and bulk sampler; time is represented only as a field axis and read selection, with two brackets plus one prefetch; the regular affine path bypasses curvilinear/spatial indexes; scalar coordinate fixtures pass; vector-format fixtures remain explicitly deferred; input/error/cancel/release tests pass; no historical catalogue is added and no scientific bytes persist.

### Unit: offline-fetch-handler

- Read first:
  - `.github/modernize/rearchitecture/artifacts/units/offline-fetch-handler/behavior.yaml` — preserve application install/update behavior and remove scientific persistence.
  - `.github/modernize/rearchitecture/artifacts/units/offline-fetch-handler/bindings.yaml` — preserve lifecycle listeners and relative registration.
  - `.github/modernize/rearchitecture/artifacts/units/offline-fetch-handler/unit_decomposition.yaml` — evidence for the application/scientific storage split only.
- Filter global rows:
  - `wire_contracts.yaml`: `unit == offline-fetch-handler`
  - `shared_modules.yaml`: `used_by_units` includes `offline-fetch-handler`
  - `cross_unit_state.yaml`: both application and scientific cache flows
  - `seams.yaml`: application-cache/scientific-network declared seam
- Completion evidence: application shell still installs, versions, clears, and reloads; legacy scientific cache is removed; browser tests show scientific URLs/bytes never appear in CacheStorage, IndexedDB, OPFS, or localStorage.

### Unit: live-source-probe

- Read first:
  - `.github/modernize/rearchitecture/artifacts/units/live-source-probe/behavior.yaml` — preserve deployed-origin CORS, range, decode, coordinate, and failure behavior.
  - `.github/modernize/rearchitecture/artifacts/units/live-source-probe/bindings.yaml` — preserve the CLI entry and production origin/base URL.
  - `.github/modernize/rearchitecture/artifacts/units/live-source-probe/unit_decomposition.yaml` — optional reuse evidence, not a committed split.
- Filter global rows:
  - `wire_contracts.yaml`: `unit == live-source-probe`
  - `shared_modules.yaml`: `used_by_units` includes `live-source-probe`
  - `cross_unit_state.yaml`: none currently
  - `seams.yaml`: external source/metadata declared seam
- Completion evidence: existing terrain probes still pass; bounded format-preserving sources cover each required decoder/topology; probes verify real decoder metadata/chunk access rather than prefix transport alone; failures identify transport, size, metadata, decode, coordinate, or sample cause without retaining source bytes.
