"""Record the re3data Geosciences index and its published institution links."""

import argparse
from collections import defaultdict
import csv
import io
import json
from pathlib import Path
import tempfile
from urllib.parse import urlsplit
from urllib.request import urlopen
from xml.etree import ElementTree
from zipfile import ZipFile

INDEX = "https://www.re3data.org/api/v40/repositories?subjects%5B%5D=34"
EXPORT = "https://www.re3data.org/export/re3data-repositories.zip"
ROOT = Path(__file__).parent.resolve()
INVENTORY = ROOT / "re3data-geosciences.csv"


def fetch(url):
    with urlopen(url, timeout=30) as response:
        return response.read()


def institutions(repository):
    for institution in repository.findall("{*}institution"):
        ror = next((
            identifier.findtext("{*}institutionIdentifierUrl")
            for identifier in institution.findall("{*}institutionIdentifier")
            if identifier.findtext("{*}institutionIdentifierType") == "ROR"
        ), "")
        yield [
            institution.findtext("{*}institutionName"),
            institution.findtext("{*}institutionCountry"),
            ror,
            " ".join(sorted(node.text for node in institution.findall("{*}responsibilityType") if node.text)),
        ]


def inventory():
    index = ElementTree.fromstring(fetch(INDEX))
    records = index.findall("repository")
    ids = [entry.findtext("id") for entry in records]
    if not ids or any(not identifier or not identifier.startswith("r3d") or not identifier[3:].isdigit() for identifier in ids):
        raise ValueError("The Geosciences index contains invalid repository IDs.")
    if len(ids) != len(set(ids)):
        raise ValueError("The Geosciences index contains duplicate repository IDs.")

    entries = {entry.findtext("id"): entry for entry in records}
    with ZipFile(io.BytesIO(fetch(EXPORT))) as archive:
        data = []
        for identifier in sorted(ids):
            tree = ElementTree.fromstring(archive.read(identifier[3:] + ".xml"))
            repository = tree.find("{*}repository")
            if repository is None or repository.findtext("{*}identifiers/{*}re3data") != identifier:
                raise ValueError(f"The daily export has an invalid record for {identifier}.")
            fields = [
                identifier,
                entries[identifier].findtext("name"),
                repository.findtext("{*}repositoryUrl"),
                entries[identifier].findtext("doi"),
            ]
            owners = list(institutions(repository)) or [["", "", "", ""]]
            data.extend(fields + institution for institution in owners)

    write_csv(INVENTORY, ["repository_id", "repository", "repository_url", "registry_doi",
                          "institution", "institution_country", "institution_ror", "roles"], data)
    countries = {row[5] for row in data if row[5]}
    print(f"Recorded {len(ids)}/{len(records)} repositories with "
          f"{len(data)} institution rows and {len(countries)} institution-country codes.")


def write_csv(target, header, rows):
    with tempfile.NamedTemporaryFile(mode="w", newline="", encoding="utf-8", dir=target.parent,
                                     delete=False) as output:
        writer = csv.writer(output, lineterminator="\n")
        writer.writerow(header)
        writer.writerows(rows)
    Path(output.name).replace(target)


def scope(address):
    url = urlsplit(address)
    return (url.hostname or "").removeprefix("www."), url.path.rstrip("/")


def coverage():
    with INVENTORY.open(newline="", encoding="utf-8") as source:
        records = list(csv.DictReader(source))
    repositories = {row["repository_id"]: row["repository_url"] for row in records}
    paths = defaultdict(lambda: defaultdict(set))
    for identifier, website in repositories.items():
        host, path = scope(website)
        if host:
            paths[host][path].add(identifier)

    candidates = json.loads((ROOT / "source-catalog.json").read_bytes())["entries"]
    covered = set()
    for dataset in candidates:
        for resource in dataset.get("resources", ()):
            declared = (resource.get("metadata") or {}).get("re3dataId")
            if declared in repositories:
                covered.add(declared)
                continue
            host, path = scope(resource["url"])
            matches = [prefix for prefix in paths.get(host, ()) if path == prefix or path.startswith(prefix + "/")]
            if matches:
                best = paths[host][max(matches, key=len)]
                if len(best) == 1:
                    covered.update(best)

    known_rors = defaultdict(set)
    for row in records:
        if row["institution_ror"]:
            known_rors[row["institution_country"], row["institution"].casefold()].add(row["institution_ror"])

    owners = {}
    published = defaultdict(set)
    for row in records:
        if not row["institution"] or {"general", "technical"}.isdisjoint(row["roles"].split()):
            continue
        name, country, ror = row["institution"], row["institution_country"], row["institution_ror"]
        matching_rors = known_rors[country, name.casefold()]
        if not ror and len(matching_rors) == 1:
            ror = next(iter(matching_rors))
        identity = ror or f"{country}/{name.casefold()}"
        owners.setdefault(identity, (name, country, ror))
        published[identity].add(row["repository_id"])

    headings = ["institution", "country", "ror", "published_repositories", "repositories_with_candidates",
                "candidate_coverage_percent"]
    rows = []
    for identity, owner in sorted(owners.items(), key=lambda entry: (entry[1][1], entry[1][0].casefold())):
        published_ids = published[identity]
        collected = len(published_ids & covered)
        rows.append([*owner, len(published_ids), collected, round(100 * collected / len(published_ids), 1)])
    write_csv(ROOT / "institution-coverage.csv", headings, rows)
    print(f"Tracked candidate coverage for {len(rows)} institutions and linked {len(covered)} registry repositories.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--coverage", action="store_true", help="Report candidate coverage from the saved registry snapshot.")
    if parser.parse_args().coverage:
        coverage()
    else:
        inventory()
