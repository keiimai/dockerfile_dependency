import assert from "node:assert/strict";
import records from "../dist/build-records.mjs";
import catalog from "../dist/runtime-catalog.mjs";
import http from "node:http";
import {spawn} from "node:child_process";
import {mkdir, mkdtemp, readFile} from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";
import {resolve} from "node:path";

const root = resolve("dist");
await mkdir("_tmp", {recursive:true});
const server = http.createServer(async (req,res) => {
  const path = new URL(req.url,"http://localhost").pathname;
  try {
    const bytes = await readFile(root + (path === "/" ? "/index.html" : path));
    const type = path.endsWith(".mjs") || path.endsWith(".js") ? "application/javascript" :
      path.endsWith(".gz") ? "application/gzip" : path.endsWith(".css") ? "text/css" : "text/html";
    res.writeHead(200,{"Content-Type":type}).end(bytes);
  } catch { res.writeHead(404).end(); }
});
await new Promise(ok => server.listen(0,"127.0.0.1",ok));
async function launchBrowser() {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const profile = await mkdtemp(resolve("_tmp/browser-profile-"));
    const child = spawn("google-chrome", ["--headless", "--disable-gpu", "--no-sandbox", "--remote-debugging-port=0",
      "--user-data-dir=" + profile, "about:blank"], {stdio:["ignore", "ignore", "pipe"]});
    let diagnostics = "";
    let spawnError;
    child.stderr.on("data", (chunk) => { diagnostics = (diagnostics + chunk).slice(-3000); });
    child.once("error", (error) => { spawnError = error; });
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline && !spawnError && child.exitCode === null && child.signalCode === null) {
      let activePort;
      try {
        activePort = await readFile(resolve(profile, "DevToolsActivePort"), "utf8");
      } catch (error) {
        if (error.code !== "ENOENT") { child.kill(); throw error; }
      }
      const port = Number(activePort?.split("\n")[0]);
      if (Number.isInteger(port) && port > 0 && port <= 65535) return {child, port};
      await delay(100);
    }
    child.kill();
    console.error("Chrome startup attempt", attempt, spawnError?.message ?? diagnostics);
  }
  throw new Error("Chrome did not open its debugging port in either startup attempt.");
}
let browser;
async function until(fn,timeout=18000) {
  const end = Date.now()+timeout;
  let error;
  while (Date.now()<end) { try { const result = await fn(); if (result) return result; } catch (e) { error=e; } await delay(80); }
  throw new Error("Browser expectation timed out: " + (error?.message ?? fn));
}
try {
  const started = await launchBrowser();
  browser = started.child;
  const port = started.port;
  const tabs = await (await fetch("http://localhost:"+port+"/json/list")).json();
  const ws = new WebSocket(tabs.find(t=>t.type==="page").webSocketDebuggerUrl);
  await new Promise(ok=>ws.addEventListener("open",ok,{once:true}));
  let seq = 0; const pending = new Map();
  ws.onmessage = event => {
    const m = JSON.parse(event.data);
    if (m.method === "Runtime.exceptionThrown") console.error(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const call=async (method,params={})=>{
    const id=++seq; const wait=new Promise(ok=>pending.set(id,ok)); ws.send(JSON.stringify({id,method,params}));
    const m=await wait; if (m.error) throw Error(m.error.message); return m.result;
  };
  const evaluate=async(expression)=>{
    const result=await call("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true});
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  await call("Page.enable");
  await call("Runtime.enable");
  if (process.env.PAGES_URL) {
    const downloads = resolve("_tmp/production-downloads");
    await mkdir(downloads, {recursive:true});
    await call("Browser.setDownloadBehavior", {behavior:"allow", downloadPath:downloads});
    await call("Page.navigate", {url:new URL("dist/", process.env.PAGES_URL).href});
    await until(() => evaluate("document.querySelector('#r-version')?.options.length > 1"));
    const enter = async (language, names, version) => evaluate(`(() => {
      const el = id => document.getElementById(id);
      el("language").value = ${JSON.stringify(language)};
      el("language").dispatchEvent(new Event("change", {bubbles:true}));
      const version = ${JSON.stringify(version ?? "")};
      if (version) {
        el("r-version").value = version;
        el("r-version").dispatchEvent(new Event("change", {bubbles:true}));
      }
      el("packages").value = ${JSON.stringify(names)};
      el("packages").dispatchEvent(new Event("input", {bubbles:true}));
      el("submit").click();
    })()`);
    const ready = () => until(() => evaluate("!document.getElementById('download-dockerfile').disabled"), 50000);
    const saveCsv = async () => {
      const folder = await mkdtemp(resolve("_tmp/dependencies-"));
      await call("Browser.setDownloadBehavior", {behavior:"allow", downloadPath:folder});
      await evaluate("document.getElementById('download-dependencies').click()");
      return until(() => readFile(resolve(folder, "dependencies.csv"), "utf8"));
    };
    await enter("r", "rbugs");
    await ready();
    await evaluate("document.getElementById('download-report').click()");
    const report = await until(async () => JSON.parse(await readFile(downloads + "/dependency-report.json","utf8")));
    const archive = report.r.nodes.find(n => n.name === "rbugs").distribution;
    if (archive.repository === "archive") {
      assert.equal(archive.hashEvidence.reusedVia, "catalog");
      assert.equal(archive.hashEvidence.method, "cran-archive-catalog");
    } else {
      assert.equal(archive.hashEvidence.method, "r-universe-api");
    }
    assert.equal(report.buildEvidence, null, "a recorded multi-package R build must not match a single package");
    await evaluate("document.getElementById('download-dockerfile').click()");
    assert((await until(() => readFile(downloads + "/Dockerfile","utf8"))).includes(archive.sha256));
    const rCsv = await saveCsv();
    const rbugs = report.r.nodes.find(({name}) => name === "rbugs");
    assert(rCsv.startsWith('\uFEFF"ecosystem","package","version"'));
    assert(rCsv.split("\r\n").some((line) => line.startsWith('"r","rbugs","' + rbugs.version + '"') && line.includes(archive.sha256)));
    const checked = records.findLast(row => row.scope === "python-runtime" && row.release === "noble" &&
      row.version === catalog.pythonSeries[row.series] && row.snapshot === catalog.noble.snapshot);
    assert(checked, "expected a native runtime check for the current snapshot");
    await enter("python", "idna", checked.series);
    await ready();
    assert(await evaluate("document.getElementById('docker-code').textContent.includes('--hash=sha256:')"));
    const evidence = await evaluate("document.getElementById('verification-scope').innerText");
    assert(evidence.includes("CPython " + checked.version + " のビルド・起動を確認"));
    assert(evidence.includes("入力した Python パッケージの導入は未検証"));
    assert.equal(await evaluate("document.querySelector('#verification-scope a')?.href"), checked.source);
    const pythonCsv = await saveCsv();
    const dockerfile = await evaluate("document.getElementById('docker-code').textContent");
    const wheelHash = dockerfile.match(/--hash=sha256:([a-f0-9]{64})/)[1];
    const rows = pythonCsv.split("\r\n");
    assert(rows.some((line) => line.startsWith('"python","idna",') && line.includes(wheelHash)));
    assert(rows.some((line) => line.startsWith('"ubuntu",') && /"pinned",".+?","deb","https:\/\/snapshot\.ubuntu\.com\/ubuntu\/.+?\.deb","[a-f0-9]{64}","https:\/\/snapshot\.ubuntu\.com\/ubuntu\/.+?\/Packages\.xz"/.test(line)));
    console.log("Published Pages: R, Python and Ubuntu artifact hashes in CSV, Dockerfile and JSON downloads verified.");
  } else {
    await call("Page.navigate",{url:"http://127.0.0.1:"+server.address().port});
    await until(()=>evaluate("document.querySelector('#r-version')?.options.length > 1"));
    const local = "http://127.0.0.1:" + server.address().port;
    await call("Emulation.setDeviceMetricsOverride", {width: 1280, height: 800, deviceScaleFactor: 1, mobile: false});
    await call("Emulation.setEmulatedMedia", {features: [{name: "prefers-color-scheme", value: "dark"}]});
    await evaluate(`
      const field = id => document.getElementById(id);
      let copiedText;
      Object.defineProperty(navigator, "clipboard", {configurable: true, value: {
        async writeText(text) { copiedText = text; }
      }});
      field("target-os").value = "resolute";
      field("target-os").dispatchEvent(new Event("change"));
      field("language").value = "python";
      field("language").dispatchEvent(new Event("change"));
      field("r-version").value = "custom";
      field("r-version").dispatchEvent(new Event("change"));
      field("custom-version").value = "3.15.99";
      field("packages").value = "numpy requests";
      field("apt-packages").value = "libstdc++6";
      field("share-conditions").focus();
      field("share-conditions").click();`);
    assert(await evaluate("field('share-dialog').open && field('share-dialog').scrollWidth <= field('share-dialog').clientWidth"));
    const sharedUrl = await evaluate("field('share-url').value");
    assert(await evaluate("document.activeElement === field('share-copy')"));
    await evaluate("field('share-copy').click()");
    assert.equal(await evaluate("copiedText"), sharedUrl);
    assert.equal(await evaluate("field('copy-status').textContent"), "コピーしました。");
    await evaluate("Object.defineProperty(navigator, 'clipboard', {value: undefined, configurable: true}); field('share-copy').click()");
    assert(await evaluate("document.activeElement === field('share-url') && field('copy-status').textContent.includes('リンクを選択')"));
    await call("Input.dispatchKeyEvent", {type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27});
    await call("Input.dispatchKeyEvent", {type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27});
    assert(await evaluate("!field('share-dialog').open && document.activeElement === field('share-conditions')"));
    // A new document must restore all fields without starting a package lookup.
    await call("Page.navigate", {url: "about:blank"});
    await until(() => evaluate("location.href === 'about:blank'"));
    await call("Page.navigate", {url: sharedUrl});
    await until(() => evaluate("document.getElementById('shared-notice')?.hidden === false"));
    const fields = await evaluate(`["target-os", "language", "r-version", "custom-version", "packages", "apt-packages"]
      .map(id => document.getElementById(id).value)`);
    assert.deepEqual(fields, ["resolute", "python", "custom", "3.15.99", "numpy\nrequests", "libstdc++6"]);
    assert(await evaluate("document.getElementById('run-status').textContent === '未調査' && " +
      "!performance.getEntriesByType('resource').some(r => r.name.includes('pypi.org') || r.name.includes('arm64.json.gz'))"));
    await evaluate("location.hash = 'config=1&os=unknown&lang=r&version=4.5.1'");
    await until(() => evaluate("document.getElementById('shared-notice').textContent.includes('形式を読み取れません')"));
    assert.equal(await evaluate("document.getElementById('target-os').value"), "resolute");
    await call("Page.navigate", {url: local + "/index.html"});
    await until(() => evaluate("location.pathname === '/index.html' && document.querySelector('#r-version')?.options.length > 1"));
    await evaluate(`
      window.counts={r:0,apt:0,py:0,metadata:0,otherApt:0}; const nativeFetch=window.fetch.bind(window);
      window.fetch=async(u,options)=>{
        if (String(u).includes("ubuntu-noble-arm64.json.gz") && ++counts.apt === 1) {
          return new Promise((_,reject)=>options.signal.addEventListener("abort",()=>reject(options.signal.reason),{once:true}));
        }
        if (String(u).includes("ubuntu-resolute-arm64.json.gz") && ++counts.otherApt === 1) {
          await new Promise(ok => window.failOtherIndex=ok); return new Response("",{status:503});
        }
        const file="demo-1.0-py3-none-any.whl", url="https://files.pythonhosted.org/packages/ab/"+file;
        if (String(u)==="https://pypi.org/simple/demo/") {
          counts.py++;
          return Response.json({name:"demo",files:[{filename:file,url,yanked:false,
            hashes:{sha256:"a".repeat(64)},"requires-python":">=3.10","core-metadata":true}]});
        }
        if (String(u)===url+".metadata") {
          counts.metadata++; return new Response(["Metadata-Version: 2.3","Name: demo","Version: 1.0","Requires-Python: >=3.10","",""].join("\\n"));
        }
        if (String(u).includes("cran.r-universe.dev/api/packages/")) {
          counts.r++;return Response.json({Package:"Demo",Version:"1.0",_type:"src",_file:"Demo_1.0.tar.gz",
            _sha256:"b".repeat(64),_dependencies:[],SystemRequirements:"GDAL"});
        }
        return nativeFetch(u,options);
      };
      window.el=(id)=>document.getElementById(id);
      window.enter=(id,val)=>{el(id).value=val;el(id).dispatchEvent(new Event('input',{bubbles:true}));};
      window.choose=(id,val)=>{el(id).value=val;el(id).dispatchEvent(new Event('change',{bubbles:true}));};
      true`);
    await evaluate("choose('r-version','custom'); enter('custom-version','4.5.0');enter('packages','Demo');el('submit').click()");
    await until(()=>evaluate("el('input-error').textContent.includes('4.5.1')"));
    await evaluate("choose('language','python'); choose('r-version','custom'); enter('custom-version','3.9');enter('packages','Demo');el('submit').click()");
    assert(await evaluate("el('input-error').textContent.includes('3.10')"));
    assert(await evaluate("choose('language','r');choose('r-version','4.6.1');enter('packages','Demo');el('submit').click(); !el('waiting').hidden && el('empty').hidden"));
    await until(()=>evaluate("!el('active').hidden && el('waiting').hidden && el('verification-scope').textContent.includes('1 件')"));
    assert(await evaluate("!el('packages').disabled && !el('download-dependencies').disabled && el('download-dockerfile').disabled && counts.r===1"));
    assert(await evaluate("el('dependency-csv-note').textContent.includes('照合後')"));
    await until(()=>evaluate("!el('apt-retry').hidden"));
    assert(await evaluate("el('results').textContent.includes('タイムアウト') && el('download-dockerfile').disabled"));
    assert(await evaluate("el('dependency-csv-note').textContent.includes('再試行')"));
    await evaluate("el('apt-retry').click()");
    await until(()=>evaluate("!el('download-dockerfile').disabled"));
    assert(await evaluate("counts.r===1 && counts.apt===2 && el('docker-code').textContent.includes('libgdal-dev=')"));
    assert(await evaluate("el('dependency-csv-note').textContent === ''"));
    await evaluate("choose('target-os','resolute');choose('language','python');choose('r-version','3.14');enter('packages','demo');el('submit').click()");
    await until(()=>evaluate("counts.py===1 && counts.metadata===1 && !el('active').hidden && el('verification-scope').textContent.includes('Python wheel')"));
    assert(await evaluate("el('download-dockerfile').disabled && el('run-status').textContent.includes('Ubuntu 索引')"));
    await evaluate("window.failOtherIndex()");
    await until(()=>evaluate("!el('apt-retry').hidden"));
    await evaluate("el('apt-retry').click()");
    await until(()=>evaluate("!el('download-dockerfile').disabled"));
    assert(await evaluate("counts.py===1 && counts.metadata===1 && counts.otherApt===2 && el('docker-code').textContent.includes('demo-1.0-py3-none-any.whl')"));
    await evaluate("document.querySelector('.result-nav a[href=\"#review-title\"]').click()");
    assert.equal(await evaluate("location.hash"), "#review-title");
    const navTop = await evaluate("document.querySelector('.result-nav').getBoundingClientRect().top");
    assert(Math.abs(navTop) <= 1, "result navigation stays visible while reading the dependency tables");
    await evaluate("document.querySelector('.result-nav a[href=\"#export-title\"]').click()");
    assert(await evaluate("el('export-title').getBoundingClientRect().top >= document.querySelector('.result-nav').getBoundingClientRect().bottom"));
    console.log("Chromium: shared settings, clipboard, result navigation, supported versions, partial report, timeout, isolated APT retry and recovered Dockerfile verified.");
  }
  ws.close();
} finally { browser?.kill(); server.close(); }
