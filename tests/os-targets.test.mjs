import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadAptIndex, inspectApt } from "../dist/apt-resolver.mjs";
import { dockerfileHashes, makeDockerfile, pythonAptPackages, pythonBuildPackages, rVersions, selectBase, selectPythonBase } from "../dist/dockerfile.mjs";
import { pythonVersionChoices } from "../dist/python-investigation.mjs";
import { wheelCandidate } from "../dist/python-packaging.mjs";
import catalog from "../dist/runtime-catalog.mjs";
import { TARGETS } from "../dist/targets.mjs";

test("uses a separate official index and fixed images for each OS", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => new Response(await readFile(url));
  try {
    const [noble, resolute] = await Promise.all(
      ["noble", "resolute"].map((release) => loadAptIndex(release, catalog[release].snapshot)),
    );
    assert.equal(noble.snapshot.suites[0], "noble");
    assert(noble.libraries["libblas.so.3"].includes("libblas3"));
    assert.equal(resolute.snapshot.suites[0], "resolute");
    assert(rVersions("noble").includes("4.5.3"));
    const known = selectBase("4.5.3", "noble");
    const report = {base: known, r: {ready: true, order: []}, requested: ["stats"]};
    const hashes = dockerfileHashes(report);
    assert.equal(hashes.baseImage.digest, catalog.noble.r["4.5.3"].digest);
    assert.notEqual(hashes.baseImage.digest, known.arm64Manifest);
    assert(makeDockerfile(report).includes("FROM " + hashes.baseImage.reference + "@" + hashes.baseImage.digest));
    assert.deepEqual(hashes.wheels, []);
    assert(rVersions("resolute").includes("4.6.2"));
    assert.equal(selectBase("4.6.2", "noble").status, "conflict");
    assert.equal(selectBase("4.5.3", "resolute").status, "conflict");
    for (const [release, index] of [["noble", noble], ["resolute", resolute]]) {
      const rVersion = rVersions(release).at(-1);
      const patch = catalog[release].python;
      for (const version of rVersions(release)) {
        const base = selectBase(version, release);
        assert.equal(base.status, "ok");
        assert.match(base.arm64Manifest, /^sha256:[a-f0-9]{64}$/);
      }
      const target = TARGETS[release];
      const bootstrap = pythonAptPackages(release);
      const apt = inspectApt([], [], index, bootstrap);
      const base = selectPythonBase(patch, index, release, apt);
      assert.equal(base.status, "ok");
      assert.equal(apt.plan.status, "ok");
      const {distributions} = apt.records.find(({key}) => key === apt.pins[0].key);
      assert(distributions.length > 0);
      for (const {sha256, url, hashSource} of distributions) {
        assert.match(sha256, /^[a-f0-9]{64}$/);
        assert(url.startsWith(index.snapshot.base + "/pool/") && url.endsWith(".deb"));
        assert(index.snapshot.sources.some((source) => source.kind === "Packages" && source.url === hashSource));
      }
      assert.equal(base.pythonVersion, patch);
      assert.equal(base.image, target.image);
      assert.match(index.real.get("libc6")[0].version, new RegExp("^2\\." + target.glibc + "[-+]"));
      const sourcePlan = inspectApt([], [], index, pythonBuildPackages);
      assert.equal(sourcePlan.plan.status, "ok");
      for (const version of pythonVersionChoices(release).sourceVersions) {
        const source = selectPythonBase(version, index, release, sourcePlan);
        assert.equal(source.status, "ok");
        assert.equal(source.pythonVersion, catalog.pythonSeries[version]);
        assert.equal(source.pythonSource.sha256, catalog.pythonSources[source.pythonVersion]);
      }
      const report = {base: selectBase(rVersion, release), apt, r: {ready: true, order: []}, requested: ["stats"]};
      const docker = makeDockerfile(report);
      assert(docker.includes('test "$ID:$VERSION_ID" = ubuntu:' + target.version));
      assert(docker.includes("/ " + release + " main"));
      assert.equal(makeDockerfile({...report, apt: {...apt, snapshot: (release === "noble" ? resolute : noble).snapshot}}), "");
    }
    await assert.rejects(loadAptIndex("noble", "20990101T000000Z"), /日時が一致しません/);
  } finally {
    globalThis.fetch = original;
  }
});

test("matches the manylinux glibc ceiling to the selected OS", () => {
  const filename = "demo-1.0-cp314-cp314-manylinux_2_43_aarch64.whl";
  const file = {filename, url:"https://files.pythonhosted.org/packages/f/" + filename, yanked:false, hashes:{sha256:"a".repeat(64)}};
  assert(wheelCandidate(file, "demo", "3.14.4", TARGETS.resolute.glibc));
  assert.equal(wheelCandidate(file, "demo", "3.14.4", TARGETS.noble.glibc), null);
});
