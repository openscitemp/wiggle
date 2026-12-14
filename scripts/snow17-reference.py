"""Emit bounded fixtures from the unmodified NOAA Fortran, without the browser ABI."""
import ctypes
from datetime import datetime, timedelta
import json
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "models" / "snow17"
PARAMETERS = [1, 1.05, 0.6, 0.04, 1000, 0.15, 0.1, 1, 1, 0.04, 0,
              0.05, 0.09, 0.16, 0.31, 0.54, 0.74, 0.84, 0.89, 0.93, 0.97, 1]
TEMPERATURE = [-10, -8, -3, -1, 0, 1, 3, 8, 5, -5, 4, 10, 0, -12]
PRECIPITATION = [10, 20, 8, 0, 0, 5, 20, 0, 10, 5, 0, 0, 2, 10]

with tempfile.TemporaryDirectory(prefix="wiggle-snow17-reference-") as directory:
    library = Path(directory) / "snow17.so"
    # Match f2c's documented saved-local storage; upstream AESC19 otherwise reads an uninitialized TINY.
    subprocess.run(["gfortran", "-shared", "-fPIC", "-fno-automatic", "-std=legacy", "-fallow-argument-mismatch", "-ffp-contract=off",
                    *map(str, sorted(SOURCE.glob("*.f"))), "-o", str(library)], check=True)
    model = ctypes.CDLL(str(library)).exsnow19_
    model.argtypes = [ctypes.POINTER(ctypes.c_int32)] * 5 + [ctypes.POINTER(ctypes.c_float)] * 23
    cases = []
    for latitude, elevation, pressure, month, hours in [(50, 0, 1013.25, 1, 24), (70, 0, 1013.25, 7, 24),
           (50, 3000, 700, 7, 24), (0, 0, 1013.25, 1, 24),
           *[(50, 0, 1013.25, 7, hours) for hours in (1, 2, 3, 4, 6, 8, 12)],
           (50, 3000, 1013.25, 1, 24), (50, 0, 1013.25, 7, 24),
           (50, 0, 1013.25, 4, 24), (70, 0, 1013.25, 4, 24)]:
        state = (ctypes.c_float * 19)()
        previous = ctypes.c_float(0)
        parameters = [ctypes.c_float(value) for value in PARAMETERS[:11]]
        curve = (ctypes.c_float * 11)(*PARAMETERS[11:])
        expected = []
        start = datetime(2026, month, 1)
        for index, (temperature, precipitation) in enumerate(zip(TEMPERATURE, PRECIPITATION)):
            date = start + timedelta(hours=index * hours)
            integers = [ctypes.c_int32(value) for value in [hours * 3600, hours, date.day, date.month, date.year]]
            rain, swe, snow, depth = [ctypes.c_float(0) for _ in range(4)]
            model(*map(ctypes.byref, integers), ctypes.byref(ctypes.c_float(precipitation)),
                  ctypes.byref(ctypes.c_float(temperature)), ctypes.byref(rain), ctypes.byref(swe),
                  ctypes.byref(snow), ctypes.byref(depth), ctypes.byref(ctypes.c_float(latitude)),
                  *map(ctypes.byref, parameters), ctypes.byref(ctypes.c_float(elevation)),
                  ctypes.byref(ctypes.c_float(pressure)), curve, state, ctypes.byref(previous))
            previous.value = temperature
            expected.append([swe.value * 1000, depth.value, rain.value, snow.value])
        cases.append({"latitude": latitude, "elevation": elevation, "pressure": pressure,
                      "start": start.strftime("%Y-%m-%dT%H:00:00Z"), "hours": hours, "expected": expected})
    print(json.dumps({"reference": "NOAA-OWP/snow17@0228bca51b3ed3aea28c81a963879dd0ff74453f",
                      "compiler_storage": "gfortran -fno-automatic; matches f2c saved locals",
                      "parameters": PARAMETERS, "temperature": TEMPERATURE,
                      "precipitation": PRECIPITATION, "cases": cases}, indent=2))
