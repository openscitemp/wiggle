import MiniSearch from "minisearch";
import type { CatalogEntry } from "./catalog.ts";
import type { DatasourceFacets, DatasourceFilters } from "./protocol.ts";

function years(label: string): [number, number][] {
  const match = /^(?:from |through )?(\d{4})(?:-\d{2}(?:-\d{2})?)?(?: to (\d{4})(?:-\d{2}(?:-\d{2})?)?)?$/u.exec(label);
  if (!match) return [];
  const first = Number(match[1]);
  const last = match[2] ? Number(match[2]) : first;
  return first > 0 && first <= last ? [[first, last]] : [];
}

export function indexDatasources(entries: readonly CatalogEntry[]) {
  const keywords = new MiniSearch<{ id: string; text: string }>({
    fields: ["text"],
    tokenize: text => text.normalize("NFKC").match(/[\p{L}\p{M}\p{N}]+/gu) ?? [],
    searchOptions: { combineWith: "AND", prefix: true },
  });
  const subjects = new Set<string>();
  const institutions = new Set<string>();
  const calendarYears = new Set<number>();
  let hasUndated = false;
  const datasets = entries.flatMap(dataset => {
    if (dataset.kind !== "dataset") return [];
    const topics = new Set<string>();
    const organizations = new Set<string>();
    const intervals: [number, number][] = [];
    for (const [category, tag, date] of dataset.categories) {
      if (category === "institution") {
        if (tag) organizations.add(tag);
      } else if (category === "date") {
        if (date) intervals.push(...years(date));
      } else if (category) {
        topics.add(category);
        if (tag) topics.add(`${category} › ${tag}`);
      }
    }
    const providers = [...new Set(dataset.resources.map(resource => resource.provider))];
    if (!organizations.size) providers.forEach(provider => organizations.add(provider));
    topics.forEach(topic => subjects.add(topic));
    organizations.forEach(name => institutions.add(name));
    hasUndated ||= !intervals.length;
    for (const [first, last] of intervals) {
      for (let year = first; year <= last; year++) calendarYears.add(year);
    }
    const text = [dataset.id, dataset.name, ...dataset.categories.flat(), ...providers].join(" ");
    keywords.add({ id: dataset.id, text });
    return [{ dataset, topics, organizations, intervals }];
  });
  const facets: DatasourceFacets = {
    subjects: [...subjects].sort((a, b) => a.localeCompare(b)),
    institutions: [...institutions].sort((a, b) => a.localeCompare(b)),
    years: [...calendarYears].sort((a, b) => b - a),
    hasUndated,
  };

  return {
    facets,
    search(query: string, { subject, institution, year }: DatasourceFilters = {}) {
      const matchingIds = query.trim() ? new Set(keywords.search(query).map(match => match.id)) : undefined;
      return datasets.filter(({ dataset, topics, organizations, intervals }) =>
        (!matchingIds || matchingIds.has(dataset.id))
        && (!subject || topics.has(subject))
        && (!institution || organizations.has(institution))
        && (year === undefined || (year === "undated"
          ? !intervals.length
          : intervals.some(([first, last]) => first <= year && year <= last))))
        .map(({ dataset }) => dataset);
    },
  };
}
