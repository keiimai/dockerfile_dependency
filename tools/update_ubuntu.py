#!/usr/bin/env python3
"""Build the browser's Ubuntu arm64 catalog from an official snapshot."""

import argparse
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import gzip
from http.client import IncompleteRead
import hashlib
import json
import lzma
import os
import subprocess
import time
from pathlib import Path
import re
from socket import gaierror
from urllib.error import ContentTooShortError, HTTPError, URLError
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
COMPONENTS = ("main", "restricted", "universe", "multiverse")
FIELDS = ("Package", "Version", "Architecture", "Depends", "Pre-Depends",
          "Provides", "Multi-Arch", "Conflicts", "Breaks", "Source")
ARTIFACT_FIELDS = ("Filename", "SHA256")
LIBRARY = re.compile(rb"^(?:usr/)?lib/(?:aarch64-linux-gnu/(?:[^/\s]+/)*)?(lib[^/\s]+\.so(?:\.[^/\s]+)?)$")
PACKAGE = re.compile(rb"[a-z0-9][a-z0-9+.-]*")


RETRY_DELAYS = (3, 9, 27)


def transient_failure(error):
    if isinstance(error, HTTPError):
        return error.code in (408, 429, 500, 502, 503, 504)
    if isinstance(error, ContentTooShortError):
        return True
    reason = error.reason if isinstance(error, URLError) else error
    return isinstance(reason, (TimeoutError, ConnectionError, gaierror, IncompleteRead))


def download(url, target, *, expected_sha256=None):
    """Publish a complete download only after its optional expected digest matches."""
    partial = target.with_name(target.name + ".part")
    try:
        for attempt in range(len(RETRY_DELAYS) + 1):
            digest = hashlib.sha256()
            try:
                with urllib.request.urlopen(url, timeout=90) as source, partial.open("wb") as out:
                    for chunk in iter(lambda: source.read(1024 * 1024), b""):
                        out.write(chunk)
                        digest.update(chunk)
                    length = source.headers.get("Content-Length")
                    if length is not None and out.tell() != int(length):
                        raise ContentTooShortError(f"Incomplete response from {url}", None)
            except (URLError, TimeoutError, ConnectionError, IncompleteRead) as error:
                if not transient_failure(error) or attempt == len(RETRY_DELAYS):
                    raise RuntimeError(f"Could not download {url} (attempt {attempt + 1}): {error}") from error
                delay = RETRY_DELAYS[attempt]
                print(f"Retrying {url} in {delay}s after attempt {attempt + 1}: {error}", flush=True)
                time.sleep(delay)
                continue
            actual = digest.hexdigest()
            if expected_sha256 is not None and actual != expected_sha256:
                raise ValueError(f"SHA-256 mismatch: {url}")
            partial.replace(target)
            return actual
    finally:
        partial.unlink(missing_ok=True)


def release_indexes(base, suite, scratch):
    url = f"{base}/dists/{suite}/Release"
    release = scratch / f"{suite}.Release"
    release_hash = download(url, release)
    signature = scratch / f"{suite}.Release.gpg"
    signature_hash = download(url + ".gpg", signature)
    keyring = os.environ.get("UBUNTU_ARCHIVE_KEYRING", "/usr/share/keyrings/ubuntu-archive-keyring.gpg")
    result = subprocess.run(["gpgv", "--homedir", str(scratch), "--status-fd", "1",
                             "--keyring", keyring, str(signature), str(release)],
                            capture_output=True, text=True, check=True)
    signers = re.findall(r"^\[GNUPG:\] VALIDSIG ([0-9A-F]+) ", result.stdout, re.M)
    if not signers:
        raise ValueError(f"No Ubuntu archive signature for {suite}")
    header, sha = release.read_text().split("\nSHA256:\n", 1)
    date = next(line[6:].strip() for line in header.splitlines() if line.startswith("Date: "))
    checksums = {}
    for line in sha.splitlines():
        if not line.startswith(" "):
            break
        digest, _, path = line.split()
        checksums[path] = digest

    sources = [{"kind": "Release", "suite": suite, "url": url, "date": date, "sha256": release_hash,
                "signature": {"url": url + ".gpg", "sha256": signature_hash, "signers": signers,
                              "checkedAt": datetime.now(timezone.utc).isoformat(timespec="seconds")}}]
    paths = [("Packages", f"{component}/binary-arm64/Packages.xz") for component in COMPONENTS]
    paths.append(("Contents", "Contents-arm64.gz"))
    for kind, path in paths:
        sources.append({"kind": kind, "suite": suite, "path": path,
                        "url": f"{base}/dists/{suite}/{path}", "sha256": checksums[path]})
    return sources


