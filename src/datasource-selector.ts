import type { Dataset, Resource } from "./data/catalog/index.ts";
import type { DataLayer } from "./data/client.ts";
import {
    datasourceQueryLimit,
    type DatasourceFilters,
} from "./data/protocol.ts";

type Field = readonly [label: string, value: string | Node];
const numbers = new Intl.NumberFormat();
const pageSize = 50;

function element<T extends HTMLElement>(id: string): T {
    return document.getElementById(id) as T;
}

function fields(target: HTMLElement, values: readonly Field[]): void {
    target.replaceChildren(
        ...values.flatMap(([label, value]) => {
            const term = document.createElement("dt");
            const definition = document.createElement("dd");
            term.textContent = label;
            definition.append(value);

            return [term, definition];
        }),
    );
}

function list(values: readonly string[]): HTMLElement {
    const result = document.createElement("ul");

    for (const value of values) {
        const item = document.createElement("li");
        item.textContent = value;
        result.append(item);
    }

    return result;
}

function resourceFields(resource: Resource): Field[] {
    const values: Field[] = [
        ["Provider", resource.provider],
        ["Kind", resource.kind],
        ["Formats", resource.formats.join(", ")],
        ["URL", resource.url],
    ];

    if (resource.references.length)
        values.push(["References", list(resource.references)]);
    if (resource.verificationGroup)
        values.push(["Verification group", resource.verificationGroup]);
    if (resource.canonicalProbe)
        values.push([
            "Group canonical probe",
            `${resource.canonicalProbe.kind} ${resource.canonicalProbe.url}`,
        ]);
    if (resource.probes?.length)
        values.push([
            "Declared probes",
            list(resource.probes.map((probe) => `${probe.kind} ${probe.url}`)),
        ]);
    if (resource.metadata)
        values.push([
            "Resource metadata",
            JSON.stringify(resource.metadata, null, 2),
        ]);

    return values;
}

function message(error: unknown, fallback: string): string {
    return error instanceof Error ? error.message : fallback;
}

