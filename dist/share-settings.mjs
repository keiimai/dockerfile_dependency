// The HTTP request omits the fragment. Restoring a link only fills in the form.
export function setupSharing({read, restore}) {
  const dialog = document.getElementById("share-dialog");
  const urlField = document.getElementById("share-url");
  const copyStatus = document.getElementById("copy-status");
  const notice = document.getElementById("shared-notice");

  let lastRestoredHash;
  function restoreLink() {
    if (!location.hash.startsWith("#config=") || location.hash === lastRestoredHash) return;
    lastRestoredHash = location.hash;
    const params = new URLSearchParams(location.hash.slice(1));
    const valid = params.get("config") === "1" && restore(params);
    notice.textContent = valid ? "共有リンクの条件を入力しました。「調査する」で現在の配布情報を確認できます。" :
      "共有リンクの形式を読み取れませんでした。調査条件を確認してください。";
    notice.hidden = false;
  }

  document.getElementById("share-conditions").addEventListener("click", () => {
    const url = new URL(location.href);
    url.search = "";
    url.hash = new URLSearchParams({config: "1", ...read()}).toString();
    urlField.value = url.href;
    copyStatus.textContent = "";
    dialog.showModal();
  });
  document.getElementById("share-close").addEventListener("click", () => dialog.close());
  document.getElementById("share-copy").addEventListener("click", async () => {
    const url = urlField.value;
    urlField.focus();
    urlField.select();
    copyStatus.textContent = "リンクを選択しました。端末のコピー操作でも保存できます。";
    try {
      await navigator.clipboard.writeText(url);
      if (dialog.open && urlField.value === url) copyStatus.textContent = "コピーしました。";
    } catch {
      // Keep the selected link and keyboard copy instruction available.
    }
  });
  document.getElementById("investigate").addEventListener("input", () => { notice.hidden = true; });
  window.addEventListener("hashchange", restoreLink);
  restoreLink();
}