def paragraphs(stream):
    record = {}
    for line in stream:
        if not line.strip():
            if record:
                yield record
                record = {}
        elif not line.startswith((" ", "\t")):
            key, _, value = line.partition(": ")
            if key in FIELDS or key in ARTIFACT_FIELDS:
                record[key] = value.strip()
    if record:
        yield record


def packages(path, source):
    with lzma.open(path, "rt", encoding="utf-8") as stream:
        for record in paragraphs(stream):
            if record["Architecture"] in ("arm64", "all"):
                yield [*(record.get(field, "") for field in FIELDS),
                       source["suite"], source["path"].split("/")[0],
                       *(record.get(field, "") for field in ARTIFACT_FIELDS)]


def contents(path):
    with gzip.open(path, "rb") as stream:
        for line in stream:
            fields = line.split()
            if len(fields) != 2:
                continue
            path_match = LIBRARY.fullmatch(fields[0])
            if path_match:
                names = [item.rsplit(b"/", 1)[-1] for item in fields[1].split(b",")]
                yield path_match[1].decode("ascii", errors="replace"), [
                    name.decode("ascii") for name in names if PACKAGE.fullmatch(name)]


def verified_index(source, scratch):
    target = scratch / (source["suite"] + "-" + source["path"].replace("/", "-"))
    if not target.exists():
        download(source["url"], target, expected_sha256=source["sha256"])
        print(f"Verified {source['url']}", flush=True)
    return target


def load(source, scratch):
    target = verified_index(source, scratch)
    if source["kind"] == "Packages":
        return list(packages(target, source)), {}
    libraries = defaultdict(set)
    for name, providers in contents(target):
        libraries[name].update(providers)
    return [], libraries


def snapshot_sources(snapshot, scratch, release):
    base = f"https://snapshot.ubuntu.com/ubuntu/{snapshot}"
    suites = (release, f"{release}-updates", f"{release}-security")
    with ThreadPoolExecutor(max_workers=3) as pool:
        return [source for group in pool.map(lambda suite: release_indexes(base, suite, scratch), suites)
                for source in group]


def update(snapshot, scratch, release="noble", *, sources=None, destination=None):
    suites = (release, f"{release}-updates", f"{release}-security")
    base = f"https://snapshot.ubuntu.com/ubuntu/{snapshot}"
    if sources is None:
        sources = snapshot_sources(snapshot, scratch, release)
    with ThreadPoolExecutor(max_workers=6) as pool:
        tasks = [source for source in sources if source["kind"] != "Release"]
        rows = []
        libraries = defaultdict(set)
        for records, providers in pool.map(lambda source: load(source, scratch), tasks):
            rows.extend(records)
            for name, names in providers.items():
                libraries[name].update(names)

    data = {
        "schema": 1,
        "snapshot": snapshot,
        "fetchedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "base": base,
        "architecture": "arm64",
        "suites": suites,
        "components": COMPONENTS,
        "sources": sources,
        "fields": (*FIELDS, "Suite", "Component", *ARTIFACT_FIELDS),
        "packages": sorted(rows),
        "libraries": {name: sorted(names) for name, names in sorted(libraries.items())},
    }
    staging = scratch / f"ubuntu-{release}-arm64.json.gz"
    with gzip.open(staging, "wt", encoding="utf-8", compresslevel=8) as out:
        json.dump(data, out, ensure_ascii=False, separators=(",", ":"))
    destination = destination or ROOT / f"dist/data/ubuntu-{release}-arm64.json.gz"
    destination.parent.mkdir(parents=True, exist_ok=True)
    staging.replace(destination)
    print(f"{destination}: {len(rows):,} package records, {len(libraries):,} library names")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", help="Ubuntu snapshot UTC time, e.g. 20261127T070249Z")
    parser.add_argument("--release", choices=("noble", "resolute"), default="noble")
    args = parser.parse_args()
    if not re.fullmatch(r"[0-9]{8}T[0-9]{6}Z", args.snapshot):
        parser.error("use YYYYMMDDTHHMMSSZ")
    datetime.strptime(args.snapshot, "%Y%m%dT%H%M%SZ")
    from update_catalog import main as refresh_catalog

    refresh_catalog(["--snapshot", args.snapshot, "--force-index", "--release", args.release])


if __name__ == "__main__":
    main()
