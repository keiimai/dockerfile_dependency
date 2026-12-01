const columns = [
  "ecosystem", "package", "version", "relation", "status", "individual_root",
  "apt_selection", "architecture", "artifact", "artifact_url", "sha256", "hash_source",
  "os", "platform", "runtime_version", "ubuntu_snapshot",
];

function csvCell(value) {
  const text = String(value ?? "");
  // Keep cells from being interpreted as formulas in spreadsheet applications.
  const escaped = /^\s*[=+@-]|^[\t\r\n]/.test(text) ? "'" + text : text;
  return '"' + escaped.replaceAll('"', '""') + '"';
}

export function dependencyCsv(report) {
  const {language, apt, platform, os} = report;
  const result = report[language];
  const runtimeVersion = report.rVersion ?? report.pythonVersion;
  const snapshot = apt?.snapshot.snapshot;
  const rows = [];
  function add(ecosystem, name, version, relation, status, artifact, url, sha256, source,
    {root, aptSelection, arch} = {}) {
    rows.push([ecosystem, name, version, relation, status, root, aptSelection, arch,
      artifact, url, sha256, source, os, platform, runtimeVersion, snapshot]);
  }

  function addLanguagePackages(nodes, root) {
    for (const node of nodes) {
      const distribution = node.distribution ?? node.sourceDistribution;
      const artifact = node.distribution ? (language === "r" ? "r-source" : "wheel") :
        node.sourceDistribution ? "python-source" : node.source ? "r-bundled" : "";
      const sha256 = distribution?.sha256;
      const hashSource = sha256 ? distribution.hashEvidence?.source ?? node.index : "";
      add(language, node.name, distribution?.version ?? node.version, node.relation,
        node.status === "ok" ? node.conditionStatus ?? node.status : node.status,
        artifact, distribution?.url, sha256, hashSource, {root});
    }
  }
  addLanguagePackages(result.nodes);
  for (const {root, nodes} of result.individual ?? []) addLanguagePackages(nodes, root);

  if (apt) {
    const pinned = new Set(apt.pins.map(({key}) => key));
    for (const {key, name, version, arch, relation, status, selected, distributions} of apt.records) {
      const aptSelection = pinned.has(key) ? "pinned" : selected ? "selected" : "candidate";
      for (const file of distributions?.length ? distributions : [{}]) {
        add("ubuntu", name, version, relation, status, "deb", file.url, file.sha256, file.hashSource, {aptSelection, arch});
      }
    }
    for (const {kind, names, available, status} of apt.evidence) {
      if (kind === "入力" && !available.length) {
        add("ubuntu", names[0], "", kind, status, "", "", "", "");
      }
    }
  }
  return "\uFEFF" + [columns, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
