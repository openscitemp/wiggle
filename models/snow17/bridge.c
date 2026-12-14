/* Wiggle ABI for NOAA-OWP/snow17 0228bca51b3ed3aea28c81a963879dd0ff74453f; Apache-2.0. */
#include <math.h>
#include <stdint.h>

extern int exsnow19_(int32_t *, int32_t *, int32_t *, int32_t *, int32_t *,
  float *, float *, float *, float *, float *, float *, float *, float *, float *,
  float *, float *, float *, float *, float *, float *, float *, float *, float *,
  float *, float *, float *, float *, float *);

double pow_dd(double *base, double *exponent) { return pow(*base, *exponent); }

/* State is the model's 19 carryover values and previous air temperature, per cell. */
void snow17_step(int32_t count, int32_t day, int32_t month, int32_t year, int32_t hours,
  float *temperature, float *precipitation, float *latitude, float *elevation,
  float *pressure, float *parameters, float *state, float *valid, float *output) {
  int32_t seconds = hours * 3600;
  for (int32_t cell = 0; cell < count; cell++) {
    if (valid[cell] != 1) continue;
    float runoff, swe, snowfall, depth;
    exsnow19_(&seconds, &hours, &day, &month, &year,
      &precipitation[cell], &temperature[cell], &runoff, &swe, &snowfall, &depth,
      &latitude[cell], &parameters[0], &parameters[1], &parameters[2], &parameters[3],
      &parameters[4], &parameters[5], &parameters[6], &parameters[7], &parameters[8],
      &parameters[9], &parameters[10], &elevation[cell], &pressure[cell], &parameters[11],
      &state[cell * 20], &state[cell * 20 + 19]);
    state[cell * 20 + 19] = temperature[cell];
    output[cell * 4] = swe * 1000;
    output[cell * 4 + 1] = depth;
    output[cell * 4 + 2] = runoff;
    output[cell * 4 + 3] = snowfall;
  }
}
