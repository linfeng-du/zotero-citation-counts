var runtime;
var pluginScope;

function install() {}
function uninstall() {}
function onMainWindowLoad({ window }) { runtime?.attachWindow(window); }
function onMainWindowUnload({ window }) { runtime?.detachWindow(window); }

async function startup({ id, rootURI }) {
  await Zotero.initializationPromise;
  pluginScope = { Zotero, setTimeout, clearTimeout };
  pluginScope.globalThis = pluginScope;
  Services.scriptloader.loadSubScript(rootURI + "pinyin.js", pluginScope);
  Services.scriptloader.loadSubScript(rootURI + "matching.js", pluginScope);
  Services.scriptloader.loadSubScript(rootURI + "note-store.js", pluginScope);
  Services.scriptloader.loadSubScript(rootURI + "openalex.js", pluginScope);
  Services.scriptloader.loadSubScript(rootURI + "main.js", pluginScope);
  runtime = new pluginScope.SSCitationColumn({
    Zotero, setTimeout, clearTimeout,
    promptService: Services.prompt,
    match: pluginScope.SSCitationMatch, pluginID: id
  });
  try { await runtime.start(); }
  catch (error) {
    await runtime.stop();
    throw error;
  }
}

async function shutdown() {
  if (runtime) await runtime.stop();
  runtime = null;
  pluginScope = null;
}
