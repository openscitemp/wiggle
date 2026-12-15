#include <math.h>

/* Calov & Greve (2005), equation 6, integrated over one constant-mean interval. */
void snow_pdd_step(int count, double days, double factor, double sigma,
                   double snow_temperature, double rain_temperature,
                   const double *temperature, const double *precipitation,
                   const double *valid, double *state, double *output) {
  for (int i = 0; i < count; i++) {
    if (valid[i] != 1) continue;
    double t = temperature[i];
    double positive = fmax(t, 0);
    if (sigma > 0) {
      double z = t / sigma;
      positive = sigma / sqrt(2 * M_PI) * exp(-0.5 * z * z)
                 + t / 2 * erfc(-z / sqrt(2));
    }
    double pdd = fmax(positive, 0) * days;
    double fraction = fmin(1, fmax(0, (rain_temperature - t)
                                      / (rain_temperature - snow_temperature)));
    double snowfall = precipitation[i] * fraction;
    double available = state[i] + snowfall;
    double melt = fmin(available, factor * pdd);
    state[i] = available - melt;
    output[5 * i] = state[i];
    output[5 * i + 1] = snowfall;
    output[5 * i + 2] = melt;
    output[5 * i + 3] = precipitation[i] - snowfall + melt;
    output[5 * i + 4] = pdd;
  }
}
