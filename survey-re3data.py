"""Record the re3data Geosciences index and its published institution links."""

import csv
import io
from pathlib import Path
import tempfile
from urllib.request import urlopen
from xml.etree import ElementTree
from zipfile import ZipFile

INDEX = "https://www.re3data.org/api/v40/repositories?subjects%5B%5D=34"
EXPORT = "https://www.re3data.org/export/re3data-repositories.zip"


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


def main():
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

    target = Path(__file__).with_name("re3data-geosciences.csv")
    with tempfile.NamedTemporaryFile(mode="w", newline="", encoding="utf-8", dir=target.parent,
                                     delete=False) as output:
        writer = csv.writer(output, lineterminator="\n")
        writer.writerow(["repository_id", "repository", "repository_url", "registry_doi",
                         "institution", "institution_country", "institution_ror", "roles"])
        writer.writerows(data)
    Path(output.name).replace(target)
    countries = {row[5] for row in data if row[5]}
    print(f"Recorded {len(ids)}/{len(records)} repositories with "
          f"{len(data)} institution rows and {len(countries)} institution-country codes.")


if __name__ == "__main__":
    main()
