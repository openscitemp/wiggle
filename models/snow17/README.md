# SNOW-17 candidate adapter

The Fortran files and Apache-2.0 license come from [NOAA-OWP/snow17, revision 0228bca51b3ed3aea28c81a963879dd0ff74453f](https://github.com/NOAA-OWP/snow17/tree/0228bca51b3ed3aea28c81a963879dd0ff74453f/src/snow19).
The scientific description is [Anderson (2006), Snow Accumulation and Ablation Model — SNOW-17](https://www.weather.gov/media/owp/oh/hrl/docs/22snow17.pdf).

This is a land snowpack model with accumulation, melt, refreezing, liquid storage, outflow, and snow depth. It does not model glacier dynamics or ocean sea ice. The built-in seasonal melt curve assumes the Northern Hemisphere. The adapter rejects Southern Hemisphere grids with that curve; it does not invent a hemisphere correction. All 22 parameters must be supplied explicitly. Precipitation may declare `mm` for a timestep total or `mm/day` for a rate integrated over the step duration; input arrays remain unchanged. No globally calibrated defaults or production forcing configuration are supplied here.

`bridge.c` passes each cell's carryover state to the original routines, keeps its previous air temperature, and converts snow water equivalent from metres to millimetres. It skips explicitly masked cells. Missing forcing invalidates a cell until reset. The typed worker scenario service owns state, cancellation, reset and release; `ScientificFieldService` owns all input reads. Renderers receive existing generic field batches.

Build dependencies: f2c, libf2c2-dev, Emscripten. On Debian/Ubuntu: `sudo apt-get install f2c libf2c2-dev emscripten`. `npm test`, `npm run build`, and `npm run dev` generate the module under ignored `.generated/`. No scientific data is preprocessed. Checked locally with f2c 20240504, Emscripten 3.1.69 and GNU Fortran 14.2.0.

The build expands two Fortran 90 whole-array assignments into equivalent loops for f2c. Source whitespace is normalized; equations are unchanged. f2c uses saved local variables. Upstream `AESC19` reads an uninitialized local `TINY`; the independent native reference is compiled with `-fno-automatic` to match the saved-local storage. This is an explicit compiler assumption, not a claim that the upstream issue has been repaired. Link signature warnings are fatal.

`python3 scripts/snow17-reference.py` independently compiles the original Fortran with gfortran and emits synthetic numeric fixtures without using the C bridge. `test/scenarios.test.ts` compares the browser module's SWE, depth, outflow and snowfall against those fixtures for 154 steps across all eight supported timesteps, latitude, elevation, season, rain, freezing and melting cases. These checks establish implementation agreement, not global scientific calibration.

The module has a fixed 64 MiB memory. A scenario is limited to 262,144 cells; the service allows two live scenarios. Steps compute on temporary state and commit only after cancellation and numeric checks succeed. Model state and forcing remain transient; no browser persistence is used.

The carryover layout depends on the timestep. Its duration is fixed by the first successfully committed step; changing it requires reset. A cancelled step does not fix the duration.
