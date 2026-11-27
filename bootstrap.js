/* global Zotero, Services, Components, Cu, Ci, Cc, APP_SHUTDOWN */

var chromeHandle = null;
var resourceAlias = "zotero-bilingual-reader";
var registeredRootURI = null;

function install(data, reason) {}

async function startup({ id, version, resourceURI, rootURI }, reason) {
    await Zotero.initializationPromise;

    if (!rootURI) {
        rootURI = resourceURI.spec;
    }
    if (!rootURI.endsWith("/")) {
        rootURI += "/";
    }
    registeredRootURI = rootURI;

    const aomStartup = Components.classes[
        "@mozilla.org/addons/addon-manager-startup;1"
    ].getService(Components.interfaces.amIAddonManagerStartup);
    const manifestURI = Services.io.newURI(rootURI + "manifest.json");
    chromeHandle = aomStartup.registerChrome(manifestURI, [
        ["content", resourceAlias, rootURI + "content/"],
    ]);

    const resProto = Services.io
        .getProtocolHandler("resource")
        .QueryInterface(Ci.nsIResProtocolHandler);
    resProto.setSubstitution(resourceAlias, Services.io.newURI(rootURI));

    const ctx = {
        rootURI,
        addonID: id,
        version,
    };
    ctx._globalThis = ctx;

    Services.scriptloader.loadSubScript(rootURI + "content/main.js", ctx);
    await Zotero.BilingualReader.onStartup({ id, version, rootURI });
}

async function onMainWindowLoad({ window }, reason) {
    await Zotero.BilingualReader?.onMainWindowLoad(window);
}

async function onMainWindowUnload({ window }, reason) {
    await Zotero.BilingualReader?.onMainWindowUnload(window);
}

function shutdown({ id, version, resourceURI, rootURI }, reason) {
    if (reason === APP_SHUTDOWN) {
        return;
    }
    if (!rootURI) {
        rootURI = registeredRootURI || resourceURI?.spec || "";
    }
    if (rootURI && !rootURI.endsWith("/")) {
        rootURI += "/";
    }

    if (typeof Zotero === "undefined") {
        Zotero = Components.classes["@zotero.org/Zotero;1"]
            .getService(Components.interfaces.nsISupports)
            .wrappedJSObject;
    }

    try {
        Zotero.BilingualReader?.onShutdown();
    } catch (e) {
        Zotero.logError(e);
    }

    try {
        const resProto = Services.io
            .getProtocolHandler("resource")
            .QueryInterface(Ci.nsIResProtocolHandler);
        resProto.setSubstitution(resourceAlias, null);
    } catch (e) {
        Zotero.logError(e);
    }

    try {
        Cc["@mozilla.org/intl/stringbundle;1"]
            .getService(Components.interfaces.nsIStringBundleService)
            .flushBundles();
    } catch (e) {}

    if (rootURI) {
        try {
            Cu.unload(rootURI + "content/main.js");
        } catch (e) {}
    }

    if (chromeHandle) {
        chromeHandle.destruct();
        chromeHandle = null;
    }
}

function uninstall(data, reason) {}
