const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const MID_MONTH = [15, 45, 74, 105, 135, 166, 196, 227, 258, 288, 319, 349] as const;
const SPLINE_DAYS = [MID_MONTH[10] - 365, MID_MONTH[11] - 365,
  ...MID_MONTH, MID_MONTH[0] + 365, MID_MONTH[1] + 365];
const MELT_PER_DEGREE = 0.84;
const WATER_HEAT_CAPACITY = 4.186;
const ICE_FUSION_HEAT = 333.5;
const SNOW_COVER_THRESHOLD = 1;

export interface SnowSimulation {
  persistent: boolean;
  snowDays: number;
  snowWaterEquivalent: number;
}

function eventSize(temperature: number): number {
  if (temperature < 5) return 5;
  if (temperature < 10) return 10;
  if (temperature < 15) return 15;
  return 20;
}

function longestThawEnd(temperature: Float64Array): number {
  let end = -1;
  let longest = 0;
  for (let day = 0; day < 365; day++) {
    if ((temperature[day] ?? 0) > 0) continue;
    let next = day + 1;
    let length = 0;
    while ((temperature[next % 365] ?? 0) > 0) {
      next++;
      length++;
    }
    if (length > longest) {
      longest = length;
      end = next - 1;
    }
  }
  return end < 0 ? -1 : end % 365;
}

export class SnowSimulator {
  private readonly dailyPrecipitation = new Float64Array(365);
  private readonly dailyTemperature = new Float64Array(365);
  private readonly snow = new Float64Array(365);
  private readonly splineSecondDerivative = new Float64Array(16);
  private readonly splineWork = new Float64Array(16);
  private readonly splineValues = new Float64Array(16);

  simulate(
    monthlyTemperature: ArrayLike<number>,
    monthlyPrecipitation: ArrayLike<number>,
    dayOfYear: number,
  ): SnowSimulation {
    if (monthlyTemperature.length !== 12 || monthlyPrecipitation.length !== 12
      || !Number.isInteger(dayOfYear) || dayOfYear < 1 || dayOfYear > 365) {
      throw new Error("A snow simulation needs twelve monthly values and a day from 1 to 365.");
    }
    for (let month = 0; month < 12; month++) {
      if (!Number.isFinite(monthlyTemperature[month]) || !Number.isFinite(monthlyPrecipitation[month])
        || (monthlyPrecipitation[month] ?? -1) < 0) throw new Error("Invalid monthly climate values.");
    }
    this.interpolateTemperature(monthlyTemperature);
    this.distributePrecipitation(monthlyTemperature, monthlyPrecipitation);
    return this.accumulate(dayOfYear - 1);
  }

  private interpolateTemperature(monthly: ArrayLike<number>): void {
    const values = this.splineValues;
    values[0] = monthly[10] ?? Number.NaN;
    values[1] = monthly[11] ?? Number.NaN;
    for (let month = 0; month < 12; month++) values[month + 2] = monthly[month] ?? Number.NaN;
    values[14] = monthly[0] ?? Number.NaN;
    values[15] = monthly[1] ?? Number.NaN;

    const second = this.splineSecondDerivative;
    const work = this.splineWork;
    second[0] = 0;
    work[0] = 0;
    for (let index = 1; index < 15; index++) {
      const previous = SPLINE_DAYS[index - 1] ?? 0;
      const current = SPLINE_DAYS[index] ?? 0;
      const next = SPLINE_DAYS[index + 1] ?? 0;
      const ratio = (current - previous) / (next - previous);
      const divisor = ratio * (second[index - 1] ?? 0) + 2;
      second[index] = (ratio - 1) / divisor;
      const slopeChange = ((values[index + 1] ?? 0) - (values[index] ?? 0)) / (next - current)
        - ((values[index] ?? 0) - (values[index - 1] ?? 0)) / (current - previous);
      work[index] = (6 * slopeChange / (next - previous) - ratio * (work[index - 1] ?? 0)) / divisor;
    }
    second[15] = 0;
    for (let index = 14; index >= 0; index--) {
      second[index] = (second[index] ?? 0) * (second[index + 1] ?? 0) + (work[index] ?? 0);
    }

    let lower = 1;
    for (let day = 0; day < 365; day++) {
      while ((SPLINE_DAYS[lower + 1] ?? Number.POSITIVE_INFINITY) <= day) lower++;
      const upper = lower + 1;
      const interval = (SPLINE_DAYS[upper] ?? 0) - (SPLINE_DAYS[lower] ?? 0);
      const a = ((SPLINE_DAYS[upper] ?? 0) - day) / interval;
      const b = (day - (SPLINE_DAYS[lower] ?? 0)) / interval;
      this.dailyTemperature[day] = a * (values[lower] ?? 0) + b * (values[upper] ?? 0)
        + ((a ** 3 - a) * (second[lower] ?? 0) + (b ** 3 - b) * (second[upper] ?? 0))
          * interval ** 2 / 6;
    }
  }

