"""Emit fixtures using an external, unmodified PyPDD checkout, never the browser kernel."""
import calendar
import hashlib
import importlib.util
import json
from pathlib import Path
import sys

import numpy as np

source = Path(sys.argv[1]) / "pypdd.py"
assert hashlib.sha256(source.read_bytes()).hexdigest() == "3c66074376310d201ff7cd387aac2a0f510e249e26e1d9b5328058ef09eba267"
spec = importlib.util.spec_from_file_location("pypdd", source)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
year_days = 365.242198781  # PyPDD's rate convention, cancelled when integrating each calendar interval.
ice_density = 917.0
temperatures = [-8, -6, 0, 6, 12, 18, 20, 18, 12, 6, 0, -6]
precipitation = [80, 60, 70, 50, 60, 70, 60, 60, 70, 80, 90, 80]
parameters = {"melt_factor_snow": 3.0, "temperature_stddev": 3.5,
              "snow_temperature": 0.0, "rain_temperature": 2.0, "lapse_rate": 6.5}
cases = []
for name, temp, elevation, reference_elevation, sigma, year in [
        ("northern_midlatitude", temperatures, 500, 500, 3.5, 2026),
        ("southern_midlatitude", temperatures[6:] + temperatures[:6], 500, 500, 3.5, 2026),
        ("equatorial", [25] * 12, 500, 500, 3.5, 2026),
        ("high_latitude", [t - 12 for t in temperatures], 500, 500, 3.5, 2026),
        ("mountain", temperatures, 2500, 500, 3.5, 2026),
        ("below_reference", temperatures, -100, 500, 3.5, 2026),
        ("zero_variability", temperatures, 500, 500, 0, 2026),
        ("published_sigma5", temperatures, 500, 500, 5, 2026),
        ("leap_year", temperatures, 500, 500, 3.5, 2024),
        ("extremes", [-90, -60, -30, -10, -1, 0, 1, 2, 10, 60, -5, 5], 0, 0, 0.1, 2026)]:
    p = dict(parameters, temperature_stddev=sigma)
    model = module.PDDModel(pdd_factor_snow=p["melt_factor_snow"] / ice_density,
                            pdd_factor_ice=0, refreeze_snow=0, refreeze_ice=0,
                            temp_snow=p["snow_temperature"], temp_rain=p["rain_temperature"])
    state = 0.0
    expected = []
    for month, (t, prec) in enumerate(zip(temp, precipitation), 1):
        days = calendar.monthrange(year, month)[1]
        corrected = np.asarray(t - p["lapse_rate"] * (elevation - reference_elevation) / 1000)
        with np.errstate(divide="ignore", invalid="ignore"):
            pdd = float(model.inst_pdd(corrected, np.asarray(sigma))) * days / year_days
        snowfall = float(model.accu_rate(corrected, np.asarray(prec / ice_density * year_days / days))) * days / year_days
        # The reference melt routine is linear in available mass and PDD; use its annual rate convention.
        melt, ice_melt = model.melt_rates(np.asarray((state + snowfall) * year_days / days),
                                          np.asarray(pdd * year_days / days))
        melt = float(melt) * days / year_days
        assert float(ice_melt) == 0
        state += snowfall - melt
        expected.append([state * ice_density, snowfall * ice_density, melt * ice_density,
                         prec - snowfall * ice_density + melt * ice_density, pdd])
    cases.append({"name": name, "year": year, "temperature": temp, "precipitation": precipitation,
                  "elevation": elevation, "reference_elevation": reference_elevation,
                  "parameters": p, "expected": expected})
print(json.dumps({"reference": "juseg/pypdd@735fb3b6bdd5a5d3fcf646e411604d7963f11a76",
                  "source_sha256": hashlib.sha256(source.read_bytes()).hexdigest(),
                  "oracle": "Unmodified inst_pdd, accu_rate, melt_rates; explicit calendar integration, no annual interpolation",
                  "ice_density_kg_m3": ice_density, "cases": cases}, indent=2))
