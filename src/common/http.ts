export function mediaType(contentType: string | null): string {
    const [type = ""] = (contentType ?? "").split(";", 1);

    return type.trim().toLowerCase();
}

export function isJsonMediaType(type: string): boolean {
    return (
        type !== "application/problem+json" &&
        (type === "application/json" || /^[^\s/]+\/[^\s/]+\+json$/u.test(type))
    );
}

export function parseContentRange(value: string | null) {
    const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/u.exec(value ?? "");
    if (!range) return undefined;
    const first = Number(range[1]);
    const last = Number(range[2]);
    if (![first, last].every(Number.isSafeInteger) || first > last)
        return undefined;
    if (range[3] === "*") return { first, last, total: undefined };
    const total = Number(range[3]);
    if (!Number.isSafeInteger(total) || total <= last) return undefined;

    return { first, last, total };
}