  private distributePrecipitation(
    monthlyTemperature: ArrayLike<number>,
    monthlyPrecipitation: ArrayLike<number>,
  ): void {
    this.dailyPrecipitation.fill(0);
    let firstDay = 0;
    for (let month = 0; month < 12; month++) {
      const days = DAYS_IN_MONTH[month];
      const total = monthlyPrecipitation[month] ?? Number.NaN;
      if (days === undefined || !Number.isFinite(total) || total < 0) throw new Error("Invalid monthly precipitation.");
      const events = Math.max(1, Math.min(days, Math.round(total / eventSize(monthlyTemperature[month] ?? 0))));
      const amount = total / events;
      const step = Math.floor(days / events);
      for (let event = 0, day = Math.floor(step / 2); event < events; event++, day += step) {
        this.dailyPrecipitation[firstDay + day] = amount;
      }
      firstDay += days;
    }
  }

  private accumulate(selectedDay: number): SnowSimulation {
    const start = longestThawEnd(this.dailyTemperature);
    if (start < 0) {
      if ((this.dailyTemperature[0] ?? 0) >= 0) return { persistent: false, snowDays: 0, snowWaterEquivalent: 0 };
      const annual = this.dailyPrecipitation.reduce((sum, value) => sum + value, 0);
      const covered = annual >= SNOW_COVER_THRESHOLD;
      return { persistent: covered, snowDays: covered ? 365 : 0, snowWaterEquivalent: annual };
    }

    let equivalent = 0;
    let snowDays = 0;
    let previousDays: number;
    let passes = 0;
    do {
      previousDays = snowDays;
      snowDays = 0;
      for (let offset = 0; offset < 365; offset++) {
        const day = (start + offset) % 365;
        const temperature = this.dailyTemperature[day] ?? 0;
        const precipitation = this.dailyPrecipitation[day] ?? 0;
        if (temperature < 0) equivalent += precipitation;
        else if (equivalent > 0) {
          const melt = temperature * (MELT_PER_DEGREE + WATER_HEAT_CAPACITY / ICE_FUSION_HEAT * precipitation);
          equivalent = Math.max(0, equivalent - melt);
        }
        this.snow[day] = equivalent;
        if (equivalent >= SNOW_COVER_THRESHOLD) snowDays++;
      }
      passes++;
    } while (snowDays !== previousDays && snowDays < 365 && passes < 64);

    let persistent = true;
    for (const value of this.snow) persistent &&= value >= SNOW_COVER_THRESHOLD;
    return {
      persistent,
      snowDays,
      snowWaterEquivalent: this.snow[selectedDay] ?? 0,
    };
  }
}

export function simulateSnow(
  monthlyTemperature: ArrayLike<number>,
  monthlyPrecipitation: ArrayLike<number>,
  dayOfYear: number,
): SnowSimulation {
  return new SnowSimulator().simulate(monthlyTemperature, monthlyPrecipitation, dayOfYear);
}
