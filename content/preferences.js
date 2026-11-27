// Preferences pane logic lives on Zotero.BilingualReader.onPrefsLoad(window)
// Keeping this file as an explicit hook if standalone scripts are loaded by Zotero.
(() => {
  if (typeof Zotero !== "undefined" && Zotero.BilingualReader?.onPrefsLoad && typeof window !== "undefined") {
    // Handled via onload attribute in preferences.xhtml
  }
})();
