import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {execFileSync} from "node:child_process";
import {resolve} from "node:path";
import catalog from "../dist/archive-hashes.mjs";
import {archiveIdentity, CRAN, fetchArchived, pinRArchive} from "../dist/r-resolver.mjs";

const seed = [["rbugs","0.5-9.1"], ["maptools","1.1-8"]];
const read = async (url) => {
  const res = await fetch(url, {signal:AbortSignal.timeout(45000)});
  if (!res.ok) throw new Error(url + " HTTP " + res.status);
  return res;
};
async function register(name, version) {
  const url = CRAN + "/Archive/" + name + "/" + name + "_" + version + ".tar.gz";
  if (catalog[url]) return;
  const node = await fetchArchived(name, version);
  if (node.status !== "ok") return;
  const response = await read(url);
  if (Number(response.headers.get("content-length")) > 128 * 1024 ** 2) { await response.body.cancel(); return; }
  const file = await response.blob();
  const {sha256,hashEvidence} = await pinRArchive(node, file, "cran-archive-catalog");
  catalog[url] = {url, sha256, hashEvidence, identity:archiveIdentity(node)};
}
for (const [name,version] of seed) await register(name,version);
if (process.argv.includes("--refresh")) {
  const cursorPath = "tools/archive-cursor.txt";
  const cursor = readFileSync(cursorPath, "utf8").trim();
  mkdirSync("_tmp", {recursive:true});
  const tmp = mkdtempSync(resolve("_tmp/cran-index-"));
  try {
    const index = resolve(tmp, "archive.rds");
    const mirrors = [CRAN, "https://cran.r-project.org/src/contrib"];
    for (const [i, mirror] of mirrors.entries()) {
      const url = mirror + "/Meta/archive.rds";
      try {
        const bytes = await (await read(url)).arrayBuffer();
        writeFileSync(index, Buffer.from(bytes));
        break;
      } catch (error) {
        console.warn(url, error.message);
        if (i === mirrors.length - 1) throw error;
      }
    }
    const rows = execFileSync("Rscript", ["--vanilla", "tools/read_archive_index.R", index, cursor],
      {encoding:"utf8", env:{...process.env, TMPDIR:tmp}}).trimEnd().split("\n");
    const initialSize = Object.keys(catalog).length;
    for (const row of rows) {
      const [name, versions] = row.split("\t");
      for (const version of versions.split(",")) {
        try {
          await register(name, version);
        } catch (error) {
          console.warn(name, version, error.message);
        }
      }
    }
    writeFileSync(cursorPath, rows.at(-1).split("\t")[0] + "\n");
    console.log("CRAN Archive:", rows.length, "packages checked,", Object.keys(catalog).length - initialSize, "new artifact hashes");
  } finally {
    rmSync(tmp, {recursive:true, force:true});
  }
}
writeFileSync("dist/archive-hashes.mjs","export default " + JSON.stringify(catalog,null,2) + ";\n");