export async function mountDatasourceSelector(data: DataLayer): Promise<void> {
    const controls = element("datasource-controls");
    const search = element<HTMLFormElement>("datasource-search");
    const input = element<HTMLInputElement>("datasource-query");
    const subject = element<HTMLSelectElement>("datasource-subject");
    const institution = element<HTMLSelectElement>("datasource-institution");
    const year = element<HTMLSelectElement>("datasource-year");
    const results = element("datasource-results");
    const selector = element<HTMLSelectElement>("datasource-select");
    const previous = element<HTMLButtonElement>("datasource-previous");
    const next = element<HTMLButtonElement>("datasource-next");
    const details = element("datasource-details");
    const detailStatus = element("datasource-detail-status");
    const name = element("datasource-name");
    const datasetFields = element("datasource-fields");
    const resources = element<HTMLSelectElement>("resource-select");
    const resourceDetails = element("resource-fields");
    let pageRequest: AbortController | undefined;
    let detailRequest: AbortController | undefined;
    let offset = 0;
    let query = "";
    let filters: DatasourceFilters = {};

    function clearDetails(): void {
        detailRequest?.abort();
        details.hidden = true;
        detailStatus.textContent = "";
        resources.onchange = null;
    }

    function showDataset(dataset: Dataset): void {
        name.textContent = dataset.name;
        const values: Field[] = [
            ["ID", dataset.id],
            [
                "Categories",
                dataset.categories.map((path) => path.join(" › ")).join(", "),
            ],
            ["Resources", numbers.format(dataset.resources.length)],
        ];

        if (typeof dataset.description === "string" && dataset.description)
            values.push(["Description", dataset.description]);
        if (typeof dataset.status === "string" && dataset.status)
            values.push(["Status", dataset.status]);
        if (dataset.selection)
            values.push([
                "Selection metadata",
                JSON.stringify(dataset.selection),
            ]);
        fields(datasetFields, values);
        resources.replaceChildren(
            ...dataset.resources.map((resource, index) => {
                const { pathname, hostname } = new URL(resource.url);
                const leaf =
                    pathname.split("/").filter(Boolean).at(-1) ?? hostname;

                return new Option(
                    `${index + 1}. ${leaf} (${resource.provider})`,
                    String(index),
                );
            }),
        );

        function showResource() {
            const resource = dataset.resources[resources.selectedIndex];
            fields(resourceDetails, resource ? resourceFields(resource) : []);
        }

        resources.onchange = showResource;
        showResource();
        details.hidden = false;
    }

    async function select(id: string): Promise<void> {
        clearDetails();
        if (!id) return;
        const request = (detailRequest = new AbortController());
        detailStatus.textContent = "Loading datasource information…";

        try {
            const entry = await data.getEntry(id, request.signal);
            if (request.signal.aborted) return;

            if (entry?.kind !== "dataset") {
                detailStatus.textContent = "This datasource is unavailable.";

                return;
            }

            showDataset(entry);
            detailStatus.textContent = "";
        } catch (error) {
            if (!request.signal.aborted)
                detailStatus.textContent = message(
                    error,
                    "Unable to load datasource information.",
                );
        }
    }

    async function loadPage(
        nextQuery: string,
        nextOffset: number,
        nextFilters: DatasourceFilters,
    ): Promise<void> {
        pageRequest?.abort();
        const request = (pageRequest = new AbortController());
        clearDetails();
        selector.replaceChildren(new Option("Select a datasource", ""));
        selector.disabled = previous.disabled = next.disabled = true;
        results.textContent = "Loading datasources…";

        try {
            const page = await data.searchDatasources(
                nextQuery,
                nextOffset,
                pageSize,
                request.signal,
                nextFilters,
            );

            if (request.signal.aborted) return;
            query = nextQuery;
            offset = nextOffset;
            filters = nextFilters;

            if (!page.entries.length) {
                results.textContent = "No matching datasources.";

                return;
            }

            selector.append(
                ...page.entries.map(
                    (entry) =>
                        new Option(`${entry.name} (${entry.id})`, entry.id),
                ),
            );
            selector.disabled = false;
            const end = offset + page.entries.length;
            previous.disabled = offset === 0;
            next.disabled = end >= page.total;
            results.textContent = `Showing ${numbers.format(offset + 1)}–${numbers.format(end)} of ${numbers.format(page.total)} datasources.`;
        } catch (error) {
            if (!request.signal.aborted)
                results.textContent = message(
                    error,
                    "Unable to find datasources.",
                );
        }
    }

    const facets = await data.listDatasourceFacets();
    subject.replaceChildren(
        new Option("All subjects", ""),
        ...facets.subjects.map((value) => new Option(value, value)),
    );
    institution.replaceChildren(
        new Option("All institutions", ""),
        ...facets.institutions.map((value) => new Option(value, value)),
    );
    year.replaceChildren(
        new Option("All years", ""),
        ...facets.years.map(
            (value) => new Option(String(value), String(value)),
        ),
    );
    if (facets.hasUndated)
        year.append(new Option("No calendar date", "undated"));
    input.maxLength = datasourceQueryLimit;
    search.addEventListener("submit", (event) => {
        event.preventDefault();
        const value = year.value;
        const selectedYear =
            value === "undated" ? value : value ? Number(value) : undefined;

        void loadPage(input.value.trim(), 0, {
            subject: subject.value,
            institution: institution.value,
            year: selectedYear,
        });
    });
    selector.addEventListener("change", () => {
        void select(selector.value);
    });
    previous.addEventListener("click", () => {
        void loadPage(query, offset - pageSize, filters);
    });
    next.addEventListener("click", () => {
        void loadPage(query, offset + pageSize, filters);
    });
    controls.hidden = false;
    await loadPage("", 0, {});
}
