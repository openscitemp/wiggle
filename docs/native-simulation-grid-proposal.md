# Native simulation-grid contract

Status: proposed for the newly confirmed sea-ice and glacier-dynamics scope; no implementation or approval claimed. The completed forcing-provider/UI work is merged separately.

The current ScenarioGrid describes a single regular EPSG:4326 rectangle. The provider samples every input onto its same cell centers, while ScalarTile bounds describe geographic display pixels. This works for the existing independent-cell snow candidate. It does not express a projected computational grid, grid metrics, staggered state variables or vector-component frames for a spatial dynamics solver.

Concrete check: opening a bounded 512×512 scenario with metre-domain bounds [-500000,-500000,500000,500000] is rejected by ScenarioManager before constructing a model. Relabeling those metres as degrees, hiding a CRS in numeric parameters, or feeding already rendered tiles back into a solver would not establish the required geometry.

Scientific references establish the needed distinction:

- [PISM computational grids](https://www.pism.io/doxygen/classpism_1_1Grid.html) use a rectangular computational domain with equally spaced horizontal map-plane coordinates and stencil/ghost-neighbor access. Its [input remapping](https://www.pism.io/docs/manual/practical-usage/interpolation.html) distinguishes source and internal grids and supports on-the-fly reprojection, including conservative fine-to-coarse remapping. Its [SIA scheme](https://www.pism.io/docs/manual/modeling-choices/dynamics/sia.html) evaluates surface gradients on staggered locations.
- [CICE grid implementation](https://cice-consortium-cice.readthedocs.io/en/cice6.5.0/user_guide/ug_implementation.html) distinguishes thermodynamic centers from dynamic velocity locations, grid-aligned component frames, metric lengths, areas and masks. The [dynamics discretization](https://cice-consortium-cice.readthedocs.io/en/cice6.6.3/science_guide/sg_dynamics.html) uses these metrics and locations. These are scientific references for the contract, not a claim that either complete package is browser-ready.

The proposed extension keeps the approved ownership boundaries:

1. Scenario definitions declare a computational grid with authoritative CRS, coordinates/registration, units, cell metrics and variable staggering. A geographic display grid is a separate read request. Reuse existing topology types where they carry the required information.
2. FieldDataset still owns source decoding. The forcing provider requests data on the computational grid through a shared worker sampling/remapping contract, preserving masks and units. Vector inputs require declared component frame, joint masks and correct rotation. Extensive quantities need an explicit conservative path. Unsupported source geometry remains an error.
3. ScenarioService still owns state, reset, advance and committed time. Models operate on their native grid. A generic output read/probe path converts current native results into the existing normalized FieldBatch layers for the views; models and renderers do not call each other. No scientific browser persistence or historical-result store is introduced.
4. Bring forward only the Fieldglass native-coordinate/bulk-sampling and vector-frame operations actually required for these paths. Do not parse or guess absent coordinates/frames in Wiggle. General vector rendering/particles and physical Zarr time/vertical axes remain deferred unless separately required and approved. An isolated library branch and explicit dependency pins keep that work reviewable.

Acceptance must include native-coordinate/registration fixtures; a published glacier verification problem such as the Halfar dome with a reference implementation; sea-ice transport/momentum reference cases; mass/energy and positivity checks; vector rotation and joint-mask fixtures; conservative remapping; source edges/seams/polar cases; cancellation without partial commit; bounded transient memory and 100 MB input admission; no scientific persistence; and the existing full production browser/60-second p95≤33 ms gate. Production profiles still need authoritative present-day initial conditions and forcing. The existing weather/climatology distinction remains mandatory.

The alternative is to keep the Fieldglass/native-grid work deferred and explicitly defer the dependent sea-ice/glacier dynamics with it, while continuing independent land-snow and uniform-water work. A thermodynamic-only or observation-replay substitute does not satisfy the requested dynamics scope.
