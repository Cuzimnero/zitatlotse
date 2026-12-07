const PLUGIN_ID = "quote-search@local.example";
const ASSISTANT_VISIBILITY_PREF = "extensions.zitatlotse.showSidebarAssistant";
const SEARCH_TIME_PREF = "extensions.zitatlotse.showSearchTime";
const RAG_TIME_PREF = "extensions.zitatlotse.showRagTime";
const API_TIME_PREF = "extensions.zitatlotse.showApiTime";
const API_PROVIDERS = {openai:"OpenAI", anthropic:"Anthropic", deepseek:"DeepSeek"};
const CHATGPT_USAGE = "https://chatgpt.com/settings/usage";
const CHATGPT_LIMIT = "subscription_sharing_usage_limit_exceeded";
const MASCOT_ACCESS_ATTRIBUTE = "data-zqs-model-access";
// A local-only port override is useful for isolated test profiles.
const configuredServicePort = Number(Zotero.Prefs?.get?.("extensions.zitatlotse.localPort", true));
const SERVICE_PORT = Number.isInteger(configuredServicePort) && configuredServicePort >= 1024 && configuredServicePort <= 65535
    ? configuredServicePort : 8765;
const BASE = "http://127.0.0.1:" + SERVICE_PORT;
const MODEL_SUGGESTIONS = {
    openai: ["gpt-6-luna", "gpt-6.2-sol", "gpt-4.1-mini"],
    anthropic: ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-1", "claude-haiku-4-5-20251001"],
    deepseek: ["deepseek-flash", "deepseek-v4-pro"],
};
const HTML = "http://www.w3.org/1999/xhtml";
const XUL = "http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul";
let registeredSection;
let observerID;
let registeredProcessingColumn;
let processingRefreshTimer;
let processingFetchTimer;
const processingRecords = new Map();
const processingPending = new Map();
const processingInFlight = new Set();
const processingBusy = new Set();
const processingErrors = new Set();
const processingChildLoads = new Set();
const processingRowJobs = new Set();
let pluginRoot;
let serviceLaunchPromise;
let serviceProcess;
let runtimeMetadataPromise;
let serviceHeartbeat;
let serviceStopping = false;
let runtimeState = {phase:"checking", percent:0, error:""};
const runtimeListeners = new Set();
let lastPanelCloseAt = 0;
let knownEmbeddingModel = "";
let mascotModelAccess = "local";
let activeAIProvider = "none";
let showAIActivity = true;
const libraryCollections = new Map();
// Window-independent, per-library state. Nothing is written to disk: a Zotero
// restart starts a fresh session. Replacing a state also invalidates pending replies.
const searchSessions = new Map();
const searchSessionListeners = new Set();
const floatingAssistants = new Map();
const RESULTS_PER_PAGE = 20;

function newSearchSession() {
    return {messages: [], draft: "", hits: null, queries: [], page: null,
        resultPages: {}, totalResults: null, viewPage: 1, showAll: false, reviewed: false, selectedHits: null,
        pending: false, loadingMore: false, mascot: "book", status: "", searchMode: "auto", evidence: null,
        activity: [], usage: null, activityExpanded: true, scope: {}, overview: null,
        overviewPending: false, overviewError: "", overviewCategory: "all", overviewPage: 1, overviewToken: 0};
}

function beginSearch(state) {
    state.mascot = Math.random() < .5 ? "book" : "lens";
    state.pending = true;
    state.searchStartedAt = searchClock();
    state.searchFinishedAt = null;
    state.ragTiming = null;
    state.apiTiming = null;
}

function searchClock() {
    return globalThis.performance?.now() ?? Date.now();
}

function searchTimingLabel(state) {
    if (state?.searchStartedAt == null) return "";
    let number = new Intl.NumberFormat(uiLang(), {maximumFractionDigits:1});
    let labels = [];
    if (Zotero.Prefs.get(SEARCH_TIME_PREF, true) !== false) {
        let seconds = Math.max(0, ((state.searchFinishedAt ?? searchClock()) - state.searchStartedAt) / 1000);
        labels.push(ui("Suchzeit ", "Search time ") + number.format(seconds) + " s");
    }
    for (let [pref, timing, label] of [
        [RAG_TIME_PREF, state.ragTiming, ui("Ø RAG-Antwortzeit", "Avg. RAG response time")],
        [API_TIME_PREF, state.apiTiming, ui("Ø API-Antwortzeit", "Avg. API response time")],
    ]) {
        if (Zotero.Prefs.get(pref, true) === false || !(timing?.requests > 0) || !Number.isFinite(timing.average_ms)) continue;
        let time = timing.average_ms >= 1000 ? number.format(timing.average_ms / 1000) + " s"
            : timing.average_ms < 1 ? "< 1 ms" : number.format(timing.average_ms) + " ms";
        labels.push(label + " " + time + " (" + number.format(timing.requests) +
            (timing.requests === 1 ? ui(" Anfrage", " request") : ui(" Anfragen", " requests")) + ")");
    }
    return labels.join(" · ");
}

function storeResultsPage(state, data, number = 1) {
    state.resultPages[number] = {hits: data.results || [], next: data.next_offset,
        hasMore: Boolean(data.has_more)};
    state.progressive = data.progressive === true;
    state.retrievalComplete = data.retrieval_complete !== false;
    state.scoredChunks = data.scored_chunks;
    state.candidateCount = data.candidate_count;
    if (state.progressive) state.totalResults = null; // Windows may contain fewer than 20 hits.
    else if (Number.isInteger(data.total_results) && data.total_results >= 0)
        state.totalResults = data.total_results;
    else if (!data.has_more) state.totalResults = (number - 1) * RESULTS_PER_PAGE + (data.results || []).length;
}

function resultsView(state, mode) {
    if (mode === "chat" && state.reviewed && !state.showAll) {
        let hits = state.selectedHits || (state.hits || []).filter(hit => hit.recommended === true);
        let count = Math.max(1, Math.ceil(hits.length / RESULTS_PER_PAGE));
        let number = Math.min(state.viewPage, count);
        return {hits: hits.slice((number - 1) * RESULTS_PER_PAGE, number * RESULTS_PER_PAGE),
            number, count, total: hits.length, filtered: true, exactCount: true};
    }
    let loaded = Object.keys(state.resultPages).map(Number);
    let last = Math.max(1, ...loaded);
    let count = state.totalResults === null
        ? last + (state.resultPages[last]?.hasMore ? 1 : 0)
        : Math.max(1, Math.ceil(state.totalResults / RESULTS_PER_PAGE));
    let number = Math.min(state.viewPage, count);
    return {hits: state.resultPages[number]?.hits || [], number, count,
        total: state.totalResults, filtered: false, exactCount: state.totalResults !== null};
}

function getSearchSession(libraryID, mode) {
    libraryID = Number(libraryID);
    if (!searchSessions.has(libraryID)) searchSessions.set(libraryID,
        {chat: newSearchSession(), direct: newSearchSession()});
    return searchSessions.get(libraryID)[mode];
}

function notifySearchSession(libraryID, mode, progressOnly = false) {
    for (let listener of searchSessionListeners) listener(Number(libraryID), mode, progressOnly);
}

function resetSearchSession(libraryID, mode) {
    getSearchSession(libraryID, mode);
    searchSessions.get(Number(libraryID))[mode] = newSearchSession();
    notifySearchSession(libraryID, mode);
}

function isCurrentSearchSession(libraryID, mode, state) {
    return searchSessions.get(Number(libraryID))?.[mode] === state;
}

function ui(de, en) {
    return /^de(?:-|$)/i.test(Zotero.locale || "") ? de : en;
}

function uiLang() {
    return /^de(?:-|$)/i.test(Zotero.locale || "") ? "de" : "en";
}

function confirmEmbeddingChange(label, description = "") {
    let win = Zotero.getMainWindow();
    let title = ui("Embedding-Modell wechseln", "Change embedding model");
    let message = ui("Wollen Sie Ihre Datenbank auf das neue Modell aktualisieren?", "Do you want to update your database to the new model?") +
        "\n\n" + label + (description ? "\n" + description : "") + "\n\n" + ui(
            "Alle gespeicherten Text-Chunks in allen Bibliotheken werden neu berechnet. Das bisherige Modell bleibt bis zum erfolgreichen Abschluss aktiv. Gespeicherte Zitate bleiben erhalten. Bei Bedarf wird das neue Modell heruntergeladen.",
            "All stored chunks in every library will be recalculated. The previous model stays active until completion. Saved quotes are preserved. The new model will be downloaded if needed.");
    if (typeof Services !== "undefined") return Services.prompt.confirm(win, title, message);
    if (typeof Components !== "undefined") return Components.classes["@mozilla.org/embedcomp/prompt-service;1"]
        .getService(Components.interfaces.nsIPromptService).confirm(win, title, message);
    return Boolean(win.confirm?.(message));
}

const DEFAULT_MODELS = {openai:"gpt-6-luna",anthropic:"claude-haiku-5-5",
    deepseek:"deepseek-flash",ollama:"gemma3:4b"};

function modelForProvider(provider, currentModel, providerChanged = false) {
    return providerChanged || !currentModel || Object.values(DEFAULT_MODELS).includes(currentModel)
        ? DEFAULT_MODELS[provider] || "" : currentModel;
}

function isConnectionFailure(error) {
    let status = error?.status ?? error?.xmlhttp?.status;
    let message = error?.message || String(error);
    return status === 0 || (status == null &&
        !/\b(?:HTTP|status code)\s*[45]\d\d\b/i.test(message)) ||
        /status code 0|Verbindung zum Server|connection refused|NS_ERROR_CONNECTION_REFUSED|could not connect|networkerror/i
        .test(message);
}

function updateRuntimeState(state) {
    runtimeState = {...runtimeState, ...state};
    for (let listener of runtimeListeners) listener(runtimeState);
}

function runtimeMessage(state) {
    const messages = {
        checking: ui("Lokale Laufzeit wird geprüft …", "Checking local runtime…"),
        extracting: ui("Lokaler Suchdienst wird eingerichtet …", "Setting up local search…"),
        verifying: ui("Lokale Laufzeit wird überprüft …", "Verifying local runtime…"),
        starting: ui("Lokaler Suchdienst startet …", "Starting local search…"),
        ready: ui("Lokaler Suchdienst ist bereit.", "Local search is ready."),
        failed: ui("Einrichtung fehlgeschlagen: ", "Setup failed: ") + (state.error || ""),
    };
    return messages[state.phase] || messages.checking;
}

async function readBundledText(relativePath) {
    let url = pluginRoot + relativePath;
    // Installed XPI names contain @. Zotero.HTTP inspects nsIURI.username and
    // fails on these jar: URIs before runtime setup can even be launched.
    return Zotero.File.getResourceAsync(url);
}

async function bundledRuntimeMetadata() {
    // Unpacked developer/test builds can still use an existing installation.
    if (!pluginRoot) return null;
    if (!runtimeMetadataPromise) runtimeMetadataPromise = (async () => {
        let data = JSON.parse(await readBundledText("runtime/manifest.json"));
        if (data.platform !== "win-x64" || !/^[a-f0-9]{64}$/.test(data.runtime_sha256) ||
            !/^[a-f0-9]{64}$/.test(data.backend_sha256) || !/^\d+\.\d+\.\d+$/.test(data.version))
            throw new Error("Invalid bundled runtime manifest");
        return data;
    })();
    try { return await runtimeMetadataPromise; }
    catch (error) {
        // A transient local read error must not poison every later retry.
        runtimeMetadataPromise = undefined;
        throw error;
    }
}

function localFile(path) {
    let file = Components.classes["@mozilla.org/file/local;1"].createInstance(Components.interfaces.nsIFile);
    file.initWithPath(path);
    return file;
}

function launchProcess(executable, args, observer = {observe() {}}) {
    let process = Components.classes["@mozilla.org/process/util;1"].createInstance(Components.interfaces.nsIProcess);
    process.init(executable);
    if (Zotero.isWin) {
        // Hide at process creation: PowerShell's own -WindowStyle is applied
        // after Windows may already have created a visible console window.
        process.startHidden = true;
        process.noShell = true;
    }
    process.runwAsync(args, args.length, observer);
    return process;
}

async function readServiceHealth() {
    let response = await Zotero.HTTP.request("GET", BASE + "/health", {timeout:1500});
    let health = JSON.parse(response.responseText);
    if (health.ok !== true || health.service !== "zitatlotse") {
        let error = new Error(ui("Port 8765 wird von einem anderen Programm verwendet.", "Port 8765 is used by another application."));
        error.status = 409;
        throw error;
    }
    setMascotModelAccess(health.llm);
    return health;
}

async function prepareBundledRuntime(metadata, environment) {
    environment.set?.("ZQS_PORT", String(SERVICE_PORT));
    let root = PathUtils.join(environment.get("USERPROFILE"), ".zitatlotse");
    await IOUtils.makeDirectory(root, {ignoreExisting:true});
    let statusPath = PathUtils.join(root, "setup-state-" + metadata.version + ".json");
    let setupPath = PathUtils.join(root, "setup-" + metadata.version + ".ps1");
    let marker;
    try { marker = await IOUtils.readJSON(PathUtils.join(root, "installation.json")); } catch (_) {}
    let expectedExecutable = PathUtils.join(root, "runtime", metadata.runtime_sha256.slice(0,16), "pythonw.exe");
    let expectedLauncher = PathUtils.join(root, "backend", "launcher.py");
    if (marker?.runtime_sha256 === metadata.runtime_sha256 && marker?.backend_sha256 === metadata.backend_sha256 &&
        marker.executable?.toLowerCase() === expectedExecutable.toLowerCase() &&
        marker.launcher?.toLowerCase() === expectedLauncher.toLowerCase() &&
        await IOUtils.exists(marker.executable) && await IOUtils.exists(marker.launcher)) {
        updateRuntimeState({phase:"starting", percent:90, error:""});
        serviceProcess = launchProcess(localFile(marker.executable), [marker.launcher, "--supervise"]);
        return;
    }
    await IOUtils.writeUTF8(setupPath, await readBundledText("runtime/setup.ps1"));
    await IOUtils.writeJSON(statusPath, {phase:"extracting", percent:2, error:""});
    let uri = Services.io.newURI(pluginRoot);
    let addonPath = uri.scheme === "jar"
        ? uri.QueryInterface(Components.interfaces.nsIJARURI).JARFile.QueryInterface(Components.interfaces.nsIFileURL).file.path
        : uri.QueryInterface(Components.interfaces.nsIFileURL).file.path;
    let powershell = localFile(PathUtils.join(environment.get("SystemRoot"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
    let done = false, exitCode;
    serviceProcess = launchProcess(powershell, ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden",
        "-ExecutionPolicy", "Bypass", "-File", setupPath, "-AddonPath", addonPath,
        "-InstallRoot", root, "-StatusPath", statusPath, "-Port", String(SERVICE_PORT)], {observe(subject, topic) {
            done = true;
            exitCode = topic === "process-finished" ? (subject.QueryInterface?.(Components.interfaces.nsIProcess) || subject).exitValue : -1;
        }});
    const setupDeadline = Date.now() + 600000;
    let startingDeadline;
    for (let attempt = 0; attempt < 1200 && Date.now() < setupDeadline; attempt++) {
        if (serviceStopping) return;
        await new Promise(resolve => setTimeout(resolve, 500));
        let state;
        try { state = await IOUtils.readJSON(statusPath); } catch (_) {}
        if (state) updateRuntimeState(state);
        if (["starting", "ready"].includes(state?.phase) && !startingDeadline)
            startingDeadline = Date.now() + 60000;
        // nsIProcess can delay the installer-exit callback while a background
        // child keeps running. The actual current worker is the readiness gate;
        // waiting for the callback blocks every settings/index request as well.
        try {
            let health = await readServiceHealth();
            if (health.version === metadata.version) return;
        } catch (error) {
            if (!isConnectionFailure(error)) throw error;
        }
        if (state?.phase === "failed") throw new Error(state.error);
        if (startingDeadline && Date.now() >= startingDeadline) throw new Error(ui(
            "Der Suchdienst antwortet nach dem Start nicht. Details stehen unter backend\\data\\service.log. Bitte „Suchdienst prüfen“ erneut wählen.",
            "The search service is not responding after startup. See backend\\data\\service.log. Select ‘Check service’ to retry."));
        if (done) {
            if (exitCode !== 0) throw new Error(state?.error || ui(
                "Die lokale Einrichtung konnte nicht abgeschlossen werden. Bitte „Suchdienst prüfen“ erneut wählen.",
                "Local setup could not complete. Select ‘Check service’ to retry."));
            return;
        }
    }
    throw new Error(ui("Die lokale Einrichtung dauert zu lange. Bitte „Suchdienst prüfen“ erneut wählen.",
        "Local setup timed out. Select ‘Check service’ to retry."));
}

async function ensureLocalService() {
    if (serviceLaunchPromise) return serviceLaunchPromise;
    serviceLaunchPromise = (async () => {
        let metadata = await bundledRuntimeMetadata();
        try {
            let health = await readServiceHealth();
            if (!metadata || health.version === metadata.version) {
                updateRuntimeState({phase:"ready", percent:100, error:""});
                return;
            }
        } catch (error) {
            if (!isConnectionFailure(error)) throw error;
        }
        if (!Zotero.isWin) throw new Error(ui(
            "Automatischer Start wird derzeit nur unter Windows unterstützt.",
            "Automatic startup is currently supported on Windows only."));
        let environment = Components.classes["@mozilla.org/process/environment;1"]
            .getService(Components.interfaces.nsIEnvironment);
        if (metadata) await prepareBundledRuntime(metadata, environment);
        else {
        let roots = [[environment.get("USERPROFILE"), ".zitatlotse"],
            [environment.get("LOCALAPPDATA"), "Zitatlotse"]];
        let executable, launcher;
        for (let [base, folder] of roots) {
            if (!base) continue;
            let file = Components.classes["@mozilla.org/file/local;1"].createInstance(Components.interfaces.nsIFile);
            file.initWithPath(base);
            for (let part of [folder, "backend", ".venv", "Scripts", "pythonw.exe"]) file.append(part);
            let script = Components.classes["@mozilla.org/file/local;1"].createInstance(Components.interfaces.nsIFile);
            script.initWithPath(base);
            for (let part of [folder, "backend", "launcher.py"]) script.append(part);
            if (file.exists() && script.exists()) { executable = file; launcher = script; break; }
        }
        if (!executable || !launcher) throw new Error(ui(
            "Der lokale Suchdienst ist nicht vollständig installiert. Bitte Install-Zitatlotse.ps1 ausführen.",
            "The local search service is not fully installed. Please run Install-Zitatlotse.ps1."));
        serviceProcess = launchProcess(executable, [launcher.path, "--supervise"]);
        }
        const serviceDeadline = Date.now() + 60000;
        for (let attempt = 0; attempt < 120 && Date.now() < serviceDeadline; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 500));
            try {
                let health = await readServiceHealth();
                if (!metadata || health.version === metadata.version) {
                    updateRuntimeState({phase:"ready", percent:100, error:""});
                    return;
                }
            } catch (error) {
                if (!isConnectionFailure(error)) throw error;
            }
        }
        throw new Error(ui(
            "Der lokale Suchdienst startet nicht. Details stehen in der Installation unter backend\\data\\service.log.",
            "The local search service did not start. See backend\\data\\service.log in the installation folder."));
    })();
    try { return await serviceLaunchPromise; }
    catch (error) {
        updateRuntimeState({phase:"failed", percent:0, error:error?.message || String(error)});
        let detail = new Error(error?.message || String(error));
        detail.zitatlotseStartupError = true;
        throw detail;
    }
    finally { serviceLaunchPromise = undefined; }
}

async function serviceRequest(method, path, options) {
    // Wait for first-install/update preparation even if an older worker still responds.
    if (serviceLaunchPromise) await serviceLaunchPromise;
    try {
        return await Zotero.HTTP.request(method, BASE + path, options);
    } catch (error) {
        if (!isConnectionFailure(error)) throw serviceError(error);
        try { await ensureLocalService(); }
        catch (startError) { throw serviceError(startError); }
        try { return await Zotero.HTTP.request(method, BASE + path, options); }
        catch (retryError) { throw serviceError(retryError); }
    }
}

async function getServiceJSON(path) {
    try {
        let response = await serviceRequest("GET", path, {timeout:5000});
        let data = JSON.parse(response.responseText);
        if (path.split("?")[0] === "/settings") setMascotModelAccess(data.provider);
        return data;
    } catch (error) { throw serviceError(error); }
}

async function request(path, data, options = {}) {
    try {
        let response = await serviceRequest("POST", path, {
            headers: { "Content-Type": "application/json", "X-Zitatlotse-Client": "1" },
            body: JSON.stringify(data),
            timeout: options.timeout ?? (path === "/chat-search" ? 420000 : 180000),
        });
        return JSON.parse(response.responseText);
    } catch (error) { throw serviceError(error); }
}

function serviceError(error) {
    if (error?.zitatlotseStartupError) return error;
    let message = error?.message || String(error);
    let response = error?.xmlhttp?.responseText || error?.responseText;
    if (response) {
        try {
            let detail = JSON.parse(response);
            if (detail.error) return Object.assign(new Error(detail.error), {code:detail.error_code});
        } catch (_) { /* Keep the original Zotero error. */ }
    }
    if (isConnectionFailure(error)) {
        return new Error(ui(
            "Der lokale Suchdienst ist nicht erreichbar. Bitte „Suchdienst prüfen“ wählen; falls er nicht startet, service.log prüfen.",
            "The local search service is unavailable. Select ‘Check service’; if it does not start, check service.log."));
    }
    return error;
}

function selectedLibraryID(pane = Zotero.getActiveZoteroPane()) {
    return pane?.getSelectedLibraryIDs?.()?.[0] ?? pane?.getSelectedItems?.()?.[0]?.libraryID;
}

async function collectionSearchScope(libraryID, collectionID) {
    if (!collectionID) return {};
    let root = Zotero.Collections.get(collectionID);
    if (!root || root.libraryID !== libraryID || root.deleted)
        throw new Error(ui("Die Sammlung ist nicht mehr verfügbar.", "This collection is no longer available."));
    await Zotero.Libraries.get(libraryID).waitForDataLoad?.("item");
    let collections = [root, ...Zotero.Collections.getByParent(collectionID, true)];
    let keys = new Set();
    for (let collection of collections) {
        if (collection.libraryID !== libraryID || collection.deleted) continue;
        await collection.loadDataType?.("childItems");
        for (let item of collection.getChildItems()) {
            if (!item || item.deleted || item.libraryID !== libraryID) continue;
            if (item.isRegularItem()) await item.loadDataType?.("childItems");
            let attachments = item.isAttachment() ? [item] : item.isRegularItem()
                ? item.getAttachments().map(id => Zotero.Items.get(id)) : [];
            for (let attachment of attachments) {
                if (attachment && !attachment.deleted && attachment.libraryID === libraryID &&
                    (attachment.attachmentContentType === "application/pdf" || /\.pdf$/i.test(attachment.attachmentFilename || "")))
                    keys.add(attachment.key);
            }
        }
    }
    return {collection_id:collectionID,attachment_keys:[...keys].sort()};
}

async function documentOverviewScope(libraryID, scope) {
    if (Array.isArray(scope.attachment_keys)) return {...scope};
    await Zotero.Libraries.get(libraryID).waitForDataLoad?.("item");
    let keys = new Set();
    for (let item of await Zotero.Items.getAll(libraryID)) {
        if (item.deleted || item.libraryID !== libraryID) continue;
        if (item.isRegularItem()) await item.loadDataType?.("childItems");
        let attachments = item.isAttachment() ? [item] : item.isRegularItem()
            ? item.getAttachments().map(id => Zotero.Items.get(id)) : [];
        for (let attachment of attachments) {
            if (attachment && !attachment.deleted && attachment.libraryID === libraryID &&
                (attachment.attachmentContentType === "application/pdf" || /\.pdf$/i.test(attachment.attachmentFilename || "")))
                keys.add(attachment.key);
        }
    }
    return {...scope, attachment_keys:[...keys].sort()};
}

function clearDocumentOverview(state) {
    state.overviewToken++;
    state.overview = null;
    state.overviewPending = false;
    state.overviewError = "";
    state.overviewCategory = "all";
    state.overviewPage = 1;
}

function documentLanguageQueries(data) {
    let queries = {};
    const add = (language, query) => {
        if (typeof language !== "string" || typeof query !== "string" || !query.trim() || query.trim().length > 1000) return;
        let lang = language.replace(/_/g, "-").toLowerCase().split("-")[0];
        if (/^[a-z]{2,3}$/.test(lang) && lang !== "all" && !queries[lang]) queries[lang] = query.trim();
    };
    if (data.agentic_used && Array.isArray(data.agent_steps)) {
        for (let step of data.agent_steps) {
            let language = step.language;
            if (language === "all" && Object.keys(data.languages || {}).length === 1) language = Object.keys(data.languages)[0];
            add(language, step.query);
        }
    } else for (let [language, query] of Object.entries(data.queries || {})) add(language, query);
    return queries;
}

async function loadDocumentOverview(libraryID, mode, state, question, languageQueries = {}) {
    let token = ++state.overviewToken;
    let current = () => isCurrentSearchSession(libraryID, mode, state) && state.overviewToken === token;
    state.overviewPending = true;
    notifySearchSession(libraryID, mode);
    try {
        let scope = await documentOverviewScope(libraryID, state.scope);
        if (!current()) return;
        // Compare the current question with every chunk. No retrieval cutoffs or
        // AI quote selection affect this independent document overview.
        let data = await request("/document-relevance", {library_id:libraryID,...scope,query:question,
            language_queries:languageQueries,search_language:state.searchLanguage || "auto"});
        if (!current()) return;
        for (let document of data.documents) {
            let item = Zotero.Items.getByLibraryAndKey(libraryID, document.attachment_key);
            let parent = item?.parentID ? Zotero.Items.get(item.parentID) : null;
            document.title = parent?.getField?.("title") || item?.getField?.("title") || document.title;
        }
        state.overview = data;
    } catch (error) {
        if (current()) state.overviewError = ui("Dokumentübersicht konnte nicht geladen werden: ",
            "Could not load document overview: ") + error.message;
    } finally {
        if (current()) {
            state.overviewPending = false;
            notifySearchSession(libraryID, mode);
        }
    }
}

async function submitLibraryQuestion(libraryAtStart, question, {searchMode, searchLanguage, onComplete} = {}) {
    question = question.trim();
    let state = getSearchSession(libraryAtStart, "chat");
    if (!question || state.pending || state.loadingMore) return;
    let mode = searchMode || state.searchMode;
    let collectionID = libraryCollections.get(libraryAtStart) || 0;
    let history = state.messages.slice(-6).map(({role, content}) => ({role, content}));
    state.messages.push({role:"user",content:question});
    state.draft = "";
    beginSearch(state);
    state.searchLanguage = searchLanguage || "auto";
    clearDocumentOverview(state);
    state.hits = null;
    state.queries = [];
    state.page = null;
    state.resultPages = {}
    state.totalResults = null;
    state.viewPage = 1;
    state.showAll = false;
    state.reviewed = false;
    state.selectedHits = null;
    state.agentSteps = [];
    state.evidence = null;
    state.jobID = null;
    state.activity = [];
    state.usage = null;
    state.reviewDone = state.reviewTotal = 0;
    state.reviewBatches = null;
    state.planLimit = false;
    state.status = ui("Durchsuche Bibliothek …", "Searching library…");
    notifySearchSession(libraryAtStart, "chat");
    try {
        if (!searchLanguage) {
            let settings = await getServiceJSON("/settings");
            if (!isCurrentSearchSession(libraryAtStart, "chat", state)) return;
            state.searchLanguage = settings.search_language || "auto";
        }
        state.scope = await collectionSearchScope(libraryAtStart, collectionID);
        if (!isCurrentSearchSession(libraryAtStart, "chat", state)) return;
        let payload = {library_id:libraryAtStart,...state.scope,message:question,history,ui_lang:uiLang(),limit:20,
            mode,search_language:state.searchLanguage};
        state.jobEndpoint = mode === "evidence" ? "/evidence" : "/chat";
        let started = await request(state.jobEndpoint + "/start", payload);
        state.jobID = started.job_id;
        let jobScope = {library_id:libraryAtStart,collection_id:state.scope.collection_id || 0,job_id:started.job_id};
        let data;
        while (true) {
            if (!isCurrentSearchSession(libraryAtStart, "chat", state)) {
                request(state.jobEndpoint + "/cancel", jobScope).catch(error => Zotero.logError(error));
                return;
            }
            let job = await request(state.jobEndpoint + "/status", jobScope);
            if (!isCurrentSearchSession(libraryAtStart, "chat", state)) return;
            state.activity = Array.isArray(job.activity) ? job.activity : state.activity;
            state.usage = job.usage ?? state.usage;
            state.ragTiming = job.rag_timing ?? state.ragTiming;
            state.apiTiming = job.api_timing ?? state.apiTiming;
            state.reviewDone = job.completed || 0;
            state.reviewTotal = job.total || 0;
            state.reviewBatches = job.review_batches ?? state.reviewBatches;
            if (job.state === "complete") { data = job.result; break; }
            if (job.state === "failed" || job.state === "cancelled") throw Object.assign(
                new Error(job.error || ui("Suche wurde zurückgesetzt.", "Search was reset.")), {code:job.error_code});
            if (job.phase === "routing") state.status = ui("KI ordnet die Frage ein …", "AI is classifying the question…");
            else if (job.phase === "reviewing") state.status = (job.mode || mode) === "evidence"
                ? ui("Geprüfte Fundstellen: ", "Passages assessed: ") + state.reviewDone + " / " + state.reviewTotal +
                    (state.reviewBatches ? " · " + state.reviewBatches.completed + " / " + state.reviewBatches.total +
                        ui(" Pakete geprüft", " batches assessed") : "")
                : ui("KI wertet Fundstellen aus …", "AI is reviewing passages…");
            else state.status = ui("Durchsuche Bibliothek …", "Searching library…");
            notifySearchSession(libraryAtStart, "chat", true);
            await new Promise(resolve => setTimeout(resolve, 1000));
        }
        if (!isCurrentSearchSession(libraryAtStart, "chat", state)) return;
        let explanation = data.reply || "";
        if (!data.used_ai && Object.keys(data.queries || {}).length) explanation += "\n" +
            (data.ai_configured
                ? ui("KI derzeit nicht verfügbar: lokale Suche verwendet.",
                    "AI is currently unavailable: using local search.")
                : ui("Ohne verbundene KI: lokale mehrsprachige Suche verwendet.",
                    "No AI connected: using local multilingual search."));
        if (data.warning) explanation += "\n" + data.warning;
        state.queries = Object.entries(data.queries || {}).filter(([language]) => language !== "default");
        state.hits = data.results || [];
        state.page = {id:data.search_id,next:data.next_offset,hasMore:data.has_more};
        state.reviewed = data.reviewed === true || state.hits.some(hit => typeof hit.recommended === "boolean");
        state.selectedHits = Array.isArray(data.selected_results) ? data.selected_results : null;
        state.agentSteps = data.agent_steps || [];
        state.activity = Array.isArray(data.activity) ? data.activity : state.activity;
        state.usage = data.usage ?? state.usage;
        state.ragTiming = data.rag_timing ?? state.ragTiming;
        state.apiTiming = data.api_timing ?? state.apiTiming;
        state.evidence = data.evidence ? {...data.evidence,claim:data.claim || question} : null;
        state.messages.push({role:"assistant",content:explanation,evidence:state.evidence});
        storeResultsPage(state, data);
        let selectedCount = state.selectedHits?.length ?? state.hits.filter(hit => hit.recommended === true).length;
        state.status = state.reviewed ? selectedCount + ui(" von der KI ausgewählte Zitate", " AI-selected quotes") +
            " · " + (data.total_results ?? state.hits.length) + ui(" Fundstellen", " passages")
            : state.hits.length + ui(" Fundstellen aus dieser Bibliothek angezeigt.", " passages shown from this library.");
        loadDocumentOverview(libraryAtStart, "chat", state, question, documentLanguageQueries(data));
    } catch (error) {
        if (isCurrentSearchSession(libraryAtStart, "chat", state)) {
            state.planLimit = error.code === CHATGPT_LIMIT;
            let message = state.planLimit ? ui("Das ChatGPT-Nutzungslimit wurde erreicht.", "The ChatGPT usage limit was reached.")
                : ui("KI-Suche fehlgeschlagen: ", "AI search failed: ") + error.message;
            state.messages.push({role:"assistant",content:message});
            state.status = message;
        }
    } finally {
        state.searchFinishedAt = searchClock();
        state.pending = false;
        if (isCurrentSearchSession(libraryAtStart, "chat", state)) {
            if (onComplete) onComplete();
            else notifySearchSession(libraryAtStart, "chat");
        }
    }
}

function activityLabel(event) {
    switch (event.type) {
        case "started": return ui("Suchanfrage gestartet", "Search request started");
        case "model_call": return event.purpose === "routing" ? ui("KI ordnet die Frage ein", "AI is classifying the question")
            : event.purpose === "planning" ? ui("KI formuliert Suchanfragen", "AI is formulating search queries")
            : event.purpose === "review" ? ui("KI wertet Fundstellen aus", "AI is reviewing passages")
            : (event.round > 1 ? ui("Erneute KI-Anfrage", "Another AI request") : ui("KI plant die Suche", "AI is planning the search")) +
                (event.round ? " · " + event.round : "");
        case "mode_selected": return event.purpose === "evidence" ? ui("Belegsuche gewählt", "Evidence search selected")
            : ui("KI-Suche gewählt", "AI search selected");
        case "routing_fallback": return ui("Einordnung nicht verfügbar · KI-Suche verwendet", "Intent unavailable · using AI search");
        case "tool_call": return event.tool === "finish_search" ? ui("Tool-Aufruf: Suche abschließen", "Tool call: finish search")
            : ui("Tool-Aufruf: Bibliothek durchsuchen", "Tool call: search library") + (event.step ? " · " + event.step : "");
        case "search_started": return ui("Suchanfrage ausgeführt", "Search query submitted");
        case "search_results": return ui("Ergebnisse erhalten: ", "Results received: ") + event.count;
        case "tool_result": return ui("Tool-Ergebnisse an die KI übergeben", "Tool results returned to AI");
        case "cache_reused": return ui("Vorhandene Ergebnisse dieser Anfrage wiederverwendet", "Reused existing results for this query");
        case "retry": return ui("KI-Aufruf wird wiederholt", "Retrying AI call");
        case "tool_rejected": return ui("Ungültiger Tool-Aufruf abgelehnt", "Invalid tool call rejected");
        case "fallback": return ui("Suche mit Ersatzverfahren fortgesetzt", "Search continued with fallback method");
        case "review_started": return ui("Auswertung der Fundstellen gestartet: ", "Passage review started: ") + event.count;
        case "review_batch": return ui("KI-Anfrage zur Belegprüfung gesendet", "AI evidence review requested") +
            (event.count ? ui(" · Paket mit ", " · Batch of ") + event.count : "");
        case "review_batch_complete": return ui("Belegpaket geprüft · ", "Evidence batch assessed · ") +
            event.completed + " / " + event.total + ui(" Fundstellen", " passages");
        case "review_rate_limited": return ui("API-Anfragelimit erreicht · Pause ", "API request limit reached · Pausing for ") +
            event.retry_after + ui(" s · maximal ", " s · up to ") + event.count + ui(" Anfragen gleichzeitig", " concurrent requests");
        case "review_complete": return ui("Auswertung abgeschlossen", "Review complete");
        case "complete": return ui("Suche abgeschlossen", "Search complete");
        case "failed": return ui("Suche fehlgeschlagen", "Search failed");
        default: return "";
    }
}

function tokenUsageLabel(usage) {
    if (!usage?.calls) return "";
    if (!usage.reported_calls) return ui("Tokenverbrauch wurde nicht gemeldet.", "Token usage was not reported.");
    let number = new Intl.NumberFormat(uiLang());
    let summary = "Tokens · " + number.format(usage.input_tokens + usage.output_tokens) + ui(" gesamt", " total") +
        " · " + number.format(usage.input_tokens) + ui(" Eingabe", " input") +
        " · " + number.format(usage.output_tokens) + ui(" Ausgabe", " output");
    if (usage.reported_calls < usage.calls) summary += ui(" · Gemeldet für ", " · Reported for ") +
        usage.reported_calls + "/" + usage.calls + ui(" Aufrufe", " calls");
    return summary;
}

function processingKey(item) { return item.libraryID + ":" + item.key; }

function refreshProcessingColumn() {
    if (!registeredProcessingColumn || serviceStopping || processingRefreshTimer) return;
    processingRefreshTimer = setTimeout(() => {
        processingRefreshTimer = null;
        if (!serviceStopping) Zotero.ItemTreeManager?.refreshColumns();
    }, 80);
}

function queueProcessingCheck(attachment) {
    let key = processingKey(attachment);
    let record = processingRecords.get(key);
    if (record && Date.now() - record.touched < 60000) return record;
    record = {state:"checking", touched:Date.now(), item:attachment};
    processingRecords.set(key, record);
    while (processingRecords.size > 5000) processingRecords.delete(processingRecords.keys().next().value);
    if (!processingPending.has(attachment.libraryID)) processingPending.set(attachment.libraryID, new Map());
    processingPending.get(attachment.libraryID).set(key, record);
    scheduleProcessingFetch();
    return record;
}

function scheduleProcessingFetch() {
    if (serviceStopping || processingFetchTimer) return;
    processingFetchTimer = setTimeout(() => {
        processingFetchTimer = null;
        for (let libraryID of processingPending.keys()) {
            if (!processingInFlight.has(libraryID)) fetchProcessingBatch(libraryID).catch(error => Zotero.logError(error));
        }
    }, 50);
}

async function fetchProcessingBatch(libraryID) {
    let pending = processingPending.get(libraryID);
    if (!pending?.size || processingInFlight.has(libraryID)) return;
    let batch = [...pending.entries()].slice(0, 200);
    for (let [key] of batch) pending.delete(key);
    if (!pending.size) processingPending.delete(libraryID);
    processingInFlight.add(libraryID);
    const current = (key, record) => !serviceStopping && processingRecords.get(key) === record;
    try {
        let data = await request("/processing/status", {library_id:libraryID,
            attachment_keys:batch.map(([, record]) => record.item.key)}, {timeout:5000});
        if (data.library_id !== libraryID || !Array.isArray(data.documents)) throw new Error("Invalid processing status");
        let documents = new Map(data.documents.map(record => [record.attachment_key, record]));
        let cursor = 0;
        const worker = async () => {
            while (cursor < batch.length) {
                let [key, record] = batch[cursor++];
                if (!current(key, record)) continue;
                let stored = documents.get(record.item.key);
                let state = stored ? "no_text" : "unprocessed";
                try {
                    let path = await record.item.getFilePathAsync();
                    if (!path) state = "unavailable";
                    else {
                        let info = await IOUtils.stat(path);
                        if (!info.size) state = "unavailable";
                        else if (stored) {
                            record.indexedSize = stored.file_size;
                            record.indexedMtime = stored.file_mtime;
                            let unchanged = info.size === stored.file_size && Math.abs(info.lastModified - stored.file_mtime * 1000) <= 2;
                            state = !unchanged ? "outdated" : stored.chunks > 0 ? "processed" : "no_text";
                        }
                    }
                } catch (_) { state = "unavailable"; }
                if (current(key, record)) { record.state = state; record.touched = Date.now(); }
            }
        };
        await Promise.all(Array.from({length:Math.min(4, batch.length)}, worker));
    } catch (error) {
        for (let [key, record] of batch) if (current(key, record)) { record.state = "unknown"; record.touched = Date.now(); }
        Zotero.logError(error);
    } finally {
        processingInFlight.delete(libraryID);
        refreshProcessingColumn();
        if (processingPending.has(libraryID)) scheduleProcessingFetch();
    }
}

function processingColumnData(item) {
    if (!item || item.deleted || (!item.isRegularItem() && !item.isAttachment())) return "";
    const encode = value => JSON.stringify({library_id:item.libraryID, item_key:item.key, ...value});
    if (processingRowJobs.has(processingKey(item))) return encode({state:"processing"});
    let attachments;
    try {
        attachments = item.isAttachment() ? [item] : item.getAttachments().map(id => Zotero.Items.get(id));
    } catch (_) {
        let key = processingKey(item);
        if (item.loadDataType && !processingChildLoads.has(key)) {
            processingChildLoads.add(key);
            item.loadDataType("childItems").then(refreshProcessingColumn).catch(error => Zotero.logError(error))
                .finally(() => processingChildLoads.delete(key));
        }
        return encode({state:"checking"});
    }
    let allAttachments = attachments.filter(attachment => attachment && !attachment.deleted && attachment.libraryID === item.libraryID);
    attachments = allAttachments.filter(attachment =>
        (attachment.attachmentContentType === "application/pdf" || /\.pdf$/i.test(attachment.attachmentFilename || "")));
    if (!attachments.length) return encode({state:allAttachments.length ? "web_only" : "no_pdf"});
    let states = attachments.map(attachment => {
        let key = processingKey(attachment);
        if (processingBusy.has(key)) return "processing";
        if (processingErrors.has(key)) return "error";
        return queueProcessingCheck(attachment).state;
    });
    let ready = states.filter(state => state === "processed").length;
    let state = ready === states.length ? "processed" : states.includes("processing") ? "processing"
        : states.includes("checking") ? "checking" : states.includes("unknown") ? "unknown"
        : states.includes("error") ? "error" : ready ? "partial" : states.includes("unprocessed") ? "unprocessed"
        : states.includes("outdated") ? "outdated" : states.includes("no_text") ? "no_text"
        : states.includes("unavailable") ? "unavailable" : "unprocessed";
    return encode({state, ready, total:states.length});
}

async function processColumnItem(value) {
    let item = Zotero.Items.getByLibraryAndKey(value.library_id, value.item_key);
    let win = Zotero.getMainWindow();
    if (!item || item.deleted || item.libraryID !== value.library_id) {
        await showZitatlotseNotice(win, ui("Dieser Eintrag ist nicht mehr verfügbar.", "This item is no longer available."));
        return;
    }
    let key = processingKey(item);
    if (processingRowJobs.has(key)) return;
    processingRowJobs.add(key);
    refreshProcessingColumn();
    try {
        if (item.isRegularItem()) await item.loadDataType?.("childItems");
        let attachments = item.isAttachment() ? [item] : item.getAttachments().map(id => Zotero.Items.get(id));
        let pdfs = attachments.filter(attachment => attachment && !attachment.deleted && attachment.libraryID === item.libraryID &&
            (attachment.attachmentContentType === "application/pdf" || /\.pdf$/i.test(attachment.attachmentFilename || "")));
        if (!pdfs.length) {
            let hasWeb = attachments.some(attachment => attachment && !attachment.deleted &&
                (attachment.attachmentContentType === "text/html" || attachment.isLinkedURLAttachment?.()));
            let reason = hasWeb ? ui(
                "Dieser Eintrag enthält nur eine Webseite oder einen Link, keinen PDF-Volltext. Die Webseite kann lediglich eine Verlags- oder DOI-Seite sein. Hänge die vollständige PDF an diesen Zotero-Eintrag an und klicke danach erneut auf das Symbol.",
                "This item contains a web page or link, not a full-text PDF. The page may only be a publisher or DOI landing page. Attach the full PDF to this Zotero item, then click the symbol again.") : ui(
                "An diesem Eintrag hängt keine PDF-Datei. Eine Literaturangabe allein enthält keinen durchsuchbaren Volltext. Hänge die PDF an und klicke danach erneut auf das Symbol.",
                "This item has no PDF attachment. A bibliographic record alone contains no searchable full text. Attach the PDF, then click the symbol again.");
            await showUnusableDocument(win, reason);
            return;
        }
        if (pdfs.some(attachment => processingBusy.has(processingKey(attachment)))) return;
        let available = 0, changed = false;
        for (let pdf of pdfs) {
            try {
                let path = await pdf.getFilePathAsync();
                if (!path) continue;
                let info = await IOUtils.stat(path);
                if (!info.size) continue;
                available++;
                let cached = processingRecords.get(processingKey(pdf));
                if (!cached || info.size !== cached.indexedSize || Math.abs(info.lastModified - cached.indexedMtime * 1000) > 2) changed = true;
            } catch (_) { /* A missing local attachment cannot be processed. */ }
        }
        if (!available) {
            await showUnusableDocument(win, ui("Die PDF-Datei fehlt lokal oder ist leer. Lade sie in Zotero herunter oder hänge eine lesbare PDF an.",
                "The local PDF is missing or empty. Download it in Zotero or attach a readable PDF."));
            return;
        }
        if (value.state === "no_text" && !changed) {
            await showUnusableDocument(win, ui("Die PDF enthält keinen durchsuchbaren Text. Führe bei einem Scan zuerst eine Texterkennung (OCR) durch und verarbeite die PDF danach erneut.",
                "The PDF has no searchable text. Run OCR on a scanned PDF, then process it again."));
            return;
        }
        let summary = await indexItem(item);
        if (summary.missing || !summary.checked || (summary.indexed && !summary.chunks))
            await showZitatlotseNotice(win, summaryText(summary));
    } catch (error) {
        Zotero.logError(error);
        await showZitatlotseNotice(win, ui("Verarbeitung fehlgeschlagen: ", "Processing failed: ") + error.message);
    } finally {
        processingRowJobs.delete(key);
        refreshProcessingColumn();
    }
}

function showUnusableDocument(win, reason) {
    return showZitatlotseNotice(win, ui("Kein verwertbares Dokument verfügbar.", "No usable document available.") + "\n\n" + reason);
}

function showZitatlotseNotice(win, message) {
    // Native application prompts always inherit Zotero's title-bar icon.
    // Keep add-on notices in an owned, branded dialog instead.
    if (serviceStopping || win.closed) return Promise.resolve();
    let doc = win.document;
    let existing = doc.getElementById("zqs-notice-overlay");
    if (existing) return existing.zitatlotseNoticeDone.then(() => showZitatlotseNotice(win, message));
    let previousFocus = doc.activeElement;
    let overlay = element(doc, "div");
    overlay.id = "zqs-notice-overlay";
    overlay.style.cssText = "position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;" +
        "padding:20px;box-sizing:border-box;background:rgba(20,25,40,.25);font:14px/1.45 system-ui,Segoe UI,sans-serif;";
    let dialog = element(doc, "section");
    dialog.setAttribute("role", "alertdialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("aria-labelledby", "zqs-notice-title");
    dialog.setAttribute("aria-describedby", "zqs-notice-message");
    dialog.style.cssText = "width:620px;max-width:100%;max-height:calc(100vh - 40px);overflow:auto;" +
        "background:#fff1f2;color:#48131a;border:2px solid #dc2626;border-radius:10px;box-shadow:0 12px 42px #7f1d1d44;";
    let header = element(doc, "div");
    header.style.cssText = "display:flex;align-items:center;gap:9px;padding:9px 12px;border-bottom:1px solid #991b1b;background:#b91c1c;";
    let logo = element(doc, "img");
    logo.id = "zqs-notice-logo";
    logo.setAttribute("src", (pluginRoot || "") + "search.svg");
    logo.setAttribute("alt", "");
    logo.setAttribute("aria-hidden", "true");
    logo.style.cssText = "display:block;width:24px;height:24px;flex:none;padding:3px;border-radius:6px;background:#fff;";
    let title = element(doc, "strong", "Zitatlotse");
    title.id = "zqs-notice-title";
    title.style.cssText = "font-size:15px;color:#fff;";
    const buttonStyle = "appearance:none;display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;" +
        "min-width:0;min-height:0;margin:0;padding:0;border-radius:4px;font:inherit;line-height:1;cursor:pointer;";
    let closeButton = element(doc, "button", "×");
    closeButton.id = "zqs-notice-close";
    closeButton.type = "button";
    closeButton.setAttribute("aria-label", ui("Schließen", "Close"));
    closeButton.style.cssText = buttonStyle + "margin-left:auto;width:30px;height:30px;border:0;background:transparent;color:#fff;font-size:22px;";
    header.append(logo, title, closeButton);
    let content = element(doc, "div");
    content.style.cssText = "display:flex;align-items:flex-start;gap:14px;padding:18px 20px;";
    const svgNS = "http://www.w3.org/2000/svg";
    let warning = doc.createElementNS(svgNS, "svg");
    warning.id = "zqs-notice-warning";
    warning.setAttribute("viewBox", "0 0 36 36");
    warning.setAttribute("role", "img");
    warning.setAttribute("aria-label", ui("Warnung", "Warning"));
    warning.setAttribute("focusable", "false");
    warning.style.cssText = "display:block;width:36px;height:36px;flex:none;margin-top:2px;";
    let triangle = doc.createElementNS(svgNS, "polygon");
    triangle.setAttribute("points", "18,3 34,32 2,32");
    triangle.setAttribute("fill", "#dc2626");
    triangle.setAttribute("stroke", "#dc2626");
    triangle.setAttribute("stroke-width", "2");
    triangle.setAttribute("stroke-linejoin", "round");
    let stroke = doc.createElementNS(svgNS, "path");
    stroke.setAttribute("d", "M18 12v9");
    stroke.setAttribute("stroke", "#fff");
    stroke.setAttribute("stroke-width", "3");
    stroke.setAttribute("stroke-linecap", "round");
    let dot = doc.createElementNS(svgNS, "circle");
    dot.setAttribute("cx", "18");
    dot.setAttribute("cy", "26");
    dot.setAttribute("r", "1.7");
    dot.setAttribute("fill", "#fff");
    warning.append(triangle, stroke, dot);
    let body = element(doc, "div", String(message));
    body.id = "zqs-notice-message";
    body.style.cssText = "min-width:0;white-space:pre-wrap;overflow-wrap:anywhere;max-height:60vh;overflow:auto;";
    content.append(warning, body);
    let footer = element(doc, "div");
    footer.style.cssText = "display:flex;justify-content:flex-end;padding:0 20px 16px;";
    let ok = element(doc, "button", "OK");
    ok.id = "zqs-notice-ok";
    ok.type = "button";
    ok.style.cssText = buttonStyle + "width:80px;height:32px;border:1px solid #991b1b;background:#b91c1c;color:#fff;";
    footer.append(ok);
    dialog.append(header, content, footer);
    overlay.append(dialog);
    let resolve;
    overlay.zitatlotseNoticeDone = new Promise(done => { resolve = done; });
    let closed = false;
    const keyTarget = win.addEventListener ? win : doc;
    const dismiss = () => {
        if (closed) return;
        closed = true;
        keyTarget.removeEventListener("keydown", onKey, true);
        win.removeEventListener?.("unload", dismiss);
        overlay.remove();
        try { previousFocus?.focus?.(); } catch (_) { /* The owning window may be closing. */ }
        resolve();
    };
    const onKey = event => {
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        if (event.key === "Escape" || event.key === "Enter") { event.preventDefault(); dismiss(); }
        else if (event.key === "Tab") {
            event.preventDefault();
            (doc.activeElement === ok ? closeButton : ok).focus();
        }
    };
    overlay.zitatlotseCloseNotice = dismiss;
    closeButton.addEventListener("click", dismiss);
    ok.addEventListener("click", dismiss);
    keyTarget.addEventListener("keydown", onKey, true);
    win.addEventListener?.("unload", dismiss, {once:true});
    doc.documentElement.append(overlay);
    ok.focus();
    return overlay.zitatlotseNoticeDone;
}

function renderProcessingCell(_index, data, column, _first, doc) {
    doc ||= Zotero.getMainWindow().document;
    let cell = doc.createElementNS(HTML, "span");
    cell.className = "cell " + (column.className || "");
    if (!data) return cell;
    let value = JSON.parse(data);
    const styles = {
        processed:["✓", "#15803d", ui("Verarbeitet", "Processed")],
        unprocessed:["✕", "#dc2626", ui("Noch nicht verarbeitet", "Not processed")],
        no_pdf:["?", "#64748b", ui("Keine PDF angehängt", "No PDF attached")],
        web_only:["?", "#64748b", ui("Kein PDF-Anhang – nur Webseite, Link oder anderes Format", "No PDF attachment — web page, link or another format only")],
        no_text:["?", "#64748b", ui("Kein durchsuchbarer Text – erneut verarbeiten oder OCR prüfen", "No searchable text — process again or check OCR")],
        partial:["◐", "#a16207", ui("Teilweise verarbeitet", "Partially processed")],
        outdated:["↻", "#a16207", ui("PDF geändert – erneut verarbeiten", "PDF changed — process again")],
        unavailable:["?", "#64748b", ui("PDF lokal nicht verfügbar oder leer", "PDF unavailable locally or empty")],
        error:["✕", "#dc2626", ui("Verarbeitung fehlgeschlagen – erneut versuchen", "Processing failed — retry")],
        checking:["…", "#64748b", ui("Status wird geprüft", "Checking status")],
        processing:["↻", "#0284c7", ui("Wird verarbeitet", "Processing")],
        unknown:["?", "#64748b", ui("Status derzeit nicht abrufbar", "Status currently unavailable")],
    };
    let [symbol, color, label] = styles[value.state] || styles.unknown;
    if (["no_pdf", "web_only", "no_text", "unavailable"].includes(value.state))
        label = ui("Kein verwertbares Dokument verfügbar.", "No usable document available.") + "\n" + label;
    let detail = label + (value.total ? " · " + value.ready + "/" + value.total + ui(" PDFs aktuell", " PDFs current") : "") +
        (value.state === "processing" ? "" : ui(" · Klicken zum Verarbeiten oder für Hinweise", " · Click to process or view details"));
    let button = doc.createElementNS(HTML, "button");
    button.type = "button";
    button.textContent = symbol;
    button.title = detail;
    button.setAttribute("aria-label", detail);
    button.disabled = value.state === "processing";
    button.style.cssText = "appearance:none;display:flex;align-items:center;justify-content:center;" +
        "width:100%;height:100%;min-width:0;min-height:0;margin:0;padding:0;box-sizing:border-box;" +
        "border:0;background:transparent;border-radius:4px;line-height:1;" +
        "font:inherit;color:inherit;cursor:" + (button.disabled ? "wait" : "pointer") + ";";
    button.addEventListener("click", event => {
        event.preventDefault(); event.stopPropagation();
        return processColumnItem(value).catch(error => Zotero.logError(error));
    });
    button.addEventListener("dblclick", event => { event.preventDefault(); event.stopPropagation(); });
    cell.appendChild(button);
    cell.title = detail;
    cell.setAttribute("aria-label", detail);
    cell.style.cssText = "display:flex;align-items:center;justify-content:center;height:100%;padding:0;" +
        "font-family:system-ui,Segoe UI Symbol,sans-serif;font-size:18px;font-weight:700;color:" + color + ";";
    return cell;
}

async function registerProcessingColumn() {
    if (!Zotero.ItemTreeManager?.registerColumn) return;
    let key = await Zotero.ItemTreeManager.registerColumn({
        pluginID:PLUGIN_ID, dataKey:"processing-status", label:ui("Zitatlotse: Verarbeitet", "Zitatlotse: Processed"),
        // Zotero 10 still consults view-type defaults for initial visibility.
        enabledTreeIDs:["main"], defaultIn:["*"], width:"42", minWidth:32, flex:0, staticWidth:true,
        iconPath:pluginRoot + "search.svg", showInColumnPicker:true,
        zoteroPersist:["width", "hidden", "sortDirection"],
        dataProvider:processingColumnData, renderCell:renderProcessingCell,
    });
    if (serviceStopping) { if (key) await Zotero.ItemTreeManager.unregisterColumn(key); return; }
    registeredProcessingColumn = key;
    refreshProcessingColumn();
}

async function indexItem(item, onProgress) {
    let summary = { checked: 0, indexed: 0, chunks: 0, missing: 0, pdfs: 0, withoutPDF: 0 };
    if (!item || item.deleted || (!item.isRegularItem() && !item.isAttachment())) return summary;
    let source = item.isAttachment() && item.parentID ? Zotero.Items.get(item.parentID) : item;
    let collectionIDs = source.getCollections();
    let creators = source.isRegularItem()
        ? source.getCreators().map(c => [c.firstName, c.lastName].filter(Boolean).join(" ")).join(", ")
        : "";
    let attachments = item.isAttachment() ? [item] : item.getAttachments().map(id => Zotero.Items.get(id));
    for (let attachment of attachments) {
        if (!attachment || (attachment.attachmentContentType !== "application/pdf" &&
            !/\.pdf$/i.test(attachment.attachmentFilename || ""))) continue;
        summary.pdfs++;
        let path = await attachment.getFilePathAsync();
        if (!path) { summary.missing++; continue; }
        onProgress?.(ui("PDF „", "PDF ‘") +
            (attachment.getField("title") || attachment.attachmentFilename || attachment.key) +
            ui("“ wird in Chunks zerlegt und eingebettet …", "’ is being split into chunks and embedded…"));
        let key = processingKey(attachment);
        processingBusy.add(key);
        processingErrors.delete(key);
        refreshProcessingColumn();
        let result;
        try { result = await request("/index", {
            library_id: source.libraryID,
            item_key: source.key,
            attachment_key: attachment.key,
            collection_ids: collectionIDs,
            title: source.getField("title") || attachment.getField("title"),
            creators,
            year: source.isRegularItem() ? source.getField("date") : "",
            language: source.isRegularItem() ? source.getField("language") || "" : "",
            zotero_uri: Zotero.URI.getItemURI(source),
            pdf_path: path,
        }); }
        catch (error) { processingErrors.add(key); throw error; }
        finally {
            processingBusy.delete(key);
            processingRecords.delete(key);
            refreshProcessingColumn();
        }
        summary.checked++;
        if (result.status === "indexed") summary.indexed++;
        summary.chunks += result.chunks || 0;
    }
    if (item.isRegularItem() && !summary.pdfs) summary.withoutPDF++;
    return summary;
}

async function indexLibrary(libraryID, onProgress) {
    let summary = { checked: 0, indexed: 0, chunks: 0, missing: 0, pdfs: 0, withoutPDF: 0 };
    let items = (await Zotero.Items.getAll(libraryID)).filter(item =>
        !(item.isAttachment() && item.parentID));
    const isPDF = attachment => attachment && (attachment.attachmentContentType === "application/pdf" ||
        /\.pdf$/i.test(attachment.attachmentFilename || ""));
    let total = 0;
    for (let item of items) {
        if (item.isAttachment()) total += Number(isPDF(item));
        else if (item.isRegularItem()) total += item.getAttachments().filter(id => isPDF(Zotero.Items.get(id))).length;
    }
    onProgress?.(summary, undefined, total);
    for (let item of items) {
        let itemResult = await indexItem(item, message => onProgress?.(summary, message, total));
        for (let key of Object.keys(summary)) summary[key] += itemResult[key];
        if (itemResult.pdfs) onProgress?.(summary, undefined, total);
    }
    return summary;
}

function summaryText(summary, library = false) {
    if (!summary.pdfs) return library
        ? ui("Keine PDF-Datei in dieser Bibliothek gefunden.", "No PDF found in this library.")
        : ui("Keine PDF-Datei im ausgewählten Eintrag gefunden.", "No PDF found in the selected item.");
    let parts = [summary.indexed + ui(" PDFs neu verarbeitet", " PDFs processed"),
        summary.chunks + ui(" neue Text-Chunks", " new text chunks"),
        (summary.checked - summary.indexed) + ui(" bereits aktuell", " already up to date")];
    if (summary.missing) parts.push(summary.missing +
        ui(" PDF-Dateien lokal nicht verfügbar", " PDFs unavailable locally"));
    if (summary.withoutPDF) parts.push(summary.withoutPDF + ui(
        " Literaturangaben ohne PDF übersprungen", " references without PDF skipped"));
    if (summary.indexed && !summary.chunks) parts.push(ui(
        "kein auslesbarer Text – eventuell OCR nötig", "no extractable text — OCR may be needed"));
    return parts.join(" · ") + ".";
}

function citationForHit(hit, styleID) {
    const simple = () => "(" + [hit.creators || hit.title, hit.year, "S. " + hit.page]
        .filter(Boolean).join(", ") + ")";
    if (styleID === "simple") return simple();
    let item = Zotero.Items.getByLibraryAndKey(hit.library_id, hit.item_key);
    let style = Zotero.Styles.get(styleID);
    if (!item || !style) return simple();
    let engine = style.getCiteProc(Zotero.locale || "de-DE", "text", {cache:true});
    try {
        engine.updateItems([item.id]);
        return engine.previewCitationCluster({
            citationItems: [{id:item.id, locator:String(hit.page), label:"page"}],
            properties: {},
        }, [], [], "text");
    } finally { engine.free(); }
}

async function openQuoteInPDF(hit, onOpened = () => {}, canJumpToHighlight) {
    let attachment = Zotero.Items.getByLibraryAndKey(hit.library_id, hit.attachment_key);
    if (!attachment || !attachment.isAttachment()) throw new Error(ui(
        "PDF-Anhang in dieser Bibliothek nicht gefunden.", "PDF attachment not found in this library."));
    let pageIndex = Number(hit.page) - 1;
    if (!Number.isInteger(pageIndex) || pageIndex < 0) throw new Error(ui("Ungültige PDF-Seite.", "Invalid PDF page."));
    let position = hit.position?.pageIndex === pageIndex ? hit.position : null;
    const locate = async () => {
        try {
            // Zotero is authoritative after an attachment/storage directory moved.
            let pdfPath = await attachment.getFilePathAsync?.();
            let located = await request("/quote-position", {library_id:hit.library_id,
                attachment_key:hit.attachment_key,page:hit.page,quote:hit.quote,pdf_path:pdfPath}, {timeout:5000});
            if (located.position?.pageIndex === pageIndex && located.position?.rects?.length) position = hit.position = located.position;
        } catch (error) { Zotero.logError?.(error); }
    };
    if (canJumpToHighlight) {
        await locate();
        if (!canJumpToHighlight()) return;
        if (!position?.rects?.length) throw new Error(ui(
            "Die genaue Stelle konnte im PDF nicht markiert werden.",
            "The exact passage could not be highlighted in the PDF."));
    }
    let location = position?.rects?.length ? {position} : {pageIndex};
    // A manually opened PDF remains usable while its exact position is resolved.
    let reader = await Zotero.Reader.open(attachment.id, location, {openInBackground:false, preventJumpback:true});
    onOpened();
    if (!canJumpToHighlight) await locate();
    location = position?.rects?.length ? {position} : {pageIndex};
    // New or unloaded tabs must finish initialization before spotlight navigation.
    for (let attempt = 0; !reader && attempt < 40; attempt++) {
        let selected = Zotero.getMainWindow()?.Zotero_Tabs?.selectedID;
        reader = Zotero.Reader.getByTabID?.(selected);
        if (reader?.itemID !== attachment.id) reader = Zotero.Reader._readers?.find(
            candidate => candidate.itemID === attachment.id && !candidate._isTabClosed);
        if (!reader && (Zotero.Reader.getByTabID || Zotero.Reader._readers)) await new Promise(resolve => setTimeout(resolve, 100));
        else if (!reader) break;
    }
    if (reader) {
        await reader._initPromise;
        await reader.navigate(location);
    }
}

function element(doc, tag, text) {
    let el = doc.createElementNS(HTML, tag);
    if (text !== undefined) el.textContent = text;
    return el;
}

function evidenceCoverage(balance) {
    return (balance.found > balance.total
        ? balance.total + ui(" von ", " of ") + balance.found
        : String(balance.total)) + ui(" Fundstellen ausgewertet", " passages assessed");
}

function renderEvidenceDistribution(parent, balance, {compact = false, barID} = {}) {
    let doc = parent.ownerDocument;
    let {pro, contra, pro_percent:proPercent, contra_percent:contraPercent} = balance;
    let partial = compact && balance.found > balance.total;
    if (!(pro + contra)) {
        if (!compact) parent.append(element(doc, "p", ui(
            "Keine eindeutig unterstützenden oder widersprechenden Belege gefunden.",
            "No clearly supporting or opposing evidence found.")));
        else if (partial) parent.append(element(doc, "p", evidenceCoverage(balance)));
        return;
    }
    let distribution = element(doc, "div");
    if (compact) distribution.classList.add("zqs-evidence-distribution-compact");
    let bar = element(doc, "div");
    bar.classList.add("zqs-evidence-bar");
    if (barID) bar.id = barID;
    let label = "Pro " + proPercent + "% · " + ui("Kontra ", "Contra ") + contraPercent + "%";
    bar.setAttribute("role", "img");
    bar.setAttribute("aria-label", label);
    for (let [stance, percent] of [["pro", proPercent], ["contra", contraPercent]]) {
        let segment = element(doc, "div");
        segment.classList.add("zqs-evidence-segment-" + stance);
        segment.style.width = percent + "%";
        bar.append(segment);
    }
    distribution.append(bar, element(doc, compact ? "small" : "p", compact ? label :
        "Pro: " + pro + " (" + proPercent + "%) · " + ui("Kontra: ", "Contra: ") + contra + " (" + contraPercent + "%)"));
    if (compact) {
        let coverage = element(doc, "small", evidenceCoverage(balance));
        coverage.style.display = "block";
        distribution.append(coverage);
    }
    parent.append(distribution);
}

function addMascotImage(parent, layer, asset = "search-mascot.webp") {
    let image = element(parent.ownerDocument, "img");
    image.classList.add("zqs-mascot-" + layer);
    image.setAttribute("src", (pluginRoot || "") + asset);
    image.setAttribute("alt", "");
    parent.append(image);
    return image;
}

function addMascotCharacter(parent, id) {
    let character = element(parent.ownerDocument, "span");
    character.classList.add("zqs-mascot-character");
    character.setAttribute("aria-hidden", "true");
    if (id) character.id = id;
    parent.append(character);
    return character;
}

function addMascotArm(character) {
    let arm = element(character.ownerDocument, "span");
    arm.classList.add("zqs-mascot-arm");
    addMascotImage(arm, "hand");
    character.append(arm);
    return arm;
}

function addWavingMascot(parent) {
    let character = addMascotCharacter(parent);
    character.classList.add("zqs-mascot-waving");
    addMascotImage(character, "finished-body");
    addMascotImage(character, "eyes");
    addMascotArm(character);
    return character;
}

function addReadingMascot(parent, id) {
    let character = addMascotCharacter(parent, id);
    character.classList.add("zqs-mascot-reading");
    const addPart = (container, part) => {
        let layer = element(container.ownerDocument, "span");
        layer.classList.add("zqs-mascot-" + part);
        container.append(layer);
        return layer;
    };
    addMascotImage(character, "reading-body");
    let head = addPart(character, "reading-head");
    addMascotImage(head, "reading-face");
    addMascotImage(head, "eyes");
    let hold = addPart(character, "book-hold");
    let book = addPart(hold, "book");
    for (let side of ["left", "right", "turn"]) {
        addPart(book, "book-" + side).classList.add("zqs-mascot-book-page");
    }
    addPart(book, "book-cover");
    addMascotImage(hold, "support-hand");
    addMascotArm(character);
    addPart(character, "torn-page");
    addPart(character, "paper-scraps");
    addPart(character, "paper-ball");
    return character;
}

function addLensMascot(parent) {
    let mascot = addMascotCharacter(parent);
    mascot.classList.add("zqs-mascot-inspecting");
    addMascotImage(mascot, "body");
    addMascotImage(mascot, "eyes");
    for (let side of ["left", "right"]) addMascotImage(mascot, side + "-leg").classList.add("zqs-mascot-leg");
    let arm = addMascotArm(mascot);
    let layer = arm;
    for (let part of ["lens", "glass", "glass-scene", "glass-eye"]) {
        let next = element(mascot.ownerDocument, "span");
        next.classList.add("zqs-mascot-" + part);
        layer.append(next);
        layer = next;
    }
    addMascotImage(layer, "enlarged-eye");
    addMascotImage(arm, "grip");
    return mascot;
}

function addSearchMascots(parent, readingID) {
    const mascots = {book: addReadingMascot(parent, readingID), lens: addLensMascot(parent)};
    return variant => {
        for (let [name, mascot] of Object.entries(mascots)) mascot.hidden = name !== variant;
        return mascots[variant] ?? null;
    };
}

function setMascotModelAccess(provider) {
    if (typeof provider !== "string") return;
    let access = Object.hasOwn(API_PROVIDERS, provider) || provider === "chatgpt" ? "api" : "local";
    if (mascotModelAccess === access && activeAIProvider === provider) return;
    activeAIProvider = provider;
    mascotModelAccess = access;
    for (let win of Zotero.getMainWindows?.() || []) {
        win.document.documentElement.setAttribute(MASCOT_ACCESS_ATTRIBUTE, access);
        win.document.getElementById("zqs-overlay")?.zitatlotseProviderChanged?.();
    }
}

function centerButton(button) {
    for (let [property, value] of [["display", "inline-flex"], ["align-items", "center"],
        ["justify-content", "center"], ["text-align", "center"],
        ["vertical-align", "middle"], ["line-height", "1.25"]]) {
        button.style.setProperty(property, value, "important");
    }
}

function ensureWindowStyles(doc) {
    if (doc.getElementById("zqs-window-style")) return;
    doc.documentElement.setAttribute(MASCOT_ACCESS_ATTRIBUTE, mascotModelAccess);
    let style = element(doc, "style", `
        :root {
            --zqs-mascot-badge-text:"${ui("Lokal", "Local")}";
            --zqs-mascot-badge-bg:#b5ed58;--zqs-mascot-badge-ink:#22320f;
        }
        :root[data-zqs-model-access="api"] {
            --zqs-mascot-badge-text:"API";
            --zqs-mascot-badge-bg:#bce5f8;--zqs-mascot-badge-ink:#16334a;
        }
        @keyframes zqs-backdrop-enter { from { opacity:0; } to { opacity:1; } }
        @keyframes zqs-backdrop-exit { from { opacity:1; } to { opacity:0; } }
        @keyframes zqs-button-press {
            0%,100% { transform:scale(1); }
            45% { transform:scale(.82); }
            72% { transform:scale(1.12); }
        }
        .zqs-button-press { animation:zqs-button-press .36s ease-out; }
        #zqs-floating-assistant[hidden], .zqs-mini-chat[hidden],
        .zqs-mini-reply[hidden], .zqs-mini-status:empty, .zqs-mini-reply-timing:empty { display:none; }
        :root:has(> #zqs-overlay) > #zqs-floating-assistant { visibility:hidden; }
        #zqs-floating-assistant {
            --zqs-mascot-size:clamp(104px,22vh,156px);
            --zqs-assistant-right:clamp(42px,4vw,56px);
            position:fixed;right:var(--zqs-assistant-right);bottom:clamp(10px,2vw,24px);
            z-index:2147483645;width:var(--zqs-mascot-size);pointer-events:none;color-scheme:light dark;
        }
        /* Zotero fixes ordinary HTML buttons at toolbar height. Reserve the full illustration instead. */
        #zqs-floating-assistant > .zqs-assistant-launch {
            appearance:none;position:relative;display:block;box-sizing:border-box;
            width:100%;height:calc(var(--zqs-mascot-size) + 15px);overflow:hidden;
            margin:0;padding:0;border:0;border-radius:12px;pointer-events:auto;
            background:transparent;cursor:pointer;transition:transform .16s ease-out;
        }
        .zqs-assistant-launch > * { pointer-events:none; }
        #zqs-floating-assistant .zqs-mascot-character { position:absolute;top:0;left:0; }
        .zqs-assistant-launch:hover { transform:translateY(-2px); }
        #zqs-floating-assistant > .zqs-assistant-launch:focus-visible {
            outline:2px solid #26d9ff;outline-offset:2px;box-shadow:none;
        }
        #zqs-floating-assistant > .zqs-assistant-launch.zqs-assistant-restored-focus {
            outline:none;box-shadow:none;
        }
        .zqs-mini-chat {
            position:absolute;right:0;bottom:calc(100% + 5px);pointer-events:auto;
            width:min(190px,calc(100vw - var(--zqs-assistant-right) - 10px));margin:0;
        }
        .zqs-mini-status {
            margin:3px 0 0;padding:2px 4px;
            background:transparent;color:var(--fill-primary,CanvasText);
            font:11px/1.35 system-ui;text-align:center;overflow-wrap:anywhere;
        }
        .zqs-mini-reply-timing { margin:6px 0 0;font-size:11px;color:var(--fill-secondary,GrayText); }
        .zqs-mini-chat input {
            appearance:none;display:block;box-sizing:border-box;width:100%;min-width:0;min-height:28px;padding:3px 7px;
            border:1px solid var(--fill-quaternary,#8887);border-radius:5px;
            background:var(--material-background,Canvas);color:var(--fill-primary,CanvasText);
            box-shadow:0 2px 6px #0001;font:12px system-ui;
        }
        .zqs-mini-chat input:focus-visible {
            outline:1px solid var(--fill-secondary,GrayText);outline-offset:0;
        }
        @keyframes zqs-mini-reply-in {
            from { opacity:0;transform:translateY(9px) scale(.86); }
            to { opacity:1;transform:none; }
        }
        .zqs-mini-reply {
            --zqs-reply-offset:calc(var(--zqs-mascot-size) * .24);
            --zqs-reply-tail:calc(var(--zqs-mascot-size) * .29);
            --zqs-reply-border:var(--fill-quaternary,#8887);
            position:absolute;right:var(--zqs-reply-offset);bottom:calc(100% + 11px);
            width:min(340px,calc(100vw - var(--zqs-assistant-right) - var(--zqs-reply-offset) - 10px));
            box-sizing:border-box;padding:10px 34px 10px 12px;pointer-events:auto;
            border:1px solid var(--zqs-reply-border);border-radius:11px;
            background:var(--material-background,Canvas);color:var(--fill-primary,CanvasText);
            box-shadow:0 3px 14px #0002;font:12px/1.5 system-ui;
            transform-origin:calc(100% - var(--zqs-reply-tail)) 100%;
            animation:zqs-mini-reply-in .28s cubic-bezier(.16,1,.3,1) both;
        }
        .zqs-mini-chat:not([hidden]) ~ .zqs-mini-reply { bottom:calc(100% + 44px); }
        .zqs-mini-reply::after {
            content:"";position:absolute;bottom:-6px;right:calc(var(--zqs-reply-tail) - 5px);
            width:10px;height:10px;background:inherit;pointer-events:none;
            border:solid var(--zqs-reply-border);border-width:0 1px 1px 0;transform:rotate(45deg);
        }
        .zqs-mini-reply-text {
            max-height:min(184px,25vh);overflow-y:auto;overscroll-behavior:contain;
            margin:0;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text;
        }
        .zqs-evidence-bar {
            display:flex;width:100%;height:28px;overflow:hidden;border-radius:8px;margin:12px 0;
        }
        .zqs-evidence-segment-pro { background:#168450; }
        .zqs-evidence-segment-contra { background:#cf3c48; }
        .zqs-evidence-distribution-compact { margin-top:8px;line-height:1.35;white-space:normal; }
        .zqs-evidence-distribution-compact .zqs-evidence-bar { height:10px;margin:0 0 4px; }
        #zqs-floating-assistant .zqs-mini-reply-close {
            appearance:none;position:absolute;top:5px;right:5px;display:grid;place-items:center;
            box-sizing:border-box;width:24px;height:24px;padding:0;border:0;border-radius:4px;
            background:transparent;color:inherit;cursor:pointer;font:16px/1 system-ui;
        }
        #zqs-floating-assistant .zqs-mini-reply-close:hover { background:var(--fill-quinary,#8882); }
        @media (prefers-reduced-motion:reduce) {
            #zqs-floating-assistant > .zqs-assistant-launch { transition:none; }
            .zqs-assistant-launch:hover { transform:none; }
            .zqs-mini-reply { animation:none; }
        }
        item-pane-sidenav .btn[data-l10n-id="zitatfinder-sidenav"],
        item-pane-sidenav .btn[data-pane="quote-search-section"],
        item-pane-sidenav .btn[data-pane$="-quote-search-section"],
        item-pane-sidenav .zqs-native-sidenav-hidden { display:none!important; }
        #zqs-overlay.zqs-entering { animation:zqs-backdrop-enter .28s ease-out; }
        #zqs-overlay.zqs-leaving { animation:zqs-backdrop-exit .16s ease-out forwards; }
        #zqs-overlay {
            color-scheme:dark;
            --zqs-text:#f1f5ff; --zqs-muted:#a9b8d4;
            --zqs-bg:linear-gradient(145deg,#202b46,#141e32 72%);
            --zqs-header:linear-gradient(110deg,#263451,#17243b);
            --zqs-card:linear-gradient(140deg,#2a3857,#1b2942);
            --zqs-input:#111d32; --zqs-inset:#22314c;
            --zqs-border:#617397; --zqs-line:#415374;
            --zqs-cyan:#26d9ff; --zqs-pink:#ff4c9a;
            --zqs-primary:linear-gradient(135deg,#ce196f,#a10d78);
            --zqs-button:linear-gradient(155deg,#30405f,#1c2b45);
            --zqs-active:#15455d; --zqs-success-bg:#153b42;
            --zqs-warning-bg:#3d2d39; --zqs-warning-border:#a7778a;
        }
        #zqs-overlay button { transition:background .16s,border-color .16s,box-shadow .16s,filter .16s; }
        #zqs-overlay button:not(:disabled):hover { border-color:var(--zqs-cyan)!important;filter:brightness(1.12); }
        #zqs-overlay button:disabled { opacity:.55;cursor:default; }
        #zqs-overlay button:focus-visible, #zqs-overlay summary:focus-visible {
            outline:2px solid var(--zqs-cyan);outline-offset:3px;
        }
        #zqs-overlay input:focus, #zqs-overlay textarea:focus, #zqs-overlay select:focus {
            outline:2px solid var(--zqs-cyan);outline-offset:1px;border-color:var(--zqs-cyan)!important;
        }
        #zqs-overlay input::placeholder, #zqs-overlay textarea::placeholder { color:#98aacb;opacity:1; }
        #zqs-overlay select option { background:var(--zqs-input);color:var(--zqs-text); }
        #zqs-overlay a { color:var(--zqs-cyan); }
        #zqs-overlay button[aria-pressed="true"], #zqs-overlay button[aria-current="page"] {
            border-color:var(--zqs-cyan)!important;color:#a0efff!important;box-shadow:inset 0 -2px 0 #26d9ff;
        }
        #zqs-panel { scrollbar-width:thin;scrollbar-color:#63779d #17243a;border:1px solid #647699; }
        #zqs-header { box-shadow:inset 0 -1px 0 #647699; }
        #zqs-tabs { background:#17243a;border-bottom-color:var(--zqs-line)!important; }
        #zqs-chat-card { border-color:var(--zqs-cyan)!important; }
        #zqs-chat-input { min-height:96px!important;border-color:#5582a0!important; }
        #zqs-overlay .zqs-chat-bubble { border:1px solid var(--zqs-border);box-shadow:0 3px 10px #070d1926; }
        #zqs-overlay .zqs-chat-bubble[data-role="user"] { border-color:#ff65b0; }
        #zqs-overlay .zqs-chat-bubble[data-role="assistant"] { border-left:3px solid var(--zqs-cyan); }
        #zqs-overlay [role="progressbar"] { background:#2d3d5c!important; }
        #zqs-overlay .zqs-progress-fill {
            background:repeating-linear-gradient(45deg,#00b4e2 0,#00b4e2 10px,#26d9ff 10px,#26d9ff 20px);
            background-size:28px 28px;
            box-shadow:0 0 9px #26d9ff66;
        }
        /* Cushion the first footfall and start recovering as soon as both feet are down. */
        @keyframes zqs-mascot-hop {
            0%, 20%, 85%, 100% { transform:translate(0,0); }
            23% { transform:translate(0,0) scale(1.055,.94); }
            28%, 72% { transform:translate(calc(var(--zqs-mascot-hop-distance) / 2),var(--zqs-mascot-hop-height)); }
            32% { transform:translateX(var(--zqs-mascot-hop-distance)) scale(1.04,.95); }
            34.4% { transform:translateX(var(--zqs-mascot-hop-distance)) scale(1.07,.91); }
            41%, 64% { transform:translateX(var(--zqs-mascot-hop-distance)); }
            67% { transform:translateX(var(--zqs-mascot-hop-distance)) scale(1.055,.94); }
            76% { transform:translate(0,0) scale(1.04,.95); }
            78.4% { transform:translate(0,0) scale(1.07,.91); }
        }
        @keyframes zqs-mascot-contact-shadow {
            0%, 23%, 78.4%, 100% { transform:translateX(0) scale(1);opacity:.7; }
            28%, 72% {
                transform:translateX(calc(var(--zqs-mascot-hop-distance) / 2)) scale(.72);opacity:.32;
            }
            32% { transform:translateX(var(--zqs-mascot-hop-distance)) scale(.9);opacity:.55; }
            34.4%, 67% { transform:translateX(var(--zqs-mascot-hop-distance)) scale(1);opacity:.7; }
            76% { transform:translateX(0) scale(.9);opacity:.55; }
        }
        @keyframes zqs-mascot-leg-spring {
            0%, 20%, 41%, 64%, 85%, 100% { transform:none;transform-origin:var(--zqs-mascot-sole); }
            23%, 67% {
                transform:skewX(calc(8deg * var(--zqs-mascot-leg-direction))) scaleY(.94);
                transform-origin:var(--zqs-mascot-sole);
            }
            28%, 72% {
                transform:rotate(calc(13deg * var(--zqs-mascot-leg-direction))) scaleY(.8);
                transform-origin:var(--zqs-mascot-hip);
            }
            31%, 75% { transform:scaleY(1.02);transform-origin:var(--zqs-mascot-hip); }
            32% {
                transform:translateY(var(--zqs-mascot-landing-right))
                    skewX(calc(8deg * var(--zqs-mascot-leg-direction))) scaleY(.95);
                transform-origin:var(--zqs-mascot-sole);
            }
            76% {
                transform:translateY(var(--zqs-mascot-landing-left))
                    skewX(calc(8deg * var(--zqs-mascot-leg-direction))) scaleY(.95);
                transform-origin:var(--zqs-mascot-sole);
            }
            34.4%, 78.4% {
                transform:skewX(calc(12deg * var(--zqs-mascot-leg-direction))) scaleY(.91);
                transform-origin:var(--zqs-mascot-sole);
            }
        }
        @keyframes zqs-mascot-gesture {
            0%, 100% { transform:rotate(0); }
            10%, 21%, 92%, 96% { transform:rotate(calc(15deg * var(--zqs-mascot-turn-direction))); }
            15% { transform:rotate(calc(-8deg * var(--zqs-mascot-turn-direction))); }
            29% { transform:rotate(calc(6deg * var(--zqs-mascot-turn-direction))); }
            42%, 78% { transform:rotate(calc(-22deg * var(--zqs-mascot-turn-direction))); }
            61% { transform:rotate(calc(-21deg * var(--zqs-mascot-turn-direction))); }
        }
        @keyframes zqs-mascot-bring-lens {
            0%, 23%, 98%, 100% { opacity:0; }
            29%, 92% { opacity:1; }
        }
        @keyframes zqs-mascot-scan {
            from { background-position:50% 0; }
            to { background-position:50% 100%; }
        }
        @keyframes zqs-mascot-finished-wave {
            0%, 6%, 35%, 100% { transform:rotate(0); }
            12%, 24% { transform:rotate(17deg); }
            18%, 30% { transform:rotate(-8deg); }
        }
        @keyframes zqs-mascot-blink {
            0%, 57%, 66%, 100% { transform:scaleY(1); }
            60%, 62% { transform:scaleY(.08); }
        }
        /* The two page turns, tear, crumple and toss share the same timeline. */
        @keyframes zqs-mascot-turn-page {
            0%, 2%, 17%, 19%, 34%, 100% { opacity:0; }
            2%, 19% { transform:perspective(160px) rotateY(0deg) rotateX(-76deg); }
            4%, 21% { opacity:1;transform:perspective(160px) rotateY(-12deg) rotateX(-49deg); }
            9%, 26% { opacity:1;transform:perspective(160px) rotateY(-73deg) rotateX(-8deg); }
            15%, 32% { opacity:1;transform:perspective(160px) rotateY(-163deg) rotateX(-38deg); }
            17%, 34% { transform:perspective(160px) rotateY(-180deg) rotateX(-76deg); }
        }
        @keyframes zqs-mascot-reading-hand {
            0%, 17%, 34%, 100% { transform:rotate(-125deg); }
            4%, 21% { transform:rotate(-110deg); }
            9%, 26% { transform:rotate(-91deg); }
            14%, 31% { transform:rotate(-111deg); }
            38% { transform:rotate(-132deg); }
            42% { transform:rotate(-121deg); }
            45% { transform:rotate(-130deg); }
            50% { transform:rotate(-72deg); }
            55% { transform:rotate(-85deg); }
            60% { transform:rotate(-59deg); }
            65% { transform:rotate(-64deg); }
            70% { transform:rotate(-43deg); }
            74% { transform:rotate(37deg); }
            79% { transform:rotate(47deg); }
            94% { transform:rotate(-125deg); }
        }
        @keyframes zqs-mascot-book-tug {
            0%, 37%, 51%, 100% { transform:rotate(-4deg); }
            43% { transform:rotate(-1deg) translateY(-1.3%); }
            47% { transform:rotate(-7deg) translateY(1.2%); }
        }
        @keyframes zqs-mascot-read {
            0%, 17%, 34%, 100% { transform:translateY(.7%) rotate(-1.5deg) scale(1.015,.93); }
            9%, 26%, 43% { transform:translateY(1.3%) rotate(-3.5deg) scale(1.025,.90); }
            50%, 62% { transform:rotate(2deg) scale(1,.96); }
            75%, 85% { transform:rotate(4deg); }
        }
        @keyframes zqs-mascot-tear-sheet {
            0%, 36%, 65%, 100% { opacity:0; }
            36%, 39% { transform:translate(0,0) rotate(-13deg) scale(1,.72); }
            39%, 48%, 54%, 59%, 62% { opacity:1; }
            44% { transform:translate(4%,-12%) rotate(-24deg) scale(1,.91); }
            49% { transform:translate(23%,-75%) rotate(9deg) scale(1,1); }
            54% { transform:translate(14%,-63%) rotate(-4deg) scale(.86,.7); }
            59% { transform:translate(45%,-72%) rotate(21deg) scale(.67,.46); }
            62%, 65% { transform:translate(52%,-65%) rotate(-11deg) scale(.39,.22); }
        }
        @keyframes zqs-mascot-scraps {
            0%, 45%, 60%, 100% { opacity:0;transform:translate(0,0) rotate(-20deg); }
            47% { opacity:.9; }
            60% { transform:translate(120%,-70%) rotate(100deg); }
        }
        @keyframes zqs-mascot-toss-ball {
            0%, 60% { opacity:0;transform:translate(0,0) rotate(-14deg) scale(.65); }
            64% { opacity:1;transform:translate(0,0) rotate(-14deg) scale(1); }
            69% { transform:translate(17%,4%) rotate(-23deg); }
            73% { transform:translate(105%,-56%) rotate(62deg); }
            78% { transform:translate(calc(var(--zqs-paper-flight) * .44),-148%) rotate(172deg); }
            84% { transform:translate(calc(var(--zqs-paper-flight) * .72),-168%) rotate(287deg); }
            92%, 100% { opacity:1;transform:translate(var(--zqs-paper-flight),65%) rotate(476deg); }
        }
        .zqs-mascot-stage {
            --zqs-mascot-size:clamp(132px,38vh,176px);
            --zqs-mascot-ground-depth:calc(var(--zqs-mascot-size) * .112);
            display:grid;place-items:center;position:relative;
            width:min(100%,360px);margin:6px auto 4px;padding:10px 0 var(--zqs-mascot-ground-depth);
        }
        #zqs-search-visual .zqs-mascot-stage { overflow:hidden; }
        .zqs-mascot-meadow {
            position:absolute;bottom:0;left:50%;width:min(100%,var(--zqs-mascot-size));
            height:auto;translate:-50% 0;
        }
        .zqs-mascot-stage::after {
            content:"";position:absolute;z-index:1;left:50%;
            bottom:calc(var(--zqs-mascot-ground-depth) - var(--zqs-mascot-size) * .028);
            width:calc(var(--zqs-mascot-size) * .48);height:calc(var(--zqs-mascot-size) * .065);
            translate:-50% 0;border-radius:50%;opacity:.7;
            background:radial-gradient(ellipse,#24461ecc 20%,transparent 72%);
        }
        #zqs-status-row { position:relative;margin:14px 0 5px; }
        #zqs-status-row.zqs-status-with-mascot { --zqs-status-padding:50px; }
        #zqs-ai-activity { position:relative; }
        #zqs-completion-mascot {
            --zqs-mascot-size:128px;
            position:absolute;right:30px;top:50%;translate:0 -50%;
            width:var(--zqs-mascot-size);padding-top:0;margin:0;pointer-events:none;
        }
        .zqs-mascot-waving .zqs-mascot-arm {
            animation:zqs-mascot-finished-wave 4.2s ease-in-out infinite;
        }
        .zqs-mascot-character {
            --zqs-mascot-left-eye:36.4% 41.5%;
            --zqs-mascot-right-eye:56.8% 41.5%;
            --zqs-mascot-elbow:78% 61%;
            --zqs-mascot-arm-cut:100% 36%,76% 36%,76% 56%,74% 59.4%,76.6% 60.8%,79.5% 61.6%,100% 61.6%;
            position:relative;z-index:2;width:var(--zqs-mascot-size);max-width:100%;aspect-ratio:1;
        }
        .zqs-mascot-character[hidden] { display:none; }
        .zqs-mascot-character::before {
            content:var(--zqs-mascot-badge-text);position:absolute;z-index:2;left:48%;top:70.1%;
            width:16%;height:6%;transform:translate(-50%,-50%);border-radius:999px;
            display:grid;place-items:center;box-sizing:border-box;
            background:var(--zqs-mascot-badge-bg);color:var(--zqs-mascot-badge-ink);
            box-shadow:inset 0 0 0 1px #28371469;
            font:800 calc(var(--zqs-mascot-size) * .047)/1 system-ui;
        }
        .zqs-mascot-character img {
            position:absolute;inset:0;display:block;width:100%;height:100%;
        }
        .zqs-mascot-finished-body {
            z-index:1;clip-path:polygon(0 0,100% 0,var(--zqs-mascot-arm-cut),100% 100%,0 100%);
        }
        .zqs-mascot-arm {
            position:absolute;inset:0;z-index:3;transform-origin:var(--zqs-mascot-elbow);
        }
        .zqs-mascot-hand {
            clip-path:polygon(76% 36%,100% 36%,100% 61.6%,80% 62.3%,
                76.1% 61.1%,74% 59.4%,76% 56%);
        }
        /* Cover the fixed eyes so the eye layer can look around and blink. */
        .zqs-mascot-character:not(.zqs-mascot-reading)::after, .zqs-mascot-reading-head::after {
            content:"";position:absolute;inset:0;z-index:1;
            background:radial-gradient(ellipse 6.5% 7.9% at var(--zqs-mascot-left-eye),#1a120f 83%,transparent),
                radial-gradient(ellipse 6.5% 7.9% at var(--zqs-mascot-right-eye),#1a120f 83%,transparent);
        }
        .zqs-mascot-eyes {
            z-index:2;transform-origin:50% 41.5%;
            mask-image:radial-gradient(ellipse 5.6% 7% at var(--zqs-mascot-left-eye),#000 85%,transparent),
                radial-gradient(ellipse 5.6% 7% at var(--zqs-mascot-right-eye),#000 85%,transparent);
            translate:var(--zqs-mascot-gaze-x,0px) var(--zqs-mascot-gaze-y,0px);
            transition:translate .16s ease-out;animation:zqs-mascot-blink 3.2s ease-in-out infinite;
        }
        #zqs-completion-mascot .zqs-mascot-eyes { animation-delay:-1.35s; }
        .zqs-mascot-inspecting, .zqs-mascot-stage {
            --zqs-mascot-cycle:5.4s;
            --zqs-mascot-hop-cycle:var(--zqs-mascot-cycle);
            --zqs-mascot-hop-distance:calc(var(--zqs-mascot-size) * .068);
            --zqs-mascot-hop-height:calc(var(--zqs-mascot-size) * -.08);
        }
        .zqs-mascot-inspecting {
            --zqs-mascot-leg-cut:66% 100%,66% 82%,59.5% 82%,51.5% 84%,45.4% 84%,36% 82%,32.7% 84%,28.5% 100%,0 100%;
            --zqs-mascot-lens-left:54.65;
            --zqs-mascot-lens-top:23.98;
            --zqs-mascot-lens-width:22;
            --zqs-mascot-lens-rim:clamp(2px,calc(var(--zqs-mascot-size) * .018),3px);
            transform-origin:50% 98%;
            animation:zqs-mascot-hop var(--zqs-mascot-hop-cycle) ease-in-out infinite;
        }
        #zqs-floating-assistant .zqs-mascot-inspecting {
            --zqs-mascot-hop-height:calc(var(--zqs-mascot-size) * -.045);
            --zqs-mascot-hop-distance:calc(var(--zqs-mascot-size) * .05);
        }
        .zqs-mascot-stage:has(> .zqs-mascot-inspecting:not([hidden]))::after {
            animation:zqs-mascot-contact-shadow var(--zqs-mascot-hop-cycle) ease-in-out infinite;
        }
        .zqs-mascot-inspecting .zqs-mascot-arm {
            --zqs-mascot-turn-direction:1;
            animation:zqs-mascot-gesture var(--zqs-mascot-cycle) ease-in-out infinite;
        }
        .zqs-mascot-body {
            z-index:1;clip-path:polygon(0 0,100% 0,var(--zqs-mascot-arm-cut),100% 100%,var(--zqs-mascot-leg-cut));
        }
        .zqs-mascot-leg {
            animation:zqs-mascot-leg-spring var(--zqs-mascot-hop-cycle) ease-in-out infinite;
        }
        .zqs-mascot-left-leg {
            --zqs-mascot-leg-direction:1;
            --zqs-mascot-landing-right:-5px;
            --zqs-mascot-landing-left:0px;
            --zqs-mascot-sole:39% 98%;
            --zqs-mascot-hip:40.5% 82%;
            clip-path:polygon(35.5% 79%,47.6% 81%,47.6% 100%,28.5% 100%,32.7% 84%);
        }
        .zqs-mascot-right-leg {
            --zqs-mascot-leg-direction:-1;
            --zqs-mascot-landing-right:0px;
            --zqs-mascot-landing-left:-5px;
            --zqs-mascot-sole:56.8% 98%;
            --zqs-mascot-hip:55% 82%;
            clip-path:polygon(47.6% 81%,51.5% 80.6%,59.5% 79%,66% 79%,66% 100%,47.6% 100%);
        }
        /* The thumb and palm cover the end of the handle, with the other fingers behind it. */
        .zqs-mascot-grip {
            clip-path:polygon(76% 42%,79.3% 41.7%,81.4% 43.5%,82.6% 45.2%,
                86.8% 46%,88% 49.2%,84.5% 52.2%,77% 49.5%);
        }
        .zqs-mascot-lens {
            position:absolute;left:calc(var(--zqs-mascot-lens-left) * 1%);
            top:calc(var(--zqs-mascot-lens-top) * 1%);width:calc(var(--zqs-mascot-lens-width) * 1%);
            aspect-ratio:1;border-radius:50%;
            box-sizing:border-box;border:var(--zqs-mascot-lens-rim) solid #dc9a66;outline:1px solid #704027;
            background:#e9ffad26;box-shadow:inset 0 0 8px #f4ffc34a,0 2px 6px #0f141f55;
            animation:zqs-mascot-bring-lens var(--zqs-mascot-cycle) ease-in-out infinite;
        }
        .zqs-mascot-lens::before {
            content:"";position:absolute;inset:1px;z-index:1;border-radius:50%;
            background:linear-gradient(180deg,#efffc300 34%,#efffc355 49%,#efffc300 61%);
            background-size:100% 240%;animation:zqs-mascot-scan 1.1s ease-in-out infinite alternate;
        }
        .zqs-mascot-lens::after {
            content:"";position:absolute;left:89%;top:79%;width:24%;height:78%;
            box-sizing:border-box;border:1px solid #e8bc88;border-radius:3px 3px 5px 5px;
            transform:rotate(-60deg);transform-origin:top;
            background:linear-gradient(180deg,#d6975b 0 17%,#443024 17% 83%,#c88a50 83%);
            box-shadow:1px 2px 3px #130e0bb3;
        }
        .zqs-mascot-glass {
            position:absolute;inset:calc(-1 * var(--zqs-mascot-lens-rim));
            clip-path:circle(calc(50% - var(--zqs-mascot-lens-rim)));
        }
        /* Counter-rotate around the elbow to keep the magnified eye fixed under the moving lens. */
        .zqs-mascot-glass-scene {
            --zqs-mascot-turn-direction:-1;
            position:absolute;left:calc(-100% * var(--zqs-mascot-lens-left) / var(--zqs-mascot-lens-width));
            top:calc(-100% * var(--zqs-mascot-lens-top) / var(--zqs-mascot-lens-width));
            width:calc(100% * 100 / var(--zqs-mascot-lens-width));aspect-ratio:1;
            transform-origin:var(--zqs-mascot-elbow);
            animation:zqs-mascot-gesture var(--zqs-mascot-cycle) ease-in-out infinite;
        }
        .zqs-mascot-glass-scene::before {
            content:"";position:absolute;inset:0;
            background:radial-gradient(ellipse 6.7% 8.5% at var(--zqs-mascot-right-eye),#1a120f 83%,transparent);
            translate:var(--zqs-mascot-gaze-x,0px) var(--zqs-mascot-gaze-y,0px);
            transition:translate .16s ease-out;
        }
        .zqs-mascot-glass-eye {
            position:absolute;inset:0;transform-origin:var(--zqs-mascot-right-eye);
            translate:var(--zqs-mascot-gaze-x,0px) var(--zqs-mascot-gaze-y,0px);
            transition:translate .16s ease-out;animation:zqs-mascot-blink 3.2s ease-in-out infinite;
        }
        .zqs-mascot-enlarged-eye {
            transform-origin:var(--zqs-mascot-right-eye);
            transform:scale(1.16);
            mask-image:radial-gradient(ellipse 5.6% 7% at var(--zqs-mascot-right-eye),#000 85%,transparent);
        }
        .zqs-mascot-reading {
            --zqs-reading-cycle:4.8s;
            --zqs-paper-flight:180px;
            --zqs-mascot-gaze-y:calc(var(--zqs-mascot-size) * .024);
            --zqs-mascot-support-cut:28% 90%,29% 83%,32.6% 79%,32.6% 74.5%,26% 72%;
        }
        #zqs-floating-assistant .zqs-mascot-reading {
            --zqs-paper-flight:calc(var(--zqs-mascot-size) * .51);
        }
        .zqs-mascot-reading-body {
            z-index:1;clip-path:polygon(0 61.2%,100% 61.2%,100% 100%,0 100%,
                0 90%,var(--zqs-mascot-support-cut),0 72%);
        }
        .zqs-mascot-reading-head {
            position:absolute;z-index:2;inset:0;transform-origin:47% 61.2%;
            transform:translateY(.7%) rotate(-1.5deg) scale(1.015,.93);
            animation:zqs-mascot-read var(--zqs-reading-cycle) ease-in-out infinite;
        }
        .zqs-mascot-reading-face {
            z-index:1;clip-path:polygon(0 0,100% 0,100% 36%,76% 36%,76% 56%,74% 59.4%,76% 61.2%,0 61.2%);
        }
        .zqs-mascot-book-hold {
            position:absolute;z-index:3;inset:0;transform-origin:48% 74%;
            transform:rotate(-4deg);
            animation:zqs-mascot-book-tug var(--zqs-reading-cycle) ease-out infinite;
        }
        .zqs-mascot-support-hand {
            z-index:5;clip-path:polygon(0 90%,var(--zqs-mascot-support-cut),0 72%);
            transform-origin:28.8% 74.5%;transform:rotate(-43deg);
        }
        .zqs-mascot-reading .zqs-mascot-arm {
            z-index:6;transform:rotate(-125deg);
            animation:zqs-mascot-reading-hand var(--zqs-reading-cycle) ease-in-out infinite;
        }
        .zqs-mascot-book {
            position:absolute;z-index:4;left:24%;top:59%;width:50%;height:25%;
            filter:drop-shadow(0 2px 2px #24170d66);
        }
        /* From the front we see the hardback and page edges. The page turns behind the cover. */
        .zqs-mascot-book-cover {
            position:absolute;inset:0;z-index:2;
        }
        .zqs-mascot-book-cover::before, .zqs-mascot-book-cover::after {
            content:"";position:absolute;top:32%;width:50.5%;height:57%;
            border-radius:4% 5% 7% 4%;
            box-shadow:inset 0 0 0 1px #593625,inset 0 0 0 2px #cf986d80;
        }
        .zqs-mascot-book-cover::before {
            left:0;transform:skewY(14deg);
            background:linear-gradient(110deg,#9b6449,#794a35 77%,#482b20);
        }
        .zqs-mascot-book-cover::after {
            right:0;transform:skewY(-14deg);
            background:linear-gradient(105deg,#603c2b,#a6704e 24%,#8d583f 72%,#6b4230);
        }
        .zqs-mascot-book-page {
            position:absolute;top:19%;width:48%;height:23%;border-radius:11% 11% 0 0;
            background:repeating-linear-gradient(180deg,#f8e7bf 0 2px,#d8bb8d 2px 3px);
            box-shadow:inset 0 1px #fff3d4;
        }
        .zqs-mascot-book-left {
            left:2%;transform:skewY(13deg);
        }
        .zqs-mascot-book-right {
            right:2%;transform:skewY(-13deg);
        }
        .zqs-mascot-book-turn {
            right:3%;top:-12%;width:47%;height:52%;opacity:0;
            transform-origin:0 100%;
            background:linear-gradient(90deg,#c59f70,#f4e0b5 16%,#fff5dc 40%,#f2dcb2);
            animation:zqs-mascot-turn-page var(--zqs-reading-cycle) ease-in-out infinite;
        }
        .zqs-mascot-torn-page {
            position:absolute;z-index:5;left:55%;top:51%;width:17%;height:24%;opacity:0;
            background:linear-gradient(115deg,#c9ad84,#fff5db 36%,#edcea0);
            clip-path:polygon(0 2%,92% 0,100% 12%,96% 98%,9% 100%,11% 85%,0 79%,9% 62%,1% 56%,8% 44%,0 30%);
            animation:zqs-mascot-tear-sheet var(--zqs-reading-cycle) ease-in-out infinite;
        }
        .zqs-mascot-torn-page::after {
            content:"";position:absolute;inset:20% 14% 25%;border-radius:12%;
            background:repeating-linear-gradient(180deg,#9b765b8c 0 1px,transparent 1px 27%);
        }
        .zqs-mascot-paper-scraps {
            position:absolute;z-index:7;left:65%;top:53%;width:9%;height:10%;opacity:0;
            animation:zqs-mascot-scraps var(--zqs-reading-cycle) ease-out infinite;
        }
        .zqs-mascot-paper-scraps::before, .zqs-mascot-paper-scraps::after {
            content:"";position:absolute;width:37%;height:30%;background:#ffe9ba;
            clip-path:polygon(0 40%,100% 0,79% 100%);
        }
        .zqs-mascot-paper-scraps::after { right:0;bottom:0;transform:rotate(44deg); }
        .zqs-mascot-paper-ball {
            position:absolute;z-index:7;left:66%;top:42%;width:12%;aspect-ratio:1;opacity:0;
            background:conic-gradient(from 13deg at 49% 44%,#e0c397,#fff2d6 13%,#a68b6a 24%,
                #f8e1b8 31%,#f5e8cb 43%,#aa9072 49%,#efd4ab 61%,#ffeed0 69%,#af936e 79%,#f6dfb4 86%,#e0c397);
            clip-path:polygon(7% 25%,23% 18%,31% 4%,52% 12%,68% 3%,88% 21%,86% 38%,100% 54%,
                92% 77%,73% 80%,56% 98%,36% 89%,18% 92%,8% 73%,13% 56%,1% 43%);
            animation:zqs-mascot-toss-ball var(--zqs-reading-cycle) linear infinite;
        }
        @media (prefers-reduced-motion:reduce) {
            #zqs-overlay button { transition:none; }
            .zqs-mascot-character .zqs-mascot-eyes, .zqs-mascot-character::after,
            .zqs-mascot-reading-head::after { display:none; }
            .zqs-mascot-character:not(.zqs-mascot-reading) .zqs-mascot-arm, .zqs-mascot-leg { display:none; }
            .zqs-mascot-body, .zqs-mascot-finished-body { clip-path:none; }
            .zqs-mascot-inspecting, .zqs-mascot-stage:has(> .zqs-mascot-inspecting:not([hidden]))::after { animation:none; }
            .zqs-mascot-reading .zqs-mascot-arm, .zqs-mascot-reading-head, .zqs-mascot-book-hold, .zqs-mascot-book-turn,
            .zqs-mascot-torn-page, .zqs-mascot-paper-scraps, .zqs-mascot-paper-ball { animation:none; }
        }
        @media (max-width:700px) {
            #zqs-overlay { padding:0!important; }
            #zqs-shell {
                width:100%!important;max-width:100%!important;
                height:100vh!important;max-height:100vh!important;
            }
            #zqs-panel {
                width:100%!important;max-width:100%!important;
                height:100vh!important;max-height:100vh!important;border-radius:0!important;
            }
            #zqs-header { min-height:64px; }
        }
    `);
    style.id = "zqs-window-style";
    doc.documentElement.append(style);
}

function animateOpenButton(button) {
    button.classList.remove("zqs-button-press");
    void button.offsetWidth;
    button.classList.add("zqs-button-press");
}

function animateSearchWindow(overlay, shell, launchRect) {
    let win = overlay.ownerDocument.defaultView;
    let animationToken = (overlay.zqsAnimationToken || 0) + 1;
    overlay.zqsAnimationToken = animationToken;
    overlay.classList.remove("zqs-entering");
    void overlay.offsetWidth;
    overlay.classList.add("zqs-entering");
    let target = shell.getBoundingClientRect();
    let fromButton = launchRect?.width > 0 && launchRect?.height > 0 && target.width > 0;
    let scale = fromButton ? .16 : .86;
    let dx = fromButton
        ? launchRect.left + launchRect.width / 2 - (target.left + target.width / 2) : 0;
    let dy = fromButton
        ? launchRect.top + launchRect.height / 2 - (target.top + target.height / 2) : 0;
    shell.style.transition = "none";
    shell.style.transformOrigin = "center center";
    overlay.zqsLaunchTransform = `translate3d(${dx}px,${dy}px,0) scale(${scale})`;
    overlay.zqsLaunchOpacity = fromButton ? ".35" : "0";
    shell.style.transform = overlay.zqsLaunchTransform;
    shell.style.opacity = overlay.zqsLaunchOpacity;
    void shell.offsetWidth;
    let frame = win.requestAnimationFrame?.bind(win) || (callback => setTimeout(callback, 16));
    frame(() => frame(() => {
        if (overlay.zitatlotseClosing || overlay.zqsAnimationToken !== animationToken) return;
        shell.style.transition = "transform .48s cubic-bezier(.2,.85,.25,1),opacity .25s ease-out";
        shell.style.opacity = "1";
        shell.style.transform = "translate3d(0,0,0) scale(1)";
    }));
}

function dismissSearchWindow(doc, overlay, escapeHandler, shell = null, reverse = false) {
    if (overlay.zitatlotseClosing) return;
    overlay.zitatlotseClosing = true;
    overlay.zqsAnimationToken = (overlay.zqsAnimationToken || 0) + 1;
    lastPanelCloseAt = Date.now();
    doc.removeEventListener("keydown", escapeHandler, true);
    overlay.classList.remove("zqs-entering");
    if (reverse && shell && overlay.zqsLaunchTransform) {
        let currentOpacity = doc.defaultView?.getComputedStyle?.(overlay).opacity || "1";
        overlay.style.animation = "none";
        overlay.style.opacity = currentOpacity;
        void overlay.offsetWidth;
        overlay.style.transition = "opacity .48s ease-in";
        shell.style.transition = "transform .48s cubic-bezier(.75,0,.8,.15),opacity .25s ease-in";
        shell.style.transform = overlay.zqsLaunchTransform;
        shell.style.opacity = overlay.zqsLaunchOpacity || "0";
        overlay.style.opacity = "0";
        setTimeout(() => overlay.remove(), 490);
    } else {
        overlay.classList.add("zqs-leaving");
        setTimeout(() => overlay.remove(), 170);
    }
}

function makeProgress(parent) {
    let doc = parent.ownerDocument;
    if (!doc.getElementById("zqs-progress-style")) {
        let style = element(doc, "style", `
            @keyframes zqs-slide { from { transform:translateX(-120%); } to { transform:translateX(300%); } }
            @keyframes zqs-stripes { to { background-position:20px 0; } }
            @media (prefers-reduced-motion:reduce) {
                .zqs-progress-fill { animation:none!important; }
            }
            .zqs-progress-fill { background:repeating-linear-gradient(45deg,#5b36bf 0,#5b36bf 10px,#8061d1 10px,#8061d1 20px);
                background-size:28px 28px;animation:zqs-stripes .65s linear infinite;transition:width .25s ease; }
            .zqs-progress-indeterminate { width:35%!important;animation:zqs-slide 1.2s ease-in-out infinite,zqs-stripes .65s linear infinite; }
            .zqs-progress-static { animation:none;transition:none; }
        `);
        style.id = "zqs-progress-style";
        doc.documentElement.append(style);
    }
    let track = element(doc, "div");
    track.style.cssText = "display:none;width:100%;height:8px;margin:9px 0;border-radius:8px;overflow:hidden;background:#e8e1f5;";
    track.setAttribute("role", "progressbar");
    track.setAttribute("aria-label", ui("Fortschritt", "Progress"));
    let fill = element(doc, "div");
    fill.classList.add("zqs-progress-fill");
    fill.style.cssText = "height:100%;width:0%;border-radius:8px;";
    track.append(fill);
    parent.append(track);
    return {
        start(total) {
            track.style.display = "block";
            fill.classList.remove("zqs-progress-static");
            fill.classList.toggle("zqs-progress-indeterminate", !(total > 0));
            fill.style.width = total > 0 ? "0%" : "35%";
            if (total > 0) {
                track.setAttribute("aria-valuemin", "0");
                track.setAttribute("aria-valuemax", String(total));
                track.setAttribute("aria-valuenow", "0");
            } else {
                track.removeAttribute("aria-valuenow");
            }
        },
        update(done, total, animate = true) {
            if (!(total > 0)) return this.start();
            track.style.display = "block";
            fill.classList.remove("zqs-progress-indeterminate");
            fill.classList.toggle("zqs-progress-static", !animate);
            let percent = 100 * Math.min(done, total) / total;
            fill.style.width = (animate ? Math.round(percent) : percent) + "%";
            track.setAttribute("aria-valuemin", "0");
            track.setAttribute("aria-valuemax", String(total));
            track.setAttribute("aria-valuenow", String(Math.min(done, total)));
        },
        stop() {
            track.style.display = "none";
            fill.classList.remove("zqs-progress-indeterminate");
        },
    };
}

function openSearchWindow(libraryID = selectedLibraryID() || Zotero.Libraries.userLibraryID,
    tab = "chat", launchButton = null) {
    let onSessionChange;
    let win = Zotero.getMainWindow();
    let doc = win.document;
    let launchRect = launchButton?.getBoundingClientRect?.();
    ensureWindowStyles(doc);
    let overlay = doc.getElementById("zqs-overlay");
    if (overlay?.zitatlotseClosing) {
        if (launchButton) return;
        overlay.remove();
        overlay = null;
    }
    if (overlay?.zitatlotseSetLibrary && overlay?.zitatlotseShowTab) {
        if (launchButton && overlay.zitatlotseLaunchButton === launchButton) {
            overlay.zitatlotseClose();
            return;
        }
        overlay.zitatlotseSetLibrary(libraryID);
        overlay.zitatlotseRefreshSelection?.();
        overlay.zitatlotseShowTab(tab);
        return;
    }
    ensureLocalService().catch(error => Zotero.logError(error));
    if (overlay?.zitatlotseClose) overlay.zitatlotseClose();
    else overlay?.remove();
    const add = (parent, tag, label, css, id) => {
        let node = element(doc, tag, label);
        if (css) node.style.cssText = css;
        if (tag === "button") centerButton(node);
        if (id) node.id = id;
        parent.append(node);
        return node;
    };
    const buttonStyle = "appearance:none;-moz-appearance:none;display:inline-flex;align-items:center;justify-content:center;vertical-align:middle;box-sizing:border-box;min-height:38px;text-align:center;cursor:pointer;border:1px solid var(--zqs-border);border-radius:6px;padding:8px 12px;background:var(--zqs-button);color:var(--zqs-text);font:14px system-ui;line-height:1.25;";
    const primaryStyle = buttonStyle + "background:var(--zqs-primary);color:#fff;border:1px solid #ff65ad;font-weight:700;box-shadow:0 3px 12px #d20c7226;";
    const rowStyle = "display:flex;align-items:center;gap:9px;flex-wrap:wrap;margin:10px 0;";
    const cardStyle = "background:var(--zqs-card);border:1px solid var(--zqs-border);border-radius:9px;padding:16px;margin:12px 0;";
    const inputStyle = "display:block;box-sizing:border-box;width:100%;min-height:38px;padding:8px 10px;border:1px solid var(--zqs-border);border-radius:6px;background:var(--zqs-input);color:var(--zqs-text);font:14px system-ui;";
    const field = (parent, label, inputTag, id) => {
        add(parent, "label", label, "display:block;margin:14px 0 5px;font-weight:700;");
        return add(parent, inputTag, undefined, inputStyle, id);
    };
    const overlayPadding = "clamp(8px,2vw,20px)";
    const panelMaxHeight = "calc(100vh - 2 * " + overlayPadding + ")";
    overlay = add(doc.documentElement, "div", undefined,
        "position:fixed;inset:0;box-sizing:border-box;z-index:2147483647;background:#080e1dcc;backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;overflow:hidden;padding:" + overlayPadding + ";", "zqs-overlay");
    floatingAssistants.get(win)?.onMenuOpened();
    overlay.zitatlotseLaunchButton = launchButton;
    if (launchButton) overlay.style.pointerEvents = "none";
    let shell = add(overlay, "div", undefined,
        "position:relative;box-sizing:border-box;width:min(850px,100%);max-width:100%;max-height:" + panelMaxHeight + ";min-width:0;min-height:0;flex:none;pointer-events:auto;", "zqs-shell");
    let panel = add(shell, "div", undefined,
        "box-sizing:border-box;width:100%;max-height:" + panelMaxHeight + ";min-width:0;min-height:0;overflow:auto;scrollbar-gutter:stable;overscroll-behavior:contain;background:var(--zqs-bg);border-radius:10px;box-shadow:0 14px 50px #0006;font:14px system-ui;color:var(--zqs-text);", "zqs-panel");
    let header = add(panel, "div", undefined,
        "position:sticky;top:0;z-index:2;display:flex;min-width:0;align-items:center;justify-content:space-between;gap:12px;background:var(--zqs-header);color:var(--zqs-text);padding:16px clamp(10px,2vw,20px);", "zqs-header");
    let brand = add(header, "div", undefined,
        "display:flex;align-items:center;gap:11px;min-width:0;", "zqs-brand");
    let brandTile = add(brand, "span", undefined,
        "display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;width:42px;height:42px;flex:none;border:1px solid #ffffff40;border-radius:11px;background:#ffffff1f;box-shadow:0 2px 8px #32147b26;");
    let brandIcon = add(brandTile, "img", undefined, "display:block;width:34px;height:34px;", "zqs-brand-icon");
    brandIcon.setAttribute("src", (pluginRoot || "") + "search.svg");
    brandIcon.setAttribute("alt", "");
    brandIcon.setAttribute("aria-hidden", "true");
    add(brand, "strong", "Zitatlotse",
        "font:800 clamp(20px,3vw,25px)/1.1 system-ui;letter-spacing:.2px;min-width:0;overflow-wrap:anywhere;color:var(--zqs-text);text-shadow:0 1px 2px #27115b40;", "zqs-wordmark");
    let close = add(header, "button", undefined,
        "appearance:none;-moz-appearance:none;display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;flex:none;cursor:pointer;background:#1a2943;color:var(--zqs-text);border:1px solid #7289ad;border-radius:6px;width:46px;height:46px;min-width:46px;min-height:46px;padding:0;", "zqs-close");
    close.setAttribute("aria-label", ui("Schließen", "Close"));
    close.setAttribute("title", ui("Schließen", "Close"));
    let closeIcon = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    closeIcon.setAttribute("viewBox", "0 0 24 24");
    closeIcon.setAttribute("width", "18");
    closeIcon.setAttribute("height", "18");
    closeIcon.style.cssText = "display:block;flex:none;pointer-events:none;";
    for (let [x1, y1, x2, y2] of [[5, 5, 19, 19], [19, 5, 5, 19]]) {
        let line = doc.createElementNS("http://www.w3.org/2000/svg", "line");
        for (let [name, value] of Object.entries({x1, y1, x2, y2, stroke:"white", "stroke-width":"2.5", "stroke-linecap":"round"})) {
            line.setAttribute(name, String(value));
        }
        closeIcon.append(line);
    }
    close.append(closeIcon);
    const closePanel = () => {
        if (overlay.zitatlotseClosing) return;
        resetMascotGaze();
        activityResizeObserver?.disconnect();
        win.removeEventListener?.("resize", placeCompletionMascot);
        clearTimeout(embeddingTimer);
        win.clearTimeout(searchTimingTimer);
        searchSessionListeners.delete(onSessionChange);
        runtimeListeners.delete(onRuntimeChange);
        doc.removeEventListener("pointerdown", outsidePress, true);
        dismissSearchWindow(doc, overlay, escapeHandler, shell, true);
        floatingAssistants.get(win)?.onMenuClosed();
    };
    overlay.zitatlotseClose = closePanel;
    // Firefox renders HTML select choices in a native popup outside the shell.
    // Its events can be retargeted to the document/XUL popup. Never dismiss the
    // search window from those events, or from Escape used to dismiss a select.
    const nativePopupEvent = event => {
        const popupTags = new Set(["select", "option", "menupopup", "menuitem", "popup"]);
        const path = event.composedPath?.() || [];
        const nodes = [event.target, event.originalTarget, ...path];
        if (nodes.some(node => popupTags.has(node?.localName?.toLowerCase()))) return true;
        const focused = doc.activeElement;
        return focused?.localName?.toLowerCase() === "select" && shell.contains(focused);
    };
    const escapeHandler = event => {
        if (event.key === "Escape" && !event.defaultPrevented && !nativePopupEvent(event)) closePanel();
    };
    const closeOnFirstPress = event => {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        closePanel();
    };
    close.addEventListener("pointerdown", closeOnFirstPress, true);
    close.addEventListener("click", closeOnFirstPress, true);
    const outsidePress = event => {
        const path = event.composedPath?.() || [];
        if (event.defaultPrevented || (event.button !== undefined && event.button !== 0) ||
            nativePopupEvent(event) || shell.contains(event.target) || path.includes(shell) ||
            (launchButton && (event.target === launchButton || path.includes(launchButton)))) return;
        // A native popup may dispatch a click on the document after its change
        // handler/confirmation. Only an actual outside pointer press can close.
        if (!event.target || event.target === doc || event.target === doc.documentElement) return;
        const rect = shell.getBoundingClientRect();
        if (Number.isFinite(event.clientX) && Number.isFinite(event.clientY) &&
            event.clientX >= rect.left && event.clientX <= rect.left + rect.width &&
            event.clientY >= rect.top && event.clientY <= rect.top + rect.height) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        closePanel();
    };
    doc.addEventListener("pointerdown", outsidePress, true);
    doc.addEventListener("keydown", escapeHandler, true);
    let tabs = add(panel, "div", undefined, "display:flex;justify-content:center;align-items:center;flex-wrap:wrap;min-width:0;gap:7px;padding:12px clamp(10px,2vw,20px);border-bottom:1px solid var(--zqs-line);", "zqs-tabs");
    let chatTab = add(tabs, "button", ui("KI-Suche", "AI search"), buttonStyle, "zqs-chat-tab");
    let searchTab = add(tabs, "button", ui("Direkte Suche", "Direct search"), buttonStyle);
    let savedTab = add(tabs, "button", ui("Gespeicherte Zitate", "Saved quotes"), buttonStyle);
    let connectionsTab = add(tabs, "button", ui("Verbindungen", "Connections"), buttonStyle);
    let preferencesTab = add(tabs, "button", ui("Einstellungen", "Settings"), buttonStyle);
    let main = add(panel, "div", undefined, "box-sizing:border-box;min-width:0;padding:clamp(10px,2vw,20px);");
    let libraryRow = add(main, "div", undefined, "display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin:4px 0 14px;");
    let libraryLabel = add(libraryRow, "label", ui("Bibliothek für Suche und Verarbeitung:",
        "Library for search and processing:"), "font-weight:700;");
    let librarySelect = add(libraryRow, "select", undefined,
        "min-width:220px;max-width:100%;min-height:38px;padding:7px 10px;border:1px solid var(--zqs-border);border-radius:6px;background:var(--zqs-button);color:var(--zqs-text);font:14px system-ui;");
    for (let library of Zotero.Libraries.getAll()) {
        let option = add(librarySelect, "option", library.name);
        option.value = String(library.libraryID);
    }
    let collectionRow = add(main, "div", undefined, rowStyle);
    let collectionLabel = add(collectionRow, "label", ui("Sammlung für die Suche:", "Collection to search:"), "font-weight:700;");
    collectionLabel.setAttribute("for", "zqs-collection");
    let collectionSelect = add(collectionRow, "select", undefined, inputStyle + "width:auto;min-width:220px;max-width:100%;", "zqs-collection");
    add(collectionRow, "small", ui("Einschließlich Untersammlungen", "Including subcollections"), "color:var(--zqs-muted);");
    let languageRow = add(main, "div", undefined, rowStyle);
    let languageLabel = add(languageRow, "label", ui("Suchsprache", "Search language"), "font-weight:700;");
    languageLabel.setAttribute("for", "zqs-search-language");
    let searchLanguageChoice = add(languageRow, "select", undefined,
        inputStyle + "width:auto;min-width:220px;max-width:100%;", "zqs-search-language");
    searchLanguageChoice.disabled = true;
    let languageHint = add(main, "small", "", "display:block;margin:4px 0 12px;color:var(--zqs-muted);", "zqs-search-language-hint");
    let activeSearchLanguage = "auto";
    let availableSearchLanguages = {};
    let languageRequest = 0;
    let serviceState = add(main, "p", ui("Lokaler Suchdienst wird geprüft …", "Checking local search service…"),
        "padding:10px;border-radius:6px;background:var(--zqs-inset);white-space:normal;");
    let serviceProgress = makeProgress(main);
    function onRuntimeChange(state) {
        serviceState.textContent = runtimeMessage(state);
        if (["ready", "failed"].includes(state.phase)) serviceProgress.stop();
        else { serviceProgress.start(); serviceProgress.update(state.percent || 0, 100); }
        serviceState.style.background = state.phase === "failed" ? "var(--zqs-warning-bg)" : state.phase === "ready" ? "var(--zqs-success-bg)" : "var(--zqs-inset)";
    }
    runtimeListeners.add(onRuntimeChange);
    onRuntimeChange(runtimeState);
    let indexState = add(main, "p", ui("Indexstand wird geladen …", "Loading index status…"),
        "color:var(--zqs-muted);");
    let indexStatusProgress = makeProgress(main);
    let statusRow = add(main, "div", undefined, undefined, "zqs-status-row");
    let status = add(statusRow, "p", ui("Bereit", "Ready"),
        "padding:10px;padding-inline-end:var(--zqs-status-padding,10px);border-radius:6px;background:var(--zqs-inset);white-space:normal;margin:0;");
    let searchTiming = add(main, "p", "",
        "display:none;margin:5px 0 8px;padding:0 10px;color:var(--zqs-muted);font:12px/1.5 system-ui;font-variant-numeric:tabular-nums;",
        "zqs-search-timing");
    let searchTimingTimer;
    let searchVisual = add(main, "div", undefined, "display:none;padding:2px 10px 12px;pointer-events:none;", "zqs-search-visual");
    let mascotStage = add(searchVisual, "div");
    mascotStage.classList.add("zqs-mascot-stage");
    mascotStage.setAttribute("aria-hidden", "true");
    addMascotImage(mascotStage, "meadow", "search-meadow.webp");
    const showSearchMascot = addSearchMascots(mascotStage, "zqs-search-mascot");
    let mascot = showSearchMascot();
    let completionMascot = add(statusRow, "div", undefined, "display:none;", "zqs-completion-mascot");
    completionMascot.classList.add("zqs-mascot-stage");
    completionMascot.setAttribute("aria-hidden", "true");
    addMascotImage(completionMascot, "meadow", "search-meadow.webp");
    addWavingMascot(completionMascot);
    let searchProgress = makeProgress(searchVisual);
    let mascotPointer = null;
    let mascotGazeTimer = null;
    let reducedMotion = win.matchMedia?.("(prefers-reduced-motion: reduce)");
    const resetMascotGaze = () => {
        mascotPointer = null;
        if (mascotGazeTimer === null) return;
        win.clearTimeout(mascotGazeTimer);
        mascotGazeTimer = null;
        mascot.style.removeProperty("--zqs-mascot-gaze-x");
        mascot.style.removeProperty("--zqs-mascot-gaze-y");
    };
    const updateMascotGaze = () => {
        if (reducedMotion?.matches) {
            resetMascotGaze();
            return;
        }
        let {left, top, width, height} = mascot.getBoundingClientRect();
        let reading = mascot.classList.contains("zqs-mascot-reading");
        let dx = Math.max(-3, Math.min(3, (mascotPointer.x - left - width / 2) / 18));
        let dy = Math.max(-1, Math.min(1, (mascotPointer.y - top - height * .42) / 30));
        if (reading) dy += height * .024;
        mascot.style.setProperty("--zqs-mascot-gaze-x", dx.toFixed(2) + "px");
        mascot.style.setProperty("--zqs-mascot-gaze-y", dy.toFixed(2) + "px");
        // Keep tracking the pointer while the pose moves.
        mascotGazeTimer = win.setTimeout(updateMascotGaze, 80);
    };
    panel.addEventListener("pointermove", event => {
        if (event.pointerType !== "mouse" || !mascot || reducedMotion?.matches) return;
        mascotPointer = {x:event.clientX, y:event.clientY};
        if (mascotGazeTimer === null) updateMascotGaze();
    }, {passive:true});
    panel.addEventListener("pointerleave", resetMascotGaze);
    let chatPanel = add(main, "section");
    let chatCard = add(chatPanel, "div", undefined, cardStyle +
        "border:1px solid var(--zqs-cyan);border-radius:10px;box-shadow:0 0 0 3px #26d9ff0a,0 6px 24px #050d1e40;", "zqs-chat-card");
    add(chatCard, "strong", ui("Frage deine Bibliothek", "Ask your library"), "font-size:17px;");
    add(chatCard, "p", ui(
        "Beschreibe in eigenen Worten, wonach du suchst. Die KI sucht in den Sprachen deiner PDFs, prüft die Fundstellen und fasst passende Belege kurz zusammen.",
        "Describe what you need. AI searches in your PDFs’ languages, reviews passages and briefly summarizes relevant evidence."),
        "line-height:1.5;color:var(--zqs-muted);");
    let chatHistory = add(chatCard, "div", undefined,
        "display:flex;flex-direction:column;gap:10px;max-height:240px;overflow-y:auto;overflow-x:hidden;scrollbar-gutter:stable;box-sizing:border-box;padding-right:14px;margin:12px 0;", "zqs-chat-history");
    let chatInput = add(chatCard, "textarea", undefined,
        inputStyle + "min-height:80px;resize:vertical;line-height:1.5;", "zqs-chat-input");
    chatInput.setAttribute("aria-label", ui("Frage an die Bibliothek", "Question for your library"));
    chatInput.setAttribute("placeholder", ui("Zum Beispiel: Suche Belege für Overfitting in diesen Studien",
        "For example: Find evidence of overfitting in these studies"));
    let chatActions = add(chatCard, "div", undefined, rowStyle);
    let chatMode = add(chatActions, "select", undefined, inputStyle + "width:auto;max-width:100%;", "zqs-chat-mode");
    chatMode.setAttribute("aria-label", ui("Suchmodus", "Search mode"));
    for (let [value, label] of [["auto", ui("Automatisch", "Automatic")],
        ["chat", ui("KI-Suche", "AI search")], ["evidence", ui("Belege suchen", "Find evidence")]]) {
        let option = add(chatMode, "option", label);
        option.value = value;
    }
    let chatSend = add(chatActions, "button", ui("Frage senden", "Send question"), primaryStyle, "zqs-chat-send");
    let chatManage = add(chatActions, "button", ui("PDFs verarbeiten", "Process PDFs"), buttonStyle);
    let chatReset = add(chatActions, "button", ui("Chat zurücksetzen", "Reset chat"), buttonStyle, "zqs-chat-reset");
    let chatPlan = add(chatCard, "div", undefined, rowStyle + "display:none;", "zqs-chat-plan");
    let chatPlanText = add(chatPlan, "span", ui("ChatGPT-Abo wird verwendet", "Using ChatGPT plan"));
    let chatPlanUsage = add(chatPlan, "button", ui("Nutzung verwalten", "Manage usage"), buttonStyle);
    chatPlanUsage.addEventListener("click", () => Zotero.launchURL(CHATGPT_USAGE));
    add(chatCard, "small", ui("Der Verlauf bleibt bis zum Zurücksetzen oder Zotero-Neustart erhalten.",
        "History stays until you reset it or restart Zotero."), "display:block;color:var(--zqs-muted);");
    let activityPanel = add(chatPanel, "details", undefined, cardStyle + "display:none;", "zqs-ai-activity");
    let activitySummary = add(activityPanel, "summary", "", "cursor:pointer;font-weight:700;line-height:1.5;", "zqs-ai-activity-summary");
    let activityUsage = add(activityPanel, "p", "",
        "display:none;margin:8px 0 0;color:var(--zqs-muted);font-size:12px;line-height:1.45;", "zqs-ai-activity-usage");
    let activityList = add(activityPanel, "ol", undefined, "max-height:200px;overflow:auto;padding-left:24px;margin:12px 0 0;", "zqs-ai-activity-list");
    activityPanel.addEventListener("toggle", () => {
        getSearchSession(currentLibraryID, "chat").activityExpanded = activityPanel.open;
        placeCompletionMascot();
    });
    activityList.addEventListener("scroll", () => placeCompletionMascot(), {passive:true});
    let chatOverview = add(chatPanel, "div", undefined, cardStyle + "display:none;", "zqs-chat-relevance");
    let chatFilterRow = add(chatPanel, "label", undefined,
        "display:none;align-items:center;gap:9px;margin:16px 0 4px;cursor:pointer;", "zqs-chat-filter-row");
    let chatShowAll = add(chatFilterRow, "input", undefined,
        "appearance:auto;width:18px;height:18px;margin:0;accent-color:var(--zqs-cyan);cursor:pointer;", "zqs-chat-show-all");
    chatShowAll.setAttribute("type", "checkbox");
    add(chatFilterRow, "span", ui("Alle Treffer anzeigen", "Show all results"));
    let chatResults = add(chatPanel, "div", undefined, cardStyle, "zqs-chat-results");
    add(chatResults, "p", ui("Hier erscheinen passende Textstellen aus dieser Bibliothek.",
        "Matching passages from this library will appear here."), "margin:0;color:var(--zqs-muted);");
    let chatPagination = add(chatPanel, "nav", undefined, rowStyle + "justify-content:center;", "zqs-chat-pagination");
    chatPagination.setAttribute("aria-label", ui("Seiten der KI-Suchergebnisse", "AI search result pages"));
    let searchPanel = add(main, "section");
    let searchCard = add(searchPanel, "div", undefined, cardStyle);
    let selectedItemLabel = add(searchCard, "p", "", "margin:0 0 10px;color:var(--zqs-muted);");
    let actions = add(searchCard, "div", undefined, rowStyle);
    let single = add(actions, "button", ui("Diesen Eintrag verarbeiten", "Process this item"),
        primaryStyle + "min-height:44px;font-size:15px;");
    let scan = add(actions, "button", ui("Alle neuen/geänderten PDFs verarbeiten",
        "Process all new/changed PDFs"), buttonStyle);
    let health = add(actions, "button", ui("Suchdienst prüfen", "Check service"), buttonStyle);
    let processingProgress = makeProgress(searchCard);
    let searchRow = add(searchCard, "div", undefined, rowStyle);
    let query = add(searchRow, "input", undefined, inputStyle + "flex:1;min-width:180px;", "zqs-search-input");
    query.setAttribute("type", "search");
    query.setAttribute("placeholder", ui("Thema oder Suchfrage", "Topic or search question"));
    let search = add(searchRow, "button", ui("Suchen", "Search"), primaryStyle, "zqs-search-send");
    let searchReset = add(searchRow, "button", ui("Suche zurücksetzen", "Reset search"), buttonStyle, "zqs-search-reset");
    let directOverview = add(searchPanel, "div", undefined, cardStyle + "display:none;", "zqs-direct-relevance");
    let results = add(searchPanel, "div", undefined, cardStyle, "zqs-search-results");
    add(results, "p", ui("Hier erscheinen gefundene Zitate aus der ausgewählten Bibliothek.",
        "Quotes from the selected library will appear here."), "margin:0;color:var(--zqs-muted);");
    let searchPagination = add(searchPanel, "nav", undefined, rowStyle + "justify-content:center;", "zqs-search-pagination");
    searchPagination.setAttribute("aria-label", ui("Seiten der Suchergebnisse", "Search result pages"));
    let savedPanel = add(main, "section");
    let savedCard = add(savedPanel, "div", undefined, cardStyle);
    add(savedCard, "strong", ui("Gespeicherte Zitate", "Saved quotes"), "font-size:17px;");
    let savedSearch = add(savedCard, "input", undefined, inputStyle + "margin:12px 0;");
    savedSearch.setAttribute("type", "search");
    savedSearch.setAttribute("placeholder", ui("Zitate, Titel und Notizen durchsuchen", "Search quotes, titles and notes"));
    let savedProgress = makeProgress(savedCard);
    let savedResults = add(savedPanel, "div", undefined, cardStyle);
    let settingsPanel = add(main, "section");
    let connectionsCard = add(settingsPanel, "div", undefined, cardStyle);
    add(connectionsCard, "strong", ui("Hinterlegte Verbindungen", "Saved connections"), "font-size:17px;");
    let connectionList = add(connectionsCard, "ul", undefined,
        "list-style:none;padding:0;margin:6px 0 0;", "zqs-connection-list");
    connectionList.setAttribute("role", "list");
    let settingsCard = add(settingsPanel, "div", undefined, cardStyle);
    let provider = field(settingsCard, ui("Anbieter für die Auswahl der Fundstellen",
        "Provider for selecting passages"), "select", "zqs-provider");
    for (let [value, label] of [["none", ui("Kein LLM – lokale Suche", "No LLM – local search")],
        ["openai", ui("OpenAI (API-Schlüssel)", "OpenAI (API key)")],
        ["chatgpt", ui("ChatGPT-Abo", "ChatGPT plan")], ["anthropic", "Anthropic"], ["deepseek", "DeepSeek"],
        ["ollama", ui("Ollama (lokal)", "Ollama (local)")]]) {
        let option = add(provider, "option", label);
        option.value = value;
    }
    let chatGPTBox = add(settingsCard, "div", undefined, "display:none;", "zqs-chatgpt-connection");
    add(chatGPTBox, "p", ui("Nutze das Kontingent eines berechtigten ChatGPT-Abos für KI-Anfragen in Zitatlotse.",
        "Use the allowance of an eligible ChatGPT plan for AI requests in Zitatlotse."),
        "margin:8px 0;color:var(--zqs-muted);");
    let chatGPTChoice = field(chatGPTBox, ui("ChatGPT-Konto", "ChatGPT account"), "select", "zqs-chatgpt-account");
    chatGPTChoice.setAttribute("aria-label", ui("ChatGPT-Konto", "ChatGPT account"));
    let chatGPTButtons = add(chatGPTBox, "div", undefined, rowStyle);
    let chatGPTSignIn = add(chatGPTButtons, "button", ui("Mit ChatGPT fortfahren", "Continue with ChatGPT"),
        buttonStyle + "background:#101010;color:#fff;", "zqs-chatgpt-sign-in");
    let chatGPTDisconnect = add(chatGPTButtons, "button", ui("Abmelden", "Sign out"),
        buttonStyle, "zqs-chatgpt-disconnect");
    let chatGPTManage = add(chatGPTButtons, "button", ui("Nutzung verwalten", "Manage usage"), buttonStyle);
    chatGPTManage.addEventListener("click", () => Zotero.launchURL(CHATGPT_USAGE));
    let chatGPTStatus = add(chatGPTBox, "small", "", "display:block;color:var(--zqs-muted);", "zqs-chatgpt-status");
    chatGPTStatus.setAttribute("role", "status");
    let chatGPTWelcome = add(chatGPTBox, "div", undefined, "display:none;padding:10px;background:var(--zqs-inset);border-radius:8px;");
    add(chatGPTWelcome, "p", ui("Berechtigte KI-Anfragen können dein ChatGPT-Kontingent nutzen. Deine Limits kannst du in den ChatGPT-Einstellungen verwalten.",
        "Eligible AI requests can use your ChatGPT allowance. Manage your limits in ChatGPT settings."), "margin:0 0 8px;");
    add(chatGPTWelcome, "button", ui("Verstanden", "Got it"), buttonStyle).addEventListener("click",
        () => { chatGPTWelcome.style.display = "none"; });
    let chatGPTProgress = makeProgress(chatGPTBox);
    let chatGPTConnection = {active:"", accounts:[]};
    let chatGPTAccountRevision = 0;
    let chatGPTSignInBusy = false;
    let model = field(settingsCard, ui("Modell", "Model"), "input", "zqs-llm-model");
    model.setAttribute("autocomplete", "off");
    let modelChoices = field(settingsCard, ui("Modell auswählen", "Choose a model"), "select", "zqs-llm-model-options");
    let modelInfo = add(settingsCard, "small", "", "display:block;margin-top:5px;color:var(--zqs-muted);", "zqs-llm-model-info");
    let refreshModels = add(settingsCard, "button", ui("Modellliste aktualisieren", "Refresh model list"),
        buttonStyle + "margin-top:8px;", "zqs-model-refresh");
    let modelProgress = makeProgress(settingsCard);
    let keyBox = add(settingsCard, "div");
    let apiKey = field(keyBox, ui("API-Schlüssel", "API key"), "input", "zqs-api-key");
    apiKey.setAttribute("type", "password");
    apiKey.setAttribute("autocomplete", "off");
    let keyState = add(keyBox, "small", "", "color:var(--zqs-muted);", "zqs-key-state");
    let ollamaBox = add(settingsCard, "div");
    let ollamaURL = field(ollamaBox, ui("Lokale Ollama-Adresse", "Local Ollama address"), "input");
    ollamaURL.value = "http://127.0.0.1:11434";
    add(ollamaBox, "small", ui("Ollama muss laufen und das Modell installiert sein.",
        "Ollama must be running and the model installed."), "color:var(--zqs-muted);");
    let settingsActions = add(settingsCard, "div", undefined, rowStyle);
    let save = add(settingsActions, "button", ui("Verbindung speichern", "Save connection"), primaryStyle, "zqs-save-connection");
    let test = add(settingsActions, "button", ui("Verbindung testen", "Test connection"), buttonStyle);
    let settingsProgress = makeProgress(settingsCard);
    let connectionDetails = {api_keys:{}, ollama:null};
    let savedProvider = "none";
    add(settingsCard, "small", ui(
        "Bei einer Cloud-Suche erhält der gewählte Anbieter die Frage und ausgewählte Fundstellen. Die Belegsuche sendet die zu prüfenden Stellen in Paketen. Planung, Auswertung und weitere Suchrunden verursachen API-Anfragen. Ein Verbindungstest kann eine kleine Anfrage abrechnen.",
        "Cloud search sends the question and selected passages to the provider. Evidence search sends passages for review in batches. Planning, review and follow-up searches use API requests. A connection test may incur a small charge."),
        "color:var(--zqs-muted);");
    let preferencesPanel = add(main, "section");
    let preferencesCard = add(preferencesPanel, "div", undefined, cardStyle);
    add(preferencesCard, "strong", ui("Zitate exportieren", "Export quotations"), "font-size:17px;");
    let citationStyle = field(preferencesCard, ui("Zitierstil", "Citation style"), "select");
    let simpleOption = add(citationStyle, "option", ui("Einfacher Kurzbeleg (Autor, Jahr, Seite)",
        "Simple citation (author, year, page)"));
    simpleOption.value = "simple";
    try {
        for (let style of Zotero.Styles.getVisible()) {
            let option = add(citationStyle, "option", style.title);
            option.value = style.styleID;
        }
    } catch (error) { Zotero.logError(error); }
    let savedCitationStyle = Zotero.Prefs.get("extensions.zitatlotse.citationStyle", true) || "simple";
    citationStyle.value = Array.from(citationStyle.options).some(option => option.value === savedCitationStyle)
        ? savedCitationStyle : "simple";
    add(preferencesCard, "p", ui(
        "Beim Kopieren wird die Originaltextstelle mit einem Kurzbeleg im ausgewählten Zotero-Stil ausgegeben. Die PDF-Seite wird als Seitenangabe übernommen.",
        "Copying includes the original passage and a citation in the selected Zotero style. The PDF page is used as the page locator."),
        "line-height:1.5;color:var(--zqs-muted);");
    let speedCard = add(preferencesPanel, "div", undefined, cardStyle);
    add(speedCard, "strong", ui("Suchgeschwindigkeit", "Search speed"), "font-size:17px;");
    let searchModeChoice = field(speedCard, ui("Suchmodus", "Search mode"), "select", "zqs-search-mode");
    for (let [value, label] of [["thorough", ui("Normaler Modus", "Normal mode")],
        ["fast", ui("Schneller Modus", "Fast mode")]]) {
        let option = add(searchModeChoice, "option", label); option.value = value;
    }
    let activeSearchMode = "thorough";
    searchModeChoice.value = activeSearchMode;
    searchModeChoice.disabled = true;
    add(speedCard, "p", ui(
        "Im normalen Modus werden mögliche Treffer zusätzlich mit BERTScore geprüft. Der schnelle Modus verzichtet auf diese Prüfung. Die Ergebnisse können dadurch weniger genau sein und mehr unpassende Treffer enthalten.",
        "Normal mode additionally checks potential matches with BERTScore. Fast mode skips this check. Results may therefore be less accurate and include more irrelevant matches."),
        "padding:12px;border:1px solid var(--zqs-warning-border);border-radius:8px;background:var(--zqs-warning-bg);line-height:1.5;", "zqs-search-mode-hint");
    add(speedCard, "small", ui(
        "Gilt für neue direkte Suchen, KI-Suchen und Belegsuchen. KI-Auswertung und mehrstufige Suche bleiben verfügbar. Die Auswahl wird automatisch gespeichert; eine Neuberechnung der Datenbank ist nicht erforderlich.",
        "Applies to new direct, AI and evidence searches. AI review and multi-step search remain available. The choice saves automatically; rebuilding the database is not required."),
        "display:block;line-height:1.5;color:var(--zqs-muted);");
    let searchModeProgress = makeProgress(speedCard);
    let optimizedLabel = add(speedCard, "label", undefined, rowStyle + "margin-top:14px;cursor:pointer;");
    let optimizedChoice = add(optimizedLabel, "input", undefined,
        "appearance:auto;width:18px;height:18px;margin:0;accent-color:var(--zqs-cyan);", "zqs-latency-optimized");
    optimizedChoice.setAttribute("type", "checkbox");
    optimizedChoice.disabled = true;
    add(optimizedLabel, "span", ui("Beschleunigung testen", "Try search acceleration"));
    add(speedCard, "p", ui(
        "Zeigt erste Treffer nach höchstens 40 Kandidaten im normalen Modus. Weitere Kandidaten können Sie danach prüfen lassen. Die KI-Suche startet mit Planung und Antwort und sucht bei fehlenden Belegen weiter (höchstens 5 KI-Aufrufe).",
        "Shows initial results after at most 40 candidates in normal mode. You can then check remaining candidates. AI search starts with planning and an answer and searches again if evidence is missing (at most 5 AI calls)."),
        "line-height:1.5;color:var(--zqs-muted);", "zqs-latency-hint");
    let optimizedProgress = makeProgress(speedCard);
    let evidenceCard = add(preferencesPanel, "div", undefined, cardStyle);
    add(evidenceCard, "strong", ui("Belegsuche", "Evidence search"), "font-size:17px;");
    const evidenceNumbers = [
        {key:"evidence_batch_size", id:"zqs-evidence-batch-size", min:0, max:Number.MAX_SAFE_INTEGER, savedValue:16,
            label:ui("Fundstellen pro KI-Anfrage", "Passages per AI request"),
            hint:ui("Standard sind bis zu 16 Fundstellen je Anfrage. Bei 0 wählt Zitatlotse automatisch bis zu 16 für DeepSeek, 32 für OpenAI und Anthropic sowie 8 für Ollama. Lange Texte können kleinere Pakete erfordern.",
                "The default is up to 16 passages per request. With 0, Zitatlotse automatically uses up to 16 for DeepSeek, 32 for OpenAI and Anthropic, and 8 for Ollama. Long passages may require smaller batches."),
            invalid:ui("Bitte eine ganze Zahl ab 0 eingeben.", "Enter a whole number of 0 or greater.")},
        {key:"evidence_deepseek_concurrency", id:"zqs-evidence-deepseek-concurrency", min:1, max:128, savedValue:32,
            label:ui("Gleichzeitige DeepSeek-Anfragen", "Concurrent DeepSeek requests"),
            hint:ui("1 bis 128 gleichzeitige Anfragen für die Belegprüfung mit DeepSeek. Standard sind 32.",
                "1 to 128 concurrent requests for DeepSeek evidence review. The default is 32."),
            invalid:ui("Bitte eine ganze Zahl von 1 bis 128 eingeben.", "Enter a whole number from 1 to 128.")},
        {key:"evidence_deepseek_burst_size", id:"zqs-evidence-deepseek-burst-size", min:1, max:128, savedValue:16,
            label:ui("DeepSeek-Anfragen bis zur nächsten Pause", "DeepSeek requests before the next pause"),
            hint:ui("Standardmäßig wartet Zitatlotse nach jeweils 16 neu gestarteten Anfragen. Laufende Anfragen werden weiter bearbeitet.",
                "By default, Zitatlotse pauses after starting 16 requests. Requests already in flight continue."),
            invalid:ui("Bitte eine ganze Zahl von 1 bis 128 eingeben.", "Enter a whole number from 1 to 128.")},
        {key:"evidence_deepseek_pause", id:"zqs-evidence-deepseek-pause", min:0, max:30, savedValue:1,
            label:ui("Pause zwischen DeepSeek-Anfrageblöcken (Sekunden)", "Pause between DeepSeek request groups (seconds)"),
            hint:ui("Standard ist 1 Sekunde. 0 schaltet die festen Pausen ab. Bei einem Anfragelimit wartet Zitatlotse automatisch.",
                "The default is 1 second. Set 0 to disable scheduled pauses. Zitatlotse backs off automatically after a rate limit."),
            invalid:ui("Bitte eine ganze Zahl von 0 bis 30 eingeben.", "Enter a whole number from 0 to 30.")},
    ];
    const validEvidenceNumber = (setting, value) =>
        Number.isSafeInteger(value) && value >= setting.min && value <= setting.max;
    for (let setting of evidenceNumbers) {
        let input = setting.input = field(evidenceCard, setting.label, "input", setting.id);
        input.setAttribute("aria-label", setting.label);
        input.setAttribute("type", "number");
        input.setAttribute("min", String(setting.min));
        input.setAttribute("max", String(setting.max));
        input.setAttribute("step", "1");
        input.value = String(setting.savedValue);
        input.disabled = true;
        add(evidenceCard, "small", setting.hint, "display:block;color:var(--zqs-muted);line-height:1.5;");
    }
    let evidenceProgress = makeProgress(evidenceCard);
    let agentCard = add(preferencesPanel, "div", undefined, cardStyle);
    add(agentCard, "strong", ui("Mehrstufige KI-Suche", "Multi-step AI search"), "font-size:17px;");
    let agentLabel = add(agentCard, "label", undefined, rowStyle + "cursor:pointer;");
    let agentEnabled = add(agentLabel, "input", undefined,
        "appearance:auto;width:18px;height:18px;margin:0;accent-color:var(--zqs-cyan);", "zqs-agent-enabled");
    agentEnabled.setAttribute("type", "checkbox");
    add(agentLabel, "span", ui("Mehrstufige Suche erlauben (Agentic Calls)", "Allow multi-step search (agentic calls)"));
    let agentSteps = field(agentCard, ui("Maximale Suchschritte pro Frage", "Maximum search steps per question"), "select", "zqs-agent-steps");
    for (let count = 1; count <= 6; count++) {
        let option = add(agentSteps, "option", String(count));
        option.value = String(count);
    }
    let saveAgentSettings = add(agentCard, "button", ui("Sucheinstellungen speichern", "Save search settings"),
        primaryStyle + "margin-top:12px;", "zqs-agent-save");
    let agentSettingsProgress = makeProgress(agentCard);
    add(agentCard, "p", ui(
        "Die KI prüft die ersten Fundstellen und sucht nur weiter, wenn ein wichtiger Beleg fehlt. Standardmäßig sind bis zu 3 Suchschritte erlaubt. Die Suche bleibt in der gewählten Bibliothek. Unterstützt das Modell keine Funktionsaufrufe, wird die normale KI-Suche verwendet. Zusätzliche Schritte können länger dauern und bei Cloud-Anbietern mehr kosten.",
        "AI reviews the first passages and searches again only when essential evidence is missing. The default limit is 3 search steps. Search stays in the selected library. If the model cannot use function calls, standard AI search is used. Additional steps can take longer and cost more with cloud providers."),
        "line-height:1.5;color:var(--zqs-muted);");
    agentEnabled.disabled = agentSteps.disabled = saveAgentSettings.disabled = true;
    let activityCard = add(preferencesPanel, "div", undefined, cardStyle);
    let activitySettingLabel = add(activityCard, "label", undefined, rowStyle + "cursor:pointer;");
    let activityEnabled = add(activitySettingLabel, "input", undefined,
        "appearance:auto;width:18px;height:18px;margin:0;accent-color:var(--zqs-cyan);", "zqs-show-ai-activity");
    activityEnabled.setAttribute("type", "checkbox");
    activityEnabled.checked = showAIActivity;
    activityEnabled.disabled = true;
    add(activitySettingLabel, "span", ui("KI-Ablauf anzeigen", "Show AI activity"));
    add(activityCard, "p", ui("Zeigt während der KI- und Belegsuche Suchanfragen, Tool-Aufrufe, erhaltene Ergebnisse und die Auswertung. Änderungen werden sofort gespeichert.",
        "Shows queries, tool calls, received results and review progress during AI and evidence searches. Changes are saved immediately."), "line-height:1.5;color:var(--zqs-muted);");
    let timingCard = add(preferencesPanel, "div", undefined, cardStyle);
    add(timingCard, "strong", ui("Zeitanzeigen", "Timing displays"), "font-size:17px;");
    for (let [pref, id, label] of [
        [SEARCH_TIME_PREF, "zqs-show-search-time", ui("Suchzeit anzeigen", "Show search time")],
        [RAG_TIME_PREF, "zqs-show-rag-time", ui("Durchschnittliche RAG-Antwortzeit anzeigen", "Show average RAG response time")],
        [API_TIME_PREF, "zqs-show-api-time", ui("Durchschnittliche API-Antwortzeit anzeigen", "Show average API response time")],
    ]) {
        let row = add(timingCard, "label", undefined, rowStyle + "cursor:pointer;");
        let checkbox = add(row, "input", undefined,
            "appearance:auto;width:18px;height:18px;margin:0;accent-color:var(--zqs-cyan);", id);
        checkbox.setAttribute("type", "checkbox");
        checkbox.checked = Zotero.Prefs.get(pref, true) !== false;
        add(row, "span", label);
        checkbox.addEventListener("change", () => Zotero.Prefs.set(pref, checkbox.checked, true));
    }
    add(timingCard, "p", ui(
        "Die Suchzeit läuft vom Absenden bis zum Ergebnis. Die RAG-Antwortzeit misst die erste Antwort des lokalen Suchdienstes je Anfrage. Die API-Antwortzeit mittelt die Dauer vollständig empfangener Antworten von Cloud-Modellen, auch wenn Anfragen parallel laufen.",
        "Search time runs from submission to the result. RAG response time measures the local search service’s first response per query. API response time averages fully received responses from cloud models, including concurrent requests."),
        "margin-bottom:0;line-height:1.5;color:var(--zqs-muted);");
    let mascotCard = add(preferencesPanel, "div", undefined, cardStyle);
    let mascotLabel = add(mascotCard, "label", undefined, rowStyle + "cursor:pointer;");
    let showSidebarAssistant = add(mascotLabel, "input", undefined,
        "appearance:auto;width:18px;height:18px;margin:0;accent-color:var(--zqs-cyan);", "zqs-sidebar-assistant-enabled");
    showSidebarAssistant.setAttribute("type", "checkbox");
    showSidebarAssistant.checked = Zotero.Prefs.get(ASSISTANT_VISIBILITY_PREF, true) !== false;
    add(mascotLabel, "span", ui("Roboter im Zotero-Fenster anzeigen", "Show robot in the Zotero window"));
    showSidebarAssistant.addEventListener("change", () => {
        Zotero.Prefs.set(ASSISTANT_VISIBILITY_PREF, showSidebarAssistant.checked, true);
        for (let assistant of floatingAssistants.values()) assistant.updateVisibility();
    });
    let embeddingCard = add(preferencesPanel, "div", undefined, cardStyle);
    add(embeddingCard, "strong", ui("Lokales Embedding-Modell", "Local embedding model"), "font-size:17px;");
    let embeddingChoice = field(embeddingCard, ui("Modell für Dokumente und Suchanfragen", "Model for documents and queries"), "select", "zqs-embedding-model");
    add(embeddingCard, "p", ui("Wähle ein Embedding-Modell, das alle Sprachen der durchsuchten Dokumente unterstützt. Bei Fragen in einer anderen Sprache muss das Modell sprachübergreifende Suche unterstützen oder die Suchanfrage übersetzt werden. Eine übersetzte Frage ersetzt keine fehlende Unterstützung der Dokumentsprache.",
        "Choose an embedding model that supports all languages of the documents you search. For questions in another language, use a cross-language model or translate the query. Translating the question does not replace support for the document language."),
        "padding:12px;border:1px solid var(--zqs-line);border-radius:8px;background:var(--zqs-inset);line-height:1.5;font-size:13px;",
        "zqs-embedding-language-hint");
    let embeddingDescription = add(embeddingCard, "p", "", "color:var(--zqs-muted);line-height:1.5;", "zqs-embedding-description");
    let embeddingDetails = add(embeddingCard, "button", ui("Modelldetails auf Hugging Face", "Model details on Hugging Face"), buttonStyle, "zqs-embedding-details");
    embeddingDetails.disabled = true;
    let customEdit = add(embeddingCard, "button", ui("Eingabeprofil bearbeiten", "Edit input profile"), buttonStyle + "margin-left:6px;display:none;", "zqs-custom-edit");
    let embeddingStatus = add(embeddingCard, "p", ui("Modelle werden geladen …", "Loading models…"), "line-height:1.5;", "zqs-embedding-status");
    let embeddingProgress = makeProgress(embeddingCard);
    let embeddingRetry = add(embeddingCard, "button", ui("Neuberechnung erneut starten", "Retry rebuilding"), buttonStyle, "zqs-embedding-retry");
    embeddingRetry.style.display = "none";
    add(embeddingCard, "small", ui(
        "Ein Wechsel berechnet alle gespeicherten Text-Chunks und Themenvektoren in allen Bibliotheken neu. Gespeicherte Zitate bleiben erhalten. Das Modell wird bei Bedarf heruntergeladen.",
        "Switching recalculates all stored chunks and topic vectors in every library. Saved quotes are preserved. The model is downloaded if needed."), "color:var(--zqs-muted);line-height:1.5;");
    embeddingChoice.disabled = true;
    let customEmbedding = add(embeddingCard, "details", undefined, "margin-top:16px;padding:14px;border:1px solid var(--zqs-line);border-radius:8px;background:var(--zqs-input);", "zqs-custom-embedding");
    add(customEmbedding, "summary", ui("Eigenes Hugging-Face-Modell hinzufügen", "Add a custom Hugging Face model"), "cursor:pointer;font-weight:700;");
    add(customEmbedding, "p", ui("Gib die Modell-ID oder den Link zur Modellseite ein. Unterstützt werden lokale, mit SentenceTransformers kompatible Text-Embedding-Modelle. Frage- und Dokumentprofil müssen zur Modellbeschreibung passen.",
        "Enter the model ID or its model-page link. Local text embedding models compatible with SentenceTransformers are supported. Query and document formats must match the model card."), "font-size:13px;line-height:1.5;color:var(--zqs-muted);");
    add(customEmbedding, "small", ui("Klassifikationsmodelle wie FinBERT eignen sich nicht für diese Suche und werden abgelehnt. Für deutsche Fragen zu englischen Papers ein mehrsprachiges Embedding-Modell verwenden.",
        "Classification models such as FinBERT are unsuitable for this search and are rejected. Use a multilingual embedding model for questions and papers in different languages."),
        "display:block;margin-bottom:10px;color:var(--zqs-muted);line-height:1.5;");
    let customRepo = field(customEmbedding, ui("Hugging-Face-Modell", "Hugging Face model"), "input", "zqs-custom-repo");
    customRepo.setAttribute("placeholder", "sentence-transformers/all-MiniLM-L12-v2");
    let customProfile = field(customEmbedding, ui("Eingabeprofil", "Input profile"), "select", "zqs-custom-profile");
    for (let [value, label] of [["auto", ui("Automatisch – Frage-/Dokument-Prompts aus dem Modell", "Automatic – model's query/document prompts")],
        ["plain", ui("Ohne Präfix – z. B. MiniLM, BGE M3", "No prefix – e.g. MiniLM, BGE M3")],
        ["e5", ui("E5 – query: / passage:", "E5 – query: / passage:")],
        ["bge", ui("BGE Englisch – Suchanweisung für Fragen", "BGE English – retrieval instruction for queries")],
        ["qwen", ui("Qwen Embedding – Instruct / Query", "Qwen Embedding – Instruct / Query")],
        ["custom", ui("Eigene Frage-/Dokument-Präfixe", "Custom query/document prefixes")]]) {
        let option = add(customProfile, "option", label); option.value = value;
    }
    customProfile.value = "auto";
    let customPrefixes = add(customEmbedding, "div", undefined, "display:none;");
    let customQueryPrefix = field(customPrefixes, ui("Frage-Präfix (inkl. Leerzeichen/Zeilenumbrüchen)", "Query prefix (including spaces/newlines)"), "textarea", "zqs-custom-query-prefix");
    let customPassagePrefix = field(customPrefixes, ui("Dokument-Präfix", "Document prefix"), "textarea", "zqs-custom-passage-prefix");
    customProfile.addEventListener("change", () => { customPrefixes.style.display = customProfile.value === "custom" ? "block" : "none"; });
    let customRevision = field(customEmbedding, ui("Modellversion (optional: Branch oder Commit)", "Model revision (optional: branch or commit)"), "input", "zqs-custom-revision");
    let customBatch = field(customEmbedding, ui("Texte pro Verarbeitungsschritt (1–64)", "Texts per processing batch (1–64)"), "input", "zqs-custom-batch");
    customBatch.setAttribute("type", "number"); customBatch.setAttribute("min", "1"); customBatch.setAttribute("max", "64"); customBatch.value = "8";
    let customLoad = add(customEmbedding, "button", ui("Modell laden und verwenden", "Load and use model"), primaryStyle + "margin-top:12px;", "zqs-custom-load");
    add(customEmbedding, "small", ui("Das Modell wird einmal heruntergeladen und danach lokal genutzt. Eigener Python-Code aus Modell-Repositories wird nicht ausgeführt. Große Modelle benötigen entsprechend RAM/VRAM.",
        "The model downloads once and then runs locally. Custom Python code from model repositories is not executed. Large models require sufficient RAM/VRAM."), "display:block;margin-top:10px;line-height:1.5;color:var(--zqs-muted);");
    let embeddingModels = [], activeEmbedding = "", embeddingTimer;
    let currentLibraryID = libraryID;
    const report = message => { status.textContent = message; };
    const renderSearchLanguages = () => {
        searchLanguageChoice.replaceChildren();
        let automatic = add(searchLanguageChoice, "option", ui("Automatisch (Dokumentsprachen)", "Automatic (document languages)"));
        automatic.value = "auto";
        let codes = [...new Set(["en", "de", "fr", "es", "it", "pt", ...Object.keys(availableSearchLanguages),
            ...(activeSearchLanguage === "auto" ? [] : [activeSearchLanguage])])].filter(code => code !== "und");
        let names = new Intl.DisplayNames([uiLang()], {type:"language"});
        for (let code of codes) {
            let option = add(searchLanguageChoice, "option", names.of(code) || code);
            option.value = code;
        }
        searchLanguageChoice.value = activeSearchLanguage;
        let documents = Object.entries(availableSearchLanguages).map(([code, count]) =>
            (code === "und" ? ui("Unbekannt", "Unknown") : names.of(code) || code) + " · " + count);
        languageHint.textContent = (documents.length ? documents.join(" / ") + ". " : "") + ui(
            "Die KI formuliert Suchanfragen in der gewählten Sprache. Bei der direkten Suche die Begriffe selbst in dieser Sprache eingeben.",
            "AI formulates queries in the selected language. For direct search, enter the terms in that language yourself.");
    };
    const refreshSearchLanguages = async () => {
        let sequence = ++languageRequest;
        let selectedLibrary = currentLibraryID;
        try {
            let scope = await collectionSearchScope(selectedLibrary, libraryCollections.get(selectedLibrary) || 0);
            let result = await request("/search-languages", {library_id:selectedLibrary,...scope});
            if (sequence !== languageRequest || selectedLibrary !== currentLibraryID) return;
            availableSearchLanguages = result.languages || {};
            renderSearchLanguages();
        } catch (error) {
            if (sequence === languageRequest) {
                availableSearchLanguages = {};
                renderSearchLanguages();
            }
        }
    };
    renderSearchLanguages();
    searchLanguageChoice.addEventListener("change", async () => {
        let selected = searchLanguageChoice.value;
        searchLanguageChoice.disabled = true;
        try {
            let saved = await request("/settings", {search_language:selected});
            if (saved.search_language !== selected) throw new Error(ui("Suchdienst aktualisieren.", "Update the search service."));
            activeSearchLanguage = selected;
            report(ui("Suchsprache gespeichert. Gilt ab der nächsten Suche.", "Search language saved. Applies to the next search."));
        } catch (error) {
            report(ui("Suchsprache konnte nicht gespeichert werden: ", "Could not save search language: ") + error.message);
        } finally {
            renderSearchLanguages();
            searchLanguageChoice.disabled = false;
        }
    });
    const modelPlaceholder = label => {
        modelChoices.replaceChildren();
        let option = add(modelChoices, "option", label);
        option.value = "";
        modelChoices.value = "";
    };
    modelPlaceholder(ui("Modelle laden …", "Load models…"));
    const updateSelectedItem = () => {
        let item = Zotero.getActiveZoteroPane()?.getSelectedItems()?.[0];
        single.textContent = item?.isAttachment() ? ui("Diese PDF verarbeiten", "Process this PDF")
            : ui("Diesen Eintrag verarbeiten", "Process this item");
        selectedItemLabel.textContent = item
            ? ui("Ausgewählter Eintrag: ", "Selected item: ") + (item.getField("title") || item.attachmentFilename || item.key)
            : ui("Bitte links einen Eintrag oder eine PDF-Datei auswählen.", "Select an item or PDF on the left.");
    };
    overlay.zitatlotseRefreshSelection = updateSelectedItem;
    const refreshCollections = () => {
        let selected = libraryCollections.get(currentLibraryID) || 0;
        collectionSelect.replaceChildren();
        let all = add(collectionSelect, "option", ui("Gesamte Bibliothek", "Entire library"));
        all.value = "0";
        let available = Zotero.Collections?.getByLibrary(currentLibraryID, true) || [];
        for (let collection of available) {
            let option = add(collectionSelect, "option", "  ".repeat(Math.max(0, collection.level || 0)) + collection.name);
            option.value = String(collection.id);
        }
        if (selected && !available.some(collection => collection.id === selected)) {
            selected = 0;
            resetSearchSession(currentLibraryID, "chat");
            resetSearchSession(currentLibraryID, "direct");
        }
        libraryCollections.set(currentLibraryID, selected);
        collectionSelect.value = String(selected);
    };
    collectionSelect.addEventListener("change", () => {
        libraryCollections.set(currentLibraryID, Number(collectionSelect.value));
        refreshSearchLanguages();
        for (let mode of ["chat", "direct"]) {
            let old = getSearchSession(currentLibraryID, mode);
            if (old.jobID) request(old.jobEndpoint + "/cancel", {library_id:currentLibraryID,job_id:old.jobID,
                collection_id:old.scope.collection_id || 0}).catch(error => Zotero.logError(error));
            resetSearchSession(currentLibraryID, mode);
            let fresh = getSearchSession(currentLibraryID, mode);
            fresh.draft = old.draft;
            fresh.searchMode = old.searchMode;
            notifySearchSession(currentLibraryID, mode);
        }
        report(ui("Suchbereich geändert. Neue Anfragen suchen in der gewählten Sammlung.", "Search scope changed. New queries search the selected collection."));
    });
    overlay.zitatlotseSetLibrary = id => {
        let library = Zotero.Libraries.get(Number(id));
        if (!library) return;
        let changed = currentLibraryID !== library.libraryID;
        currentLibraryID = library.libraryID;
        librarySelect.value = String(currentLibraryID);
        refreshCollections();
        refreshSearchLanguages();
        renderSearchSession("chat");
        renderSearchSession("direct");
        if (changed) savedSearch.value = "";
        refreshStatus();
        if (savedPanel.style.display !== "none") loadSaved();
    };
    librarySelect.addEventListener("change", () => {
        overlay.zitatlotseSetLibrary(librarySelect.value);
        report(ui("Bibliothek gewählt: ", "Library selected: ") + Zotero.Libraries.get(currentLibraryID).name + ".");
    });
    overlay.zitatlotseShowTab = name => {
        let isChat = name === "chat";
        let isConnections = name === "settings";
        let isPreferences = name === "preferences";
        let isSaved = name === "saved";
        if (isChat) chatCard.after(statusRow, searchTiming, searchVisual);
        else if (name === "search") searchCard.after(statusRow, searchTiming, searchVisual);
        else main.append(statusRow, searchTiming, searchVisual);
        chatPanel.style.display = isChat ? "block" : "none";
        searchPanel.style.display = name === "search" ? "block" : "none";
        savedPanel.style.display = isSaved ? "block" : "none";
        settingsPanel.style.display = isConnections ? "block" : "none";
        preferencesPanel.style.display = isPreferences ? "block" : "none";
        chatTab.style.background = isChat ? "var(--zqs-active)" : "var(--zqs-button)";
        searchTab.style.background = name === "search" ? "var(--zqs-active)" : "var(--zqs-button)";
        savedTab.style.background = isSaved ? "var(--zqs-active)" : "var(--zqs-button)";
        connectionsTab.style.background = isConnections ? "var(--zqs-active)" : "var(--zqs-button)";
        preferencesTab.style.background = isPreferences ? "var(--zqs-active)" : "var(--zqs-button)";
        for (let [button, active] of [[chatTab,isChat],[searchTab,name === "search"],[savedTab,isSaved],
            [connectionsTab,isConnections],[preferencesTab,isPreferences]]) button.setAttribute("aria-pressed", String(active));
        if (isChat || name === "search") renderSearchSession(isChat ? "chat" : "direct");
        else refreshSearchProgress();
        (isPreferences ? citationStyle : isConnections ? provider : isSaved ? savedSearch : isChat ? chatInput : query).focus();
        if (isConnections) loadSettings();
        if (isSaved) loadSaved();
        if (isPreferences) { loadSearchSettings(); loadEmbeddingModels(); }
    };
    const updateCredentialStatus = () => {
        let stored = connectionDetails.api_keys[provider.value] === true;
        keyState.textContent = stored ? ui("Schlüssel im System gespeichert.", "Key saved in the system.")
            : ui("Noch kein Schlüssel gespeichert.", "No key saved yet.");
        apiKey.setAttribute("placeholder", stored ? ui("Neuen Schlüssel eingeben", "Enter a replacement key") : "");
    };
    const renderChatGPTAccounts = (connection, selection = connection.active) => {
        chatGPTConnection = connection;
        chatGPTAccountRevision++;
        chatGPTChoice.replaceChildren();
        add(chatGPTChoice, "option", ui("Weiteres Konto verbinden", "Connect another account")).value = "";
        for (let account of connection.accounts) add(chatGPTChoice, "option", account.label).value = account.id;
        let account = connection.accounts.find(item => item.id === selection);
        chatGPTChoice.value = account?.id || "";
        chatGPTDisconnect.disabled = chatGPTSignInBusy || !account?.connected;
        chatGPTChoice.disabled = chatGPTSignInBusy;
        chatGPTStatus.textContent = account?.plan_enabled
            ? ui("ChatGPT-Kontingent freigegeben.", "ChatGPT plan usage enabled.")
            : account?.connected ? ui("ChatGPT-Kontingent freigeben, um KI-Anfragen zu starten.",
                "Enable ChatGPT plan usage to send AI requests.") : "";
        renderConnectionList();
    };
    const refreshChatGPTAccounts = async () => {
        let revision = ++chatGPTAccountRevision;
        let connection = await request("/chatgpt/accounts", {});
        if (revision === chatGPTAccountRevision) renderChatGPTAccounts(connection);
    };
    const renderConnectionList = () => {
        connectionList.replaceChildren();
        const row = (name, title, detail, ready = true) => {
            let entry = add(connectionList, "li", undefined,
                "display:grid;gap:3px;padding:8px 0;border-bottom:1px solid var(--zqs-border);");
            add(entry, "strong", title + (savedProvider === name && ready ? ui(" · Aktiv", " · Active") : ""));
            add(entry, "small", detail, "color:var(--zqs-muted);overflow-wrap:anywhere;");
        };
        for (let [name, title] of Object.entries(API_PROVIDERS)) {
            if (name === "openai") title = ui("OpenAI (API-Schlüssel)", "OpenAI (API key)");
            if (connectionDetails.api_keys[name]) row(name, title, ui("API-Schlüssel hinterlegt", "API key saved"));
        }
        let chatGPTAccounts = chatGPTConnection.accounts.filter(account => account.connected);
        if (chatGPTAccounts.length) {
            let selected = chatGPTAccounts.find(account => account.id === chatGPTConnection.active);
            let enabled = selected?.plan_enabled === true;
            row("chatgpt", ui("ChatGPT-Abo (OpenAI)", "ChatGPT plan (OpenAI)"), enabled
                ? ui("ChatGPT-Kontingent freigegeben", "ChatGPT plan usage enabled")
                : ui("Konto verbunden", "Account connected"), enabled);
        }
        if (connectionDetails.ollama) {
            let {model, url} = connectionDetails.ollama;
            row("ollama", "Ollama", ui("Lokal eingerichtet", "Local configuration saved") + " · " + model + " · " + url);
        }
        if (!connectionList.children.length) add(connectionList, "li", ui(
            "Keine Verbindungen hinterlegt.", "No saved connections yet."), "color:var(--zqs-muted);padding-top:6px;");
    };
    const renderConnections = saved => {
        savedProvider = saved.provider;
        connectionDetails = saved.connections || {api_keys: {[saved.provider]:Boolean(saved.has_key)},
            ollama:saved.ollama_model ? {model:saved.ollama_model,url:saved.ollama_url} : null};
        renderConnectionList();
        updateCredentialStatus();
    };
    const updateProvider = (providerChanged = false) => {
        keyBox.style.display = Object.hasOwn(API_PROVIDERS, provider.value) ? "block" : "none";
        ollamaBox.style.display = provider.value === "ollama" ? "block" : "none";
        chatGPTBox.style.display = provider.value === "chatgpt" ? "block" : "none";
        model.readOnly = provider.value === "chatgpt";
        model.value = modelForProvider(provider.value, model.value, providerChanged);
        if (providerChanged && provider.value === "ollama" && connectionDetails.ollama) {
            model.value = connectionDetails.ollama.model;
            ollamaURL.value = connectionDetails.ollama.url;
        }
        updateCredentialStatus();
        modelPlaceholder(ui("Modelle laden …", "Load models…"));
        modelInfo.textContent = "";
    };
    let modelListRequest = 0;
    const showModelListing = listing => {
        modelPlaceholder(ui("Modell auswählen …", "Choose a model…"));
        for (let entry of listing.models) {
            let label = entry.label;
            let defaultModel = DEFAULT_MODELS[provider.value === "chatgpt" ? "openai" : provider.value];
            if (entry.id === defaultModel)
                label += ui(" · Standard", " · Default");
            let option = add(modelChoices, "option", label);
            option.value = entry.id;
        }
        if (listing.models.some(entry => entry.id === model.value)) modelChoices.value = model.value;
        if (listing.source === "suggestions") {
            const reasons = {
                no_key: ui("API-Schlüssel eingeben, um die verfügbaren Modelle abzurufen.", "Enter an API key to fetch available models."),
                key_rejected: ui("Der API-Schlüssel wurde abgelehnt. Bitte prüfen.", "The API key was rejected. Please check it."),
                unavailable: ui("Die Anbieter-Liste ist derzeit nicht erreichbar.", "The provider list is currently unavailable."),
                empty: ui("Die Anbieter-Liste enthält keine passenden Textmodelle.", "The provider list contains no suitable text models."),
            };
            modelInfo.textContent = ui("Modellvorschläge; Zugang wurde nicht geprüft. ", "Model suggestions; access has not been verified. ") +
                (reasons[listing.reason] || reasons.unavailable);
        } else {
            modelInfo.textContent = listing.models.length + (listing.source === "installed"
                ? listing.models.length === 1 ? ui(" lokal installiertes Modell.", " locally installed model.") : ui(" lokal installierte Modelle.", " locally installed models.")
                : listing.models.length === 1 ? ui(" vom Anbieter abgerufenes Modell.", " model fetched from the provider.") : ui(" vom Anbieter abgerufene Modelle.", " models fetched from the provider."));
        }
    };
    const loadModels = async () => {
        let chosenProvider = provider.value;
        let sequence = ++modelListRequest;
        if (chosenProvider === "none") {
            modelPlaceholder(ui("Kein Anbieter gewählt", "No provider selected"));
            modelInfo.textContent = "";
            modelProgress.stop();
            return;
        }
        if (MODEL_SUGGESTIONS[chosenProvider]) showModelListing({source:"suggestions", reason:"unavailable",
            models:MODEL_SUGGESTIONS[chosenProvider].map(id => ({id,label:id}))});
        else { modelPlaceholder(ui("Modelle werden geladen …", "Loading models…")); modelInfo.textContent = ""; }
        modelProgress.start();
        try {
            if (chosenProvider === "chatgpt") {
                await refreshChatGPTAccounts();
                if (sequence !== modelListRequest || provider.value !== chosenProvider) return;
                if (!chatGPTConnection.accounts.some(account => account.id === chatGPTConnection.active && account.plan_enabled)) {
                    modelPlaceholder(ui("Mit ChatGPT fortfahren", "Continue with ChatGPT"));
                    model.value = "";
                    return;
                }
            }
            let listing = await request("/models", {
                provider: chosenProvider, api_key: apiKey.value.trim(),
                ollama_url: ollamaURL.value.trim(),
            });
            if (sequence !== modelListRequest || provider.value !== chosenProvider) return;
            if (!listing.models?.length && MODEL_SUGGESTIONS[chosenProvider]) listing = {source:"suggestions",reason:"empty",
                models:MODEL_SUGGESTIONS[chosenProvider].map(id=>({id,label:id}))};
            if (chosenProvider === "chatgpt" && !listing.models?.some(entry => entry.id === model.value)) {
                let available = listing.models || [];
                model.value = available.find(entry => entry.id === DEFAULT_MODELS.openai)?.id ||
                    (available.length === 1 ? available[0].id : "");
            }
            showModelListing(listing);
        } catch (error) {
            if (sequence !== modelListRequest || provider.value !== chosenProvider) return;
            if (MODEL_SUGGESTIONS[chosenProvider]) showModelListing({source:"suggestions",reason:"unavailable",
                models:MODEL_SUGGESTIONS[chosenProvider].map(id=>({id,label:id}))});
            else { modelPlaceholder(ui("Keine Modellliste verfügbar", "Model list unavailable")); modelInfo.textContent = error.message; }
        } finally {
            if (sequence === modelListRequest) modelProgress.stop();
        }
    };
    chatGPTChoice.addEventListener("change", async () => {
        let chosen = chatGPTChoice.value;
        if (!chosen) { renderChatGPTAccounts(chatGPTConnection, ""); return; }
        try {
            let connection = await request("/chatgpt/select", {account:chosen});
            renderChatGPTAccounts(connection);
            await loadModels();
        } catch (error) { chatGPTStatus.textContent = error.message; }
    });
    chatGPTSignIn.addEventListener("click", async () => {
        let attempt;
        chatGPTSignInBusy = true;
        chatGPTSignIn.disabled = chatGPTChoice.disabled = chatGPTDisconnect.disabled = true;
        chatGPTProgress.start();
        try {
            let started = await request("/chatgpt/start", {account:chatGPTChoice.value});
            attempt = started.attempt;
            let url = started.authorize_url;
            if (typeof url !== "string" || !/^https:\/\/auth\.openai\.com\/api\/accounts\/authorize\?[^\s#]+$/.test(url))
                throw new Error(ui("Ungültige Adresse für ChatGPT-Anmeldung.", "Invalid ChatGPT sign-in URL."));
            Zotero.launchURL(url);
            chatGPTStatus.textContent = ui("Bestätige die Anmeldung im Browser.", "Complete sign-in in your browser.");
            while (!overlay.zitatlotseClosing && provider.value === "chatgpt") {
                let status = await request("/chatgpt/status", {attempt});
                if (status.state === "complete") {
                    attempt = null;
                    renderChatGPTAccounts(status.connection);
                    await loadModels();
                    if (status.first_plan) chatGPTWelcome.style.display = "block";
                    return;
                }
                if (status.state !== "waiting") throw new Error(status.message || ui("Anmeldung beendet.", "Sign-in ended."));
                await new Promise(resolve => setTimeout(resolve, 750));
            }
        } catch (error) { chatGPTStatus.textContent = error.message; }
        finally {
            if (attempt) request("/chatgpt/cancel", {attempt}).catch(error => Zotero.logError(error));
            chatGPTSignInBusy = false;
            chatGPTSignIn.disabled = chatGPTChoice.disabled = false;
            chatGPTDisconnect.disabled = !chatGPTConnection.accounts.some(account => account.id === chatGPTChoice.value && account.connected);
            chatGPTProgress.stop();
        }
    });
    chatGPTDisconnect.addEventListener("click", async () => {
        chatGPTDisconnect.disabled = true;
        try {
            let result = await request("/chatgpt/disconnect", {account:chatGPTChoice.value});
            renderChatGPTAccounts(result.connection);
            await loadModels();
            if (!result.revoked) chatGPTStatus.textContent = ui(
                "Lokal abgemeldet. Die Bestätigung von ChatGPT fehlt. Du kannst den Zugriff in ChatGPT widerrufen.",
                "Signed out here. You can revoke access in ChatGPT settings if the remote session remains active.");
        } catch (error) { chatGPTStatus.textContent = error.message; }
        finally {
            chatGPTDisconnect.disabled = !chatGPTConnection.accounts.some(account => account.id === chatGPTChoice.value && account.connected);
        }
    });
    const refreshStatus = async () => {
        let requestedLibraryID = currentLibraryID;
        indexStatusProgress.start();
        try {
            let data = await getServiceJSON("/status?library_id=" + requestedLibraryID);
            if (requestedLibraryID === currentLibraryID) {
                indexState.textContent = ui("In dieser Bibliothek: ", "In this library: ") +
                    data.documents + " PDFs · " + data.chunks +
                    ui(" durchsuchbare Text-Chunks · ", " searchable text chunks · ") +
                    (data.topic_documents || 0) + ui(" PDFs mit Themenmerkmalen.",
                        " PDFs with topic tags.");
            }
        } catch {
            indexState.textContent = ui("Indexstand derzeit nicht verfügbar.", "Index status is currently unavailable.");
        } finally { indexStatusProgress.stop(); }
    };
    const loadSettings = async () => {
        settingsProgress.start();
        try {
            let saved = await getServiceJSON("/settings?connections=1");
            provider.value = saved.provider;
            model.value = saved.model;
            ollamaURL.value = saved.ollama_url;
            apiKey.value = "";
            renderConnections(saved);
            updateProvider();
            if (saved.provider !== "chatgpt") refreshChatGPTAccounts().catch(error => Zotero.logError(error));
            loadModels();
        } catch (error) {
            if (settingsPanel.style.display !== "none") report(ui("Einstellungen konnten nicht geladen werden: ",
                "Could not load settings: ") + error.message);
        } finally { settingsProgress.stop(); }
    };
    const loadSearchSettings = async () => {
        searchModeChoice.disabled = true;
        for (let {input} of evidenceNumbers) input.disabled = true;
        agentEnabled.disabled = agentSteps.disabled = saveAgentSettings.disabled = true;
        agentSettingsProgress.start();
        try {
            let saved = await getServiceJSON("/settings");
            activeSearchMode = saved.search_mode === "fast" ? "fast" : "thorough";
            activeSearchLanguage = saved.search_language || "auto";
            renderSearchLanguages();
            searchLanguageChoice.disabled = false;
            searchModeChoice.value = activeSearchMode;
            searchModeChoice.disabled = false;
            optimizedChoice.checked = saved.latency_optimized === true;
            optimizedChoice.disabled = false;
            for (let setting of evidenceNumbers) {
                if (validEvidenceNumber(setting, saved[setting.key])) setting.savedValue = saved[setting.key];
                setting.input.value = String(setting.savedValue);
                setting.input.disabled = false;
            }
            if (typeof saved.agentic_enabled !== "boolean") throw new Error(ui(
                "Bitte den lokalen Suchdienst aus dem aktuellen Quellcode-Paket aktualisieren.",
                "Update the local search service from the current source package."));
            showAIActivity = saved.show_ai_activity !== false;
            activityEnabled.checked = showAIActivity;
            activityEnabled.disabled = false;
            for (let id of searchSessions.keys()) notifySearchSession(id, "chat");
            agentEnabled.checked = saved.agentic_enabled;
            agentSteps.value = String(saved.agentic_max_steps);
            agentEnabled.disabled = saveAgentSettings.disabled = false;
            agentSteps.disabled = !agentEnabled.checked;
        } catch (error) { report(ui("Sucheinstellungen konnten nicht geladen werden: ",
            "Could not load search settings: ") + error.message); }
        finally { agentSettingsProgress.stop(); }
    };
    const describeEmbedding = () => {
        let entry = embeddingModels.find(entry => entry.id === embeddingChoice.value);
        embeddingDescription.textContent = (entry?.[uiLang()] || "") + (entry?.dimensions
            ? " · " + entry.dimensions + ui(" Dimensionen", " dimensions") : "");
        if (entry?.compatibility?.[uiLang()]) embeddingDescription.textContent += " · " + entry.compatibility[uiLang()];
        embeddingDetails.disabled = !entry?.url?.startsWith("https://huggingface.co/");
        customEdit.style.display = entry?.custom ? "inline-flex" : "none";
    };
    customEdit.addEventListener("click", () => {
        let entry = embeddingModels.find(entry => entry.id === embeddingChoice.value);
        if (!entry?.custom) return;
        customRepo.value = entry.id;
        customProfile.value = entry.input_format || "auto";
        customRevision.value = entry.revision || "";
        customBatch.value = String(entry.batch_size || 8);
        customQueryPrefix.value = entry.query_prefix || "";
        customPassagePrefix.value = entry.passage_prefix || "";
        customPrefixes.style.display = customProfile.value === "custom" ? "block" : "none";
        customEmbedding.open = true;
        customRepo.focus();
    });
    embeddingDetails.addEventListener("click", () => {
        let entry = embeddingModels.find(entry => entry.id === embeddingChoice.value);
        if (entry?.url?.startsWith("https://huggingface.co/")) Zotero.launchURL(entry.url);
    });
    const loadEmbeddingModels = async () => {
        clearTimeout(embeddingTimer);
        try {
            let data = await getServiceJSON("/embedding-models");
            if (overlay.zitatlotseClosing) return;
            embeddingModels = data.models || [];
            activeEmbedding = data.active_model;
            let job = data.job || {};
            let busy = ["loading", "rebuilding"].includes(job.state);
            embeddingChoice.replaceChildren();
            for (let entry of embeddingModels) {
                let option = add(embeddingChoice, "option", entry.label + (entry.id === activeEmbedding ? ui(" · Aktiv", " · Active") : ""));
                if (entry.compatibility?.status === "incompatible") {
                    option.textContent += ui(" · Nicht geeignet", " · Unsuitable");
                    option.disabled = true;
                }
                option.value = entry.id;
            }
            if (!embeddingModels.some(entry => entry.id === activeEmbedding)) {
                let option = add(embeddingChoice, "option", activeEmbedding);
                option.value = activeEmbedding;
            }
            embeddingChoice.value = busy ? job.model : activeEmbedding;
            describeEmbedding();
            embeddingChoice.disabled = busy;
            for (let input of [customRepo, customProfile, customRevision, customBatch, customQueryPrefix, customPassagePrefix, customLoad]) input.disabled = busy;
            embeddingRetry.style.display = job.state === "failed" ? "inline-flex" : "none";
            embeddingRetry.disabled = busy;
            if (busy) {
                embeddingStatus.textContent = job.state === "loading" ? ui("Modell wird geladen …", "Loading model…")
                    : ui("Datenbank wird neu berechnet: ", "Recalculating database: ") + job.completed + " / " + job.total;
                embeddingProgress.start(job.state === "rebuilding" ? job.total : undefined);
                if (job.state === "rebuilding") embeddingProgress.update(job.completed, job.total);
                embeddingTimer = setTimeout(loadEmbeddingModels, 1000);
            } else {
                embeddingProgress.stop();
                embeddingStatus.textContent = job.state === "failed"
                    ? ui("Neuberechnung fehlgeschlagen. Bisheriger Index bleibt aktiv: ", "Rebuild failed. Previous index remains active: ") + job.error
                    : ui("Aktives Modell: ", "Active model: ") + activeEmbedding;
                let compatibility = data.active_compatibility;
                if (compatibility?.[uiLang()]) embeddingStatus.textContent += " · " + compatibility[uiLang()];
                embeddingStatus.style.color = compatibility?.status === "incompatible" ? "#ff9aa9" : "";
            }
            let signature = data.active_signature || activeEmbedding;
            if (knownEmbeddingModel && knownEmbeddingModel !== signature) {
                // Preserve conversation/drafts, invalidate cached pages and any pending old-model replies.
                for (let [id, sessions] of searchSessions) for (let mode of ["chat", "direct"]) {
                    let previous = sessions[mode];
                    sessions[mode] = {...newSearchSession(),messages:previous.messages,draft:previous.draft,
                        searchMode:previous.searchMode,status:ui("Modell aktualisiert. Bitte erneut suchen.", "Model updated. Please search again.")};
                    notifySearchSession(id, mode);
                }
                refreshStatus();
            }
            knownEmbeddingModel = signature;
        } catch (error) {
            embeddingProgress.stop();
            embeddingChoice.disabled = true;
            embeddingStatus.textContent = ui("Embedding-Modelle konnten nicht geladen werden: ", "Could not load embedding models: ") + error.message;
        }
    };
    const changeEmbedding = async (force = false) => {
        let selected = embeddingChoice.value;
        describeEmbedding();
        if (selected === activeEmbedding && force !== true) return;
        let label = embeddingModels.find(entry => entry.id === selected)?.label || selected;
        if (!confirmEmbeddingChange(label, embeddingDescription.textContent)) {
            embeddingChoice.value = activeEmbedding;
            describeEmbedding();
            return;
        }
        embeddingChoice.disabled = true;
        embeddingProgress.start();
        try {
            await request("/embedding/rebuild", {model:selected,confirmed:true});
            await loadEmbeddingModels();
        } catch (error) {
            embeddingChoice.disabled = false;
            embeddingProgress.stop();
            embeddingStatus.textContent = ui("Modellwechsel fehlgeschlagen: ", "Model change failed: ") + error.message;
        }
    };
    embeddingChoice.addEventListener("change", () => changeEmbedding());
    customLoad.addEventListener("click", async () => {
        let id = customRepo.value.trim();
        let batch = Number(customBatch.value);
        if (!id || !Number.isInteger(batch) || batch < 1 || batch > 64) {
            embeddingStatus.textContent = ui("Bitte eine Modell-ID und eine Batchgröße von 1 bis 64 eingeben.", "Enter a model ID and a batch size from 1 to 64.");
            return;
        }
        if (!confirmEmbeddingChange(id, ui("Eigenes Hugging-Face-Modell. Download und Prüfung vor der Neuberechnung.", "Custom Hugging Face model. Download and validation before rebuilding."))) return;
        customLoad.disabled = true;
        embeddingChoice.disabled = true;
        embeddingProgress.start();
        embeddingStatus.textContent = ui("Modell wird geladen und geprüft …", "Loading and checking model…");
        try {
            await request("/embedding/rebuild", {confirmed:true,custom_model:{id,input_format:customProfile.value,
                revision:customRevision.value.trim(),batch_size:batch,query_prefix:customQueryPrefix.value,passage_prefix:customPassagePrefix.value}});
            await loadEmbeddingModels();
        } catch (error) {
            embeddingProgress.stop();
            customLoad.disabled = false;
            embeddingChoice.disabled = false;
            embeddingStatus.textContent = ui("Modell konnte nicht geladen werden: ", "Could not load model: ") + error.message;
        }
    });
    embeddingRetry.addEventListener("click", async () => {
        let data = await getServiceJSON("/embedding-models");
        embeddingChoice.value = data.job.model;
        await changeEmbedding(true);
    });
    searchModeChoice.addEventListener("change", async () => {
        let selected = searchModeChoice.value;
        searchModeChoice.disabled = true;
        searchModeProgress.start();
        try {
            let saved = await request("/settings", {search_mode:selected});
            if (saved.search_mode !== selected) throw new Error(ui(
                "Bitte den lokalen Suchdienst aktualisieren.", "Update the local search service."));
            activeSearchMode = selected;
            report(selected === "fast"
                ? ui("Schneller Modus gespeichert. Ergebnisse können weniger genau sein.", "Fast mode saved. Results may be less accurate.")
                : ui("Normaler Modus gespeichert.", "Normal mode saved."));
        } catch (error) {
            searchModeChoice.value = activeSearchMode;
            report(ui("Speichern fehlgeschlagen: ", "Save failed: ") + error.message);
        } finally { searchModeChoice.disabled = false; searchModeProgress.stop(); }
    });
    optimizedChoice.addEventListener("change", async () => {
        let selected = optimizedChoice.checked;
        optimizedChoice.disabled = true;
        optimizedProgress.start();
        try {
            let saved = await request("/settings", {latency_optimized:selected});
            if (saved.latency_optimized !== selected) throw new Error(ui("Suchdienst aktualisieren.", "Update the search service."));
            report(ui("Gilt ab der nächsten Suche.", "Applies to the next search."));
        } catch (error) {
            optimizedChoice.checked = !selected;
            report(ui("Speichern fehlgeschlagen: ", "Save failed: ") + error.message);
        } finally { optimizedChoice.disabled = false; optimizedProgress.stop(); }
    });
    for (let setting of evidenceNumbers) setting.input.addEventListener("change", async () => {
        let {input, key} = setting;
        let text = input.value.trim();
        let value = Number(text);
        if (!text || !validEvidenceNumber(setting, value)) {
            input.value = String(setting.savedValue);
            report(setting.invalid);
            return;
        }
        for (let field of evidenceNumbers) field.input.disabled = true;
        evidenceProgress.start();
        try {
            let saved = await request("/settings", {[key]:value});
            if (saved[key] !== value) throw new Error(ui("Suchdienst aktualisieren.", "Update the search service."));
            setting.savedValue = value;
            report(ui("Gilt ab der nächsten Belegsuche.", "Applies to the next evidence search."));
        } catch (error) {
            report(ui("Speichern fehlgeschlagen: ", "Save failed: ") + error.message);
        } finally {
            input.value = String(setting.savedValue);
            for (let field of evidenceNumbers) field.input.disabled = false;
            evidenceProgress.stop();
        }
    });
    activityEnabled.addEventListener("change", async () => {
        let previous = showAIActivity;
        showAIActivity = activityEnabled.checked;
        activityEnabled.disabled = true;
        for (let id of searchSessions.keys()) notifySearchSession(id, "chat");
        try {
            await request("/settings", {show_ai_activity:showAIActivity});
            report(ui("Anzeigeeinstellung gespeichert.", "Display preference saved."));
        } catch (error) {
            showAIActivity = previous;
            activityEnabled.checked = previous;
            for (let id of searchSessions.keys()) notifySearchSession(id, "chat");
            report(ui("Speichern fehlgeschlagen: ", "Save failed: ") + error.message);
        } finally { activityEnabled.disabled = false; }
    });
    agentEnabled.addEventListener("change", () => { agentSteps.disabled = !agentEnabled.checked; });
    saveAgentSettings.addEventListener("click", async () => {
        saveAgentSettings.disabled = true;
        agentSettingsProgress.start();
        try {
            await request("/settings", {agentic_enabled:agentEnabled.checked,
                agentic_max_steps:Number(agentSteps.value)});
            report(ui("Sucheinstellungen gespeichert.", "Search settings saved."));
        } catch (error) { report(ui("Speichern fehlgeschlagen: ", "Save failed: ") + error.message); }
        finally { saveAgentSettings.disabled = false; agentSettingsProgress.stop(); }
    });
    const saveSettings = async () => {
        save.disabled = true;
        settingsProgress.start();
        try {
            let saved = await request("/settings", {
                provider:provider.value, model:model.value.trim(), api_key:apiKey.value.trim(),
                ollama_url:ollamaURL.value.trim(), include_connections:true,
            });
            apiKey.value = "";
            setMascotModelAccess(saved.provider);
            renderConnections(saved);
            report(ui("Verbindung gespeichert: ", "Connection saved: ") + saved.provider + ".");
            loadModels();
            return true;
        } catch (error) { report(ui("Speichern fehlgeschlagen: ", "Save failed: ") + error.message); return false; }
        finally { save.disabled = false; settingsProgress.stop(); }
    };
    chatTab.addEventListener("click", () => overlay.zitatlotseShowTab("chat"));
    searchTab.addEventListener("click", () => overlay.zitatlotseShowTab("search"));
    savedTab.addEventListener("click", () => overlay.zitatlotseShowTab("saved"));
    connectionsTab.addEventListener("click", () => overlay.zitatlotseShowTab("settings"));
    preferencesTab.addEventListener("click", () => overlay.zitatlotseShowTab("preferences"));
    citationStyle.addEventListener("change", () => {
        Zotero.Prefs.set("extensions.zitatlotse.citationStyle", citationStyle.value, true);
        report(ui("Zitierstil gespeichert: ", "Citation style saved: ") + citationStyle.selectedOptions[0].textContent + ".");
    });
    provider.addEventListener("change", () => { apiKey.value = ""; updateProvider(true); loadModels(); });
    modelChoices.addEventListener("change", () => {
        if (modelChoices.value) model.value = modelChoices.value;
    });
    model.addEventListener("input", () => {
        if (modelChoices.value !== model.value) modelChoices.value = "";
    });
    refreshModels.addEventListener("click", loadModels);
    apiKey.addEventListener("change", () => { if (apiKey.value.trim()) loadModels(); });
    ollamaURL.addEventListener("change", () => { if (provider.value === "ollama") loadModels(); });
    save.addEventListener("click", saveSettings);
    test.addEventListener("click", async () => {
        if (!await saveSettings()) return;
        test.disabled = true;
        settingsProgress.start();
        report(ui("Verbindung wird geprüft …", "Checking connection…"));
        try {
            await request("/test-connection", {});
            report(ui("Verbindung und Modell antworten.", "Connection and model are responding."));
        } catch (error) { report(ui("Verbindung fehlgeschlagen: ", "Connection failed: ") + error.message); }
        finally { test.disabled = false; settingsProgress.stop(); }
    });
    health.addEventListener("click", async () => {
        serviceState.textContent = ui("Lokaler Suchdienst wird geprüft …", "Checking local search service…");
        serviceProgress.start();
        try {
            let healthResult = await getServiceJSON("/health");
            serviceState.textContent = healthResult.models_cached === false
                ? ui("Lokaler Suchdienst läuft. Die Modelle werden bei der ersten Verarbeitung heruntergeladen; dafür ist Internet nötig.",
                    "Local service is running. Models will download during first processing; internet is required.")
                : ui("Lokaler Suchdienst und Modelle sind bereit.", "Local search service and models are ready.");
            serviceState.style.background = "var(--zqs-success-bg)";
        } catch (error) {
            serviceState.textContent = runtimeMessage({phase:"failed", error:error.message});
            serviceState.style.background = "var(--zqs-warning-bg)";
        } finally { serviceProgress.stop(); }
    });
    single.addEventListener("click", async () => {
        updateSelectedItem();
        let item = Zotero.getActiveZoteroPane()?.getSelectedItems()?.[0];
        if (!item) { report(ui("Bitte zuerst einen Eintrag auswählen.", "Select an item first.")); return; }
        if (item.libraryID !== currentLibraryID) {
            report(ui("Der ausgewählte Eintrag gehört zu einer anderen Bibliothek. Bitte oben die passende Bibliothek wählen.",
                "The selected item belongs to another library. Select that library above."));
            return;
        }
        single.disabled = true;
        processingProgress.start();
        report(ui("Eintrag wird verarbeitet …", "Processing item…"));
        try {
            let summary = await indexItem(item, report);
            report(summaryText(summary));
            await refreshStatus();
        } catch (error) { report(ui("Verarbeitung fehlgeschlagen: ", "Processing failed: ") + error.message); }
        finally { single.disabled = false; processingProgress.stop(); }
    });
    scan.addEventListener("click", async () => {
        scan.disabled = true;
        processingProgress.start();
        report(ui("Bibliothek wird geprüft …", "Checking library…"));
        try {
            let summary = await indexLibrary(currentLibraryID, (progress, message, total) => {
                processingProgress.update(progress.pdfs, total);
                report(message || progress.checked + ui(" PDFs geprüft; ", " PDFs checked; ") +
                    progress.indexed + ui(" verarbeitet …", " processed…"));
            });
            report(summaryText(summary, true));
            await refreshStatus();
        } catch (error) { report(ui("Verarbeitung fehlgeschlagen: ", "Processing failed: ") + error.message); }
        finally { scan.disabled = false; processingProgress.stop(); }
    });
    chatManage.addEventListener("click", () => overlay.zitatlotseShowTab("search"));
    const copyQuote = hit => {
        let citation = "„" + hit.quote + "“ " + citationForHit(hit, citationStyle.value);
        Zotero.Utilities.Internal.copyTextToClipboard(citation);
        report(ui("Zitat im gewählten Zitierstil kopiert.", "Quote copied in the selected citation style."));
    };
    const openingQuotes = new Set();
    const openHit = async hit => {
        let key = [hit.library_id, hit.attachment_key, hit.page, hit.quote].join("|");
        if (openingQuotes.has(key)) return;
        openingQuotes.add(key);
        report(ui("PDF wird geöffnet …", "Opening PDF…"));
        try {
            await openQuoteInPDF(hit, closePanel);
        }
        catch (error) {
            Zotero.logError?.(error);
            if (overlay.zitatlotseClosing) await showZitatlotseNotice(win, ui("PDF konnte nicht geöffnet werden: ", "Could not open PDF: ") + error.message);
            else report(ui("PDF konnte nicht geöffnet werden: ", "Could not open PDF: ") + error.message);
        } finally { openingQuotes.delete(key); }
    };
    let savedRequestNumber = 0;
    const loadSaved = async () => {
        let sequence = ++savedRequestNumber;
        let requestedLibrary = currentLibraryID;
        savedProgress.start();
        try {
            let data = await request("/saved/list", {library_id:requestedLibrary,query:savedSearch.value.trim()});
            if (sequence !== savedRequestNumber || requestedLibrary !== currentLibraryID) return;
            savedResults.replaceChildren();
            if (!data.results.length) {
                add(savedResults, "p", ui("Keine gespeicherten Zitate gefunden.", "No saved quotes found."));
                return;
            }
            for (let hit of data.results) {
                let card = add(savedResults, "div", undefined,
                    "border-top:1px solid var(--zqs-line);padding:14px 0;");
                add(card, "strong", hit.title + ui(" · PDF-Seite ", " · PDF page ") + hit.page);
                let quote = add(card, "p", "„" + hit.quote + "“",
                    "line-height:1.5;cursor:pointer;white-space:pre-wrap;");
                quote.setAttribute("title", ui("Doppelklick: Fundstelle im PDF öffnen", "Double-click: open passage in PDF"));
                quote.addEventListener("dblclick", () => openHit(hit));
                let note = add(card, "textarea", undefined, inputStyle + "min-height:72px;resize:vertical;");
                note.value = hit.note || "";
                note.setAttribute("placeholder", ui("Notiz zu diesem Zitat", "Note for this quote"));
                let actions = add(card, "div", undefined, rowStyle);
                let saveNote = add(actions, "button", ui("Notiz speichern", "Save note"), buttonStyle);
                saveNote.addEventListener("click", async () => {
                    saveNote.disabled = true;
                    try {
                        await request("/saved/note", {library_id:currentLibraryID,id:hit.id,note:note.value});
                        report(ui("Notiz gespeichert.", "Note saved."));
                    } catch (error) { report(ui("Notiz konnte nicht gespeichert werden: ", "Could not save note: ") + error.message); }
                    finally { saveNote.disabled = false; }
                });
                let copy = add(actions, "button", ui("Zitat kopieren", "Copy quote"), buttonStyle);
                copy.addEventListener("click", () => {
                    try { copyQuote(hit); }
                    catch (error) { report(ui("Zitat konnte nicht kopiert werden: ", "Could not copy quote: ") + error.message); }
                });
                let open = add(actions, "button", ui("Im PDF öffnen", "Open in PDF"), buttonStyle);
                open.addEventListener("click", () => openHit(hit));
                let remove = add(actions, "button", ui("Entfernen", "Remove"), buttonStyle);
                remove.addEventListener("click", async () => {
                    remove.disabled = true;
                    try {
                        await request("/saved/delete", {library_id:currentLibraryID,id:hit.id});
                        card.remove();
                        report(ui("Zitat entfernt.", "Quote removed."));
                    } catch (error) { report(ui("Zitat konnte nicht entfernt werden: ", "Could not remove quote: ") + error.message); }
                    finally { remove.disabled = false; }
                });
            }
        } catch (error) {
            if (sequence === savedRequestNumber) report(ui("Gespeicherte Zitate konnten nicht geladen werden: ",
                "Could not load saved quotes: ") + error.message);
        } finally { if (sequence === savedRequestNumber) savedProgress.stop(); }
    };
    let savedSearchTimer;
    savedSearch.addEventListener("input", () => {
        clearTimeout(savedSearchTimer);
        savedSearchTimer = setTimeout(loadSaved, 250);
    });
    const renderHits = (container, hits) => {
        if (!hits.length) {
            add(container, "p", ui("Keine ausreichend passende Originaltextstelle gefunden.",
                "No sufficiently relevant original passage found."));
            add(container, "p", ui(
                "Tipps: Suche mit zentralen Fachbegriffen oder Synonymen, formuliere die Frage kürzer und prüfe, ob die PDFs verarbeitet wurden und durchsuchbaren Text enthalten.",
                "Tips: Try key terms or synonyms, shorten the question, and check that the PDFs were processed and contain searchable text."),
                "color:var(--zqs-muted);line-height:1.45;");
            return;
        }
        for (let hit of hits) {
            let card = add(container, "div", undefined, "border-top:1px solid var(--zqs-line);padding:14px 0;");
            add(card, "strong", (hit.reference_number ? "[" + hit.reference_number + "] " : "") +
                hit.title + ui(" · PDF-Seite ", " · PDF page ") + hit.page);
            if (hit.recommended) add(card, "span", ui(" · Von KI ausgewählt", " · Selected by AI"),
                "color:var(--zqs-cyan);font-weight:700;");
            if (hit.stance) {
                if (hit.evidence_scope === "aspect") add(card, "small", ui(
                    "Aspektbeleg – zeigt einen Vorteil oder Nachteil, belegt aber nicht allein die Gesamtbewertung.",
                    "Aspect evidence – demonstrates a benefit or drawback, but does not establish the overall judgment."),
                    "display:block;margin-top:8px;color:var(--zqs-muted);line-height:1.45;");
                if (hit.point) add(card, "p", hit.point, "font-weight:700;line-height:1.45;");
                if (hit.reason) add(card, "p", hit.reason, "color:var(--zqs-muted);line-height:1.45;");
            }
            let quote = add(card, "p", "„" + hit.quote + "“",
                "line-height:1.5;cursor:pointer;white-space:pre-wrap;");
            quote.setAttribute("title", ui("Doppelklick: Fundstelle im PDF öffnen", "Double-click: open passage in PDF"));
            quote.addEventListener("dblclick", () => openHit(hit));
            let actions = add(card, "div", undefined, rowStyle);
            let copy = add(actions, "button", ui("Zitat kopieren", "Copy quote"), buttonStyle);
            copy.addEventListener("click", () => {
                try { copyQuote(hit); }
                catch (error) { report(ui("Zitat konnte nicht kopiert werden: ", "Could not copy quote: ") + error.message); }
            });
            let open = add(actions, "button", ui("Im PDF öffnen", "Open in PDF"), buttonStyle);
            open.addEventListener("click", async () => {
                open.disabled = true;
                try { await openHit(hit); } finally { open.disabled = false; }
            });
            let saveHit = add(actions, "button", ui("Zitat speichern", "Save quote"), buttonStyle);
            saveHit.addEventListener("click", async () => {
                saveHit.disabled = true;
                try {
                    if (hit.library_id !== currentLibraryID) throw new Error(ui(
                        "Die Bibliothek wurde gewechselt. Bitte erneut suchen.",
                        "The library changed. Search again."));
                    await request("/saved/add", hit);
                    saveHit.textContent = ui("Gespeichert", "Saved");
                    report(ui("Zitat gespeichert.", "Quote saved."));
                } catch (error) {
                    saveHit.disabled = false;
                    report(ui("Zitat konnte nicht gespeichert werden: ", "Could not save quote: ") + error.message);
                }
            });
        }
    };
    const addBubble = ({role, content, evidence}) => {
        let bubble = add(chatHistory, "div", content,
            "align-self:" + (role === "user" ? "flex-end" : "flex-start") +
            ";flex:none;box-sizing:border-box;min-width:0;max-width:90%;overflow-wrap:anywhere;padding:10px 12px;border-radius:10px;line-height:1.45;white-space:pre-wrap;background:" +
            (role === "user" ? "var(--zqs-primary);color:#fff;" : "var(--zqs-inset);color:var(--zqs-text);"));
        bubble.classList.add("zqs-chat-bubble");
        bubble.setAttribute("data-role", role);
        if (evidence) renderEvidenceDistribution(bubble, evidence, {compact:true});
    };
    const renderEvidence = (container, state, hits) => {
        let balance = state.evidence;
        add(container, "strong", ui("Belegprüfung: ", "Evidence assessment: ") + balance.claim, "display:block;margin:12px 0;");
        add(container, "small", ui("Bei einer Abwägung werden belegte Vorteile und Nachteile als Aspektbelege gekennzeichnet. Die Verteilung entscheidet nicht automatisch über die Gesamtbewertung.",
            "For trade-offs, demonstrated benefits and drawbacks are marked as aspect evidence. Their distribution does not automatically determine the overall judgment."),
            "display:block;color:var(--zqs-muted);line-height:1.5;");
        for (let [stance, label, color] of [["pro", ui("Pro – spricht für die Aussage", "Pro – favors the claim"), "#63e2a5"],
            ["contra", ui("Kontra – spricht gegen die Aussage", "Contra – opposes the claim"), "#ff8c9a"],
            ["neutral", ui("Neutral oder unklar", "Neutral or unclear"), "var(--zqs-muted)"]]) {
            if (stance === "neutral" && !state.showAll) continue;
            let group = add(container, "section", undefined, "margin:18px 0;", "zqs-evidence-" + stance);
            add(group, "h3", label + " · " + balance[stance], "color:" + color + ";margin:0 0 8px;font-size:17px;");
            let matches = hits.filter(hit => hit.stance === stance);
            if (matches.length) renderHits(group, matches);
            else add(group, "p", balance[stance] ? ui("Weitere Belege auf den anderen Ergebnisseiten.", "More evidence on other result pages.")
                : ui("Keine entsprechenden Belege gefunden.", "No corresponding evidence found."), "color:var(--zqs-muted);");
        }
        let summary = add(container, "div", undefined, "padding-top:16px;border-top:1px solid var(--zqs-border);", "zqs-evidence-balance");
        add(summary, "strong", ui("Verteilung der Pro-/Kontra-Fundstellen", "Distribution of supporting/opposing passages"));
        renderEvidenceDistribution(summary, balance, {barID:"zqs-evidence-bar"});
        add(summary, "small", evidenceCoverage(balance) + ui(". Neutral/unklar: ", ". Neutral/unclear: ") + balance.neutral +
            ui(". Die Prozentwerte beziehen sich auf Pro- und Kontra-Fundstellen.", ". Percentages refer to supporting and opposing passages."), "color:var(--zqs-muted);line-height:1.5;");
    };
    const placeCompletionMascot = () => {
        if (completionMascot.style.display === "none") {
            statusRow.classList.remove("zqs-status-with-mascot");
            return;
        }
        let size = 0;
        let right = 30;
        let top = "50%";
        let hasActivity = chatPanel.style.display !== "none" && activityPanel.open &&
            activityPanel.style.display !== "none" && doc.createRange;
        let layoutWidth = hasActivity ? activityList.offsetWidth : 0;
        if (layoutWidth > 0) {
            let bounds = activityList.getBoundingClientRect();
            let textRight = bounds.left;
            let range = doc.createRange();
            // Find the free area without reserving any width in the scrollable log.
            for (let item of activityList.children) {
                for (let part of item.children) {
                    range.selectNodeContents(part);
                    for (let line of range.getClientRects()) {
                        if (line.top < bounds.bottom && line.bottom > bounds.top) {
                            textRight = Math.max(textRight, line.right);
                        }
                    }
                }
            }
            // Text rectangles are scaled during the opening animation. Place the mascot in layout pixels.
            let freeWidth = bounds.width > 0 ? (bounds.right - textRight) * layoutWidth / bounds.width - 36 : 0;
            let layoutHeight = activityList.offsetHeight;
            size = Math.floor(Math.min(128, (layoutHeight - 8) / 1.112, freeWidth));
            right += Math.min(20, Math.max(0, freeWidth - size));
            top = activityList.offsetTop + layoutHeight / 2 + "px";
        }
        let inActivity = size >= 64;
        let target = inActivity ? activityPanel : statusRow;
        if (completionMascot.parentElement !== target) target.append(completionMascot);
        statusRow.classList.toggle("zqs-status-with-mascot", !inActivity);
        completionMascot.style.setProperty("--zqs-mascot-size", (inActivity ? size : 30) + "px");
        completionMascot.style.top = inActivity ? top : "50%";
        completionMascot.style.right = (inActivity ? right : 10) + "px";
    };
    const activityResizeObserver = win.ResizeObserver ? new win.ResizeObserver(placeCompletionMascot) : null;
    if (activityResizeObserver) activityResizeObserver.observe(activityList);
    else win.addEventListener?.("resize", placeCompletionMascot, {passive:true});
    const renderSearchTiming = state => {
        win.clearTimeout(searchTimingTimer);
        let timing = searchTimingLabel(state);
        if (searchTiming.textContent !== timing) searchTiming.textContent = timing;
        searchTiming.style.display = timing ? "block" : "none";
        if (state?.pending && Zotero.Prefs.get(SEARCH_TIME_PREF, true) !== false)
            searchTimingTimer = win.setTimeout(() => renderSearchTiming(state), 250);
    };
    const refreshSearchProgress = () => {
        let mode = chatPanel.style.display !== "none" ? "chat"
            : searchPanel.style.display !== "none" ? "direct" : null;
        let state = mode && getSearchSession(currentLibraryID, mode);
        renderSearchTiming(state);
        let busy = state && (state.pending || state.loadingMore);
        let finished = state && !busy && state.hits !== null;
        let reviewing = state?.pending && state.reviewTotal > 0;
        let nextMascot = showSearchMascot(busy ? state.mascot : null);
        if (mascot !== nextMascot) {
            resetMascotGaze();
            mascot = nextMascot;
        }
        searchVisual.style.display = busy ? "block" : "none";
        completionMascot.style.display = finished ? "grid" : "none";
        placeCompletionMascot();
        if (reviewing && state.reviewBatches?.total > 0)
            searchProgress.update(state.reviewBatches.completed, state.reviewBatches.total, false);
        else if (reviewing) searchProgress.update(state.reviewDone, state.reviewTotal);
        else if (busy) searchProgress.start();
        else searchProgress.stop();
    };
    const renderPagination = (mode, state, view) => {
        let nav = mode === "chat" ? chatPagination : searchPagination;
        nav.replaceChildren();
        let incomplete = state.progressive && !state.retrievalComplete;
        nav.style.display = view.count > 1 || incomplete ? "flex" : "none";
        if (incomplete) {
            add(nav, "small", ui("Zwischenergebnis: ", "Partial results: ") + state.scoredChunks + " / " + state.candidateCount +
                ui(" Kandidaten geprüft. Weitere Treffer sind möglich; angezeigte Seiten bleiben stabil.",
                   " candidates checked. More matches may follow; displayed pages keep their order."),
                "flex-basis:100%;text-align:center;color:var(--zqs-muted);");
            if (view.filtered) {
                let continueButton = add(nav, "button", ui("Weitere Kandidaten prüfen", "Check remaining candidates"), buttonStyle);
                continueButton.disabled = state.pending || state.loadingMore;
                continueButton.addEventListener("click", () => {
                    state.showAll = true;
                    notifySearchSession(currentLibraryID, mode);
                    let all = resultsView(state, mode);
                    goToResultsPage(mode, all.count);
                });
            }
        }
        if (view.count <= 1) return;
        const pageButton = (label, number, id) => {
            let button = add(nav, "button", label, buttonStyle, id);
            button.disabled = state.pending || state.loadingMore || number < 1 || number > view.count || number === view.number;
            if (number === view.number) {
                button.style.background = "var(--zqs-active)";
                button.setAttribute("aria-current", "page");
            }
            button.addEventListener("click", () => goToResultsPage(mode, number));
        };
        pageButton(ui("Zurück", "Previous"), view.number - 1, "zqs-" + mode + "-previous");
        let pages = view.count <= 7 ? Array.from({length:view.count}, (_, i) => i + 1)
            : [...new Set([1, view.number - 1, view.number, view.number + 1, view.count])]
                .filter(number => number >= 1 && number <= view.count).sort((a, b) => a - b);
        let previous = 0;
        for (let number of pages) {
            if (previous && number > previous + 1) add(nav, "span", "…");
            pageButton(String(number), number, "zqs-" + mode + "-page-" + number);
            previous = number;
        }
        pageButton(ui("Weiter", "Next"), view.number + 1, "zqs-" + mode + "-next");
        add(nav, "small", ui("Seite ", "Page ") + view.number +
            (view.exactCount ? ui(" von ", " of ") + view.count + " · " + view.total + ui(" Treffer", " results")
                : state.retrievalComplete === false ? ui(" · weitere Kandidaten verfügbar", " · more candidates available")
                    : ui(" · alle Kandidaten geprüft", " · all candidates checked")),
            "flex-basis:100%;text-align:center;color:var(--zqs-muted);");
    };
    const relevanceTiers = [
        ["highest", ui("Höchste Ähnlichkeit", "Highest similarity"), "#dc454b"],
        ["high", ui("Höhere Ähnlichkeit", "Higher similarity"), "#ee8c38"],
        ["medium", ui("Mittlere Ähnlichkeit", "Medium similarity"), "#ddbc48"],
        ["low", ui("Geringere Ähnlichkeit", "Lower similarity"), "#9aabc1"],
        ["lowest", ui("Geringste Ähnlichkeit", "Lowest similarity"), "#607088"],
        ["same", ui("Gleiche Ähnlichkeit", "Equal similarity"), "#7352c7"],
        ["unindexed", ui("Noch nicht bewertet", "Not scored yet"), "#d7d9e1"]
    ];
    const renderDocumentOverview = (mode, state) => {
        let container = mode === "chat" ? chatOverview : directOverview;
        let data = state.overview;
        let signature = [state.overviewPending, state.overviewError, state.overviewCategory, state.overviewPage].join("|");
        if (container.relevanceState === state && container.relevanceData === data && container.relevanceSignature === signature) return;
        container.relevanceState = state;
        container.relevanceData = data;
        container.relevanceSignature = signature;
        container.replaceChildren();
        container.style.display = data || state.overviewPending || state.overviewError ? "block" : "none";
        if (container.style.display === "none") return;
        add(container, "strong", ui("Geschätzte Dokumentrelevanz", "Estimated document relevance"), "font-size:17px;");
        if (state.overviewPending) {
            add(container, "p", ui("Vergleiche Dokumente mit der aktuellen Frage …", "Comparing documents with the current question…"));
            makeProgress(container).start();
            return;
        }
        if (state.overviewError) { add(container, "p", state.overviewError); return; }
        add(container, "p", data.query, "margin:10px 0 6px;overflow-wrap:anywhere;line-height:1.5;");
        add(container, "small", ui("Höchste Chunk-Ähnlichkeit je Dokument · relative Einteilung",
            "Highest chunk similarity per document · relative groups"), "display:block;color:var(--zqs-muted);margin-bottom:12px;");
        if (data.model) add(container, "small", ui("Modell: ", "Model: ") + data.model,
            "display:block;color:var(--zqs-muted);margin-bottom:8px;");
        let compatibility = data.model_compatibility;
        if (compatibility?.[uiLang()]) add(container, "p", compatibility[uiLang()],
            "padding:10px;border:1px solid var(--zqs-warning-border);border-radius:8px;background:var(--zqs-warning-bg);color:#ffd0bc;line-height:1.5;",
            "zqs-" + mode + "-relevance-warning");
        if (compatibility?.status === "incompatible") {
            add(container, "p", ui("Die Grafik wird erst mit einem geeigneten Embedding-Modell berechnet.",
                "The chart requires a suitable embedding model."));
            let settings = add(container, "button", ui("Embedding-Modell in Einstellungen ändern", "Change embedding model in Settings"), buttonStyle);
            settings.addEventListener("click", () => preferencesTab.click());
            return;
        }
        add(container, "small", ui("Die Farben vergleichen die Dokumente innerhalb dieses Suchbereichs. Der Ähnlichkeitswert ist keine Relevanzwahrscheinlichkeit.",
            "Colors compare documents within this search scope. Similarity is not a relevance probability."),
            "display:block;color:var(--zqs-muted);line-height:1.4;margin-bottom:12px;");
        if (Object.keys(data.language_queries || {}).length) {
            let formulations = add(container, "details", undefined, "margin:8px 0 12px;font-size:12px;color:var(--zqs-muted);");
            add(formulations, "summary", ui("Suchformulierungen nach Dokumentsprache", "Search queries by document language"), "cursor:pointer;");
            for (let [language, query] of Object.entries(data.language_queries))
                add(formulations, "p", language.toUpperCase() + ": " + query, "margin:6px 0;overflow-wrap:anywhere;");
            add(formulations, "small", ui("Ohne passende Sprachvariante wird die ursprüngliche Frage mit dem mehrsprachigen Modell verglichen.",
                "Without a matching language variant, the multilingual model compares the original question."));
        }
        if (data.duplicate_attachments) add(container, "small", data.total_attachments + ui(" PDF-Anhänge · ", " PDF attachments · ") +
            data.duplicate_attachments + ui(" identische Kopien zusammengefasst.", " identical copies grouped."),
            "display:block;color:var(--zqs-muted);margin-bottom:12px;", "zqs-" + mode + "-relevance-duplicates");
        if (!data.total_documents) {
            add(container, "p", ui("Keine PDFs in diesem Suchbereich.", "No PDFs in this search scope."));
            return;
        }
        let layout = add(container, "div", undefined, "display:flex;flex-wrap:wrap;gap:20px;align-items:flex-start;");
        let chartColumn = add(layout, "div", undefined, "flex:0 1 230px;min-width:0;max-width:100%;");
        const svgNode = (tag, attrs, parent) => {
            let node = doc.createElementNS("http://www.w3.org/2000/svg", tag);
            for (let [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
            parent.append(node);
            return node;
        };
        let chart = svgNode("svg", {viewBox:"0 0 220 220",width:220,height:220,role:"img",
            "aria-label":ui("Verteilung der Dokumentrelevanz", "Document relevance distribution")}, chartColumn);
        chart.style.cssText = "display:block;max-width:100%;height:auto;";
        let chartTitle = svgNode("title", {}, chart);
        chartTitle.textContent = data.total_documents + ui(" Dokumente im Suchbereich", " documents in scope");
        let radius = 80, circumference = 2 * Math.PI * radius, offset = 0;
        let animated = container.relevanceAnimated !== data;
        container.relevanceAnimated = data;
        let reduceMotion = win.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        for (let [id, label, color] of relevanceTiers) {
            let category = data.categories.find(c => c.id === id);
            if (!category?.count) continue;
            let length = circumference * category.count / data.total_documents;
            let visible = Math.max(0, length - (category.count === data.total_documents ? 0 : 2));
            let segment = svgNode("circle", {cx:110,cy:110,r:radius,fill:"none",stroke:color,
                "stroke-width":30,"stroke-dasharray":`${animated && !reduceMotion ? 0 : visible} ${circumference}`,
                "stroke-dashoffset":-offset,transform:"rotate(-90 110 110)"}, chart);
            segment.style.cssText = "cursor:pointer;transition:stroke-dasharray 650ms ease;";
            let tooltip = svgNode("title", {}, segment);
            tooltip.textContent = `${label}: ${category.count} (${category.percentage}%)`;
            segment.addEventListener("click", () => selectCategory(id));
            if (animated && !reduceMotion) win.requestAnimationFrame(() => win.requestAnimationFrame(() =>
                segment.setAttribute("stroke-dasharray", `${visible} ${circumference}`)));
            offset += length;
        }
        let count = svgNode("text", {x:110,y:106,"text-anchor":"middle",fill:"var(--zqs-text)","font-size":30,"font-weight":700}, chart);
        count.textContent = String(data.total_documents);
        let caption = svgNode("text", {x:110,y:130,"text-anchor":"middle",fill:"var(--zqs-muted)","font-size":13}, chart);
        caption.textContent = ui("Dokumente", "Documents");
        add(chartColumn, "small", data.scored_documents + " / " + data.total_documents + ui(" Dokumente bewertet", " documents scored"),
            "display:block;text-align:center;color:var(--zqs-muted);");
        let detail = add(layout, "div", undefined, "flex:1 1 260px;min-width:0;");
        let legend = add(detail, "div", undefined, "display:flex;flex-wrap:wrap;gap:6px;margin-bottom:14px;");
        const selectCategory = id => {
            state.overviewCategory = id;
            state.overviewPage = 1;
            notifySearchSession(currentLibraryID, mode);
        };
        const legendButton = (id, label, color) => {
            let button = add(legend, "button", undefined, buttonStyle + "gap:6px;font-size:12px;padding:6px 8px;",
                "zqs-" + mode + "-relevance-" + id);
            button.setAttribute("aria-pressed", String(state.overviewCategory === id));
            if (state.overviewCategory === id) button.style.background = "var(--zqs-inset)";
            if (color) add(button, "span", "", `display:inline-block;width:9px;height:9px;flex-shrink:0;border-radius:50%;background:${color};`);
            add(button, "span", label);
            button.addEventListener("click", () => selectCategory(id));
        };
        legendButton("all", ui("Alle", "All") + " · " + data.total_documents);
        for (let [id, label, color] of relevanceTiers) {
            let category = data.categories.find(c => c.id === id);
            if (category?.count) legendButton(id, `${label} · ${category.count} · ${category.percentage}%`, color);
        }
        let documents = data.documents.filter(d => state.overviewCategory === "all" || d.category === state.overviewCategory);
        let pages = Math.max(1, Math.ceil(documents.length / 5));
        state.overviewPage = Math.min(state.overviewPage, pages);
        let list = add(detail, "div", undefined, "display:flex;flex-direction:column;gap:9px;", "zqs-" + mode + "-relevance-documents");
        for (let document of documents.slice((state.overviewPage - 1) * 5, state.overviewPage * 5)) {
            let row = add(list, "div", undefined, "border-top:1px solid var(--zqs-line);padding-top:9px;line-height:1.4;");
            add(row, "strong", document.title, "display:block;font-size:13px;overflow-wrap:anywhere;");
            let meta = document.similarity === null ? ui("Noch keine Chunks bewertet", "No chunks scored yet")
                : ui("Ähnlichkeit: ", "Similarity: ") + document.similarity.toFixed(3) +
                    (document.page ? ui(" · Seite ", " · Page ") + document.page : "");
            if (document.duplicate_count) meta += " · " + (document.duplicate_count + 1) + ui(" identische Anhänge", " identical attachments");
            let actions = add(row, "div", undefined, "display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:5px;");
            add(actions, "small", meta, "color:var(--zqs-muted);");
            let open = add(actions, "button", ui("PDF öffnen", "Open PDF"), buttonStyle + "font-size:12px;padding:4px 8px;");
            open.addEventListener("click", async () => {
                try {
                    let keys = [...new Set([document.attachment_key, ...(document.attachment_keys || [])])];
                    let attachment = keys.map(key => Zotero.Items.getByLibraryAndKey(document.library_id, key))
                        .find(item => item?.isAttachment() && !item.deleted && item.libraryID === document.library_id);
                    if (!attachment) throw new Error(ui("PDF ist nicht mehr verfügbar.", "PDF is no longer available."));
                    await Zotero.Reader.open(attachment.id, {pageIndex:Math.max(0, (document.page || 1) - 1)});
                    closePanel();
                } catch (error) { report(error.message); }
            });
        }
        if (pages > 1) {
            let nav = add(detail, "nav", undefined, rowStyle + "margin-top:12px;justify-content:center;");
            for (let [label, delta] of [[ui("Zurück", "Previous"), -1], [ui("Weiter", "Next"), 1]]) {
                let button = add(nav, "button", label, buttonStyle, "zqs-" + mode + "-relevance-" + (delta < 0 ? "previous" : "next"));
                button.disabled = state.overviewPage + delta < 1 || state.overviewPage + delta > pages;
                button.addEventListener("click", () => {state.overviewPage += delta; notifySearchSession(currentLibraryID, mode);});
                if (delta > 0) nav.append(button);
                else add(nav, "span", state.overviewPage + " / " + pages);
            }
        }
    };
    let renderedActivity;
    const renderSearchStatus = (mode, state) => {
        let isChat = mode === "chat";
        if (isChat) {
            chatPlan.style.display = activeAIProvider === "chatgpt" || state.planLimit ? "flex" : "none";
            chatPlanText.textContent = state.planLimit ? ui("ChatGPT-Nutzungslimit erreicht", "ChatGPT usage limit reached")
                : ui("ChatGPT-Abo wird verwendet", "Using ChatGPT plan");
            activityEnabled.checked = showAIActivity;
            activityPanel.style.display = showAIActivity && (state.pending || state.activity.length) ? "block" : "none";
            if (activityPanel.open !== state.activityExpanded) activityPanel.open = state.activityExpanded;
            let lastActivity = state.activity.at(-1);
            let summary = ui("KI-Ablauf", "AI activity") + (lastActivity ? " · " + activityLabel(lastActivity)
                : state.pending ? ui(" · Anfrage wird gestartet …", " · Starting request…") : "");
            if (activitySummary.textContent !== summary) activitySummary.textContent = summary;
            let tokens = tokenUsageLabel(state.usage);
            if (activityUsage.textContent !== tokens) activityUsage.textContent = tokens;
            activityUsage.style.display = tokens ? "block" : "none";
            let activity = JSON.stringify(state.activity);
            if (renderedActivity !== activity) {
                let scrollTop = activityList.scrollTop;
                let followActivity = activityList.scrollHeight - scrollTop - activityList.clientHeight < 30;
                renderedActivity = activity;
                activityList.replaceChildren();
                for (let event of state.activity) {
                    let label = activityLabel(event);
                    if (!label) continue;
                    let item = add(activityList, "li", undefined, "margin:8px 0;line-height:1.5;overflow-wrap:anywhere;");
                    let seconds = Math.max(0, Math.floor(event.elapsed || 0));
                    add(item, "small", Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0") + " · ", "color:var(--zqs-muted);");
                    add(item, "span", label);
                    if (event.query) add(item, "div", (event.language && event.language !== "all" ? event.language + ": " : "") + event.query,
                        "color:var(--zqs-muted);font-size:13px;margin-top:2px;");
                }
                activityList.scrollTop = followActivity ? activityList.scrollHeight : scrollTop;
            }
        }
        if ((isChat ? chatPanel : searchPanel).style.display !== "none") {
            let message = state.status || ui("Bereit", "Ready");
            if (status.textContent !== message) report(message);
        }
        refreshSearchProgress();
    };
    let renderedMessages;
    const renderSearchSession = mode => {
        let isChat = mode === "chat";
        let state = getSearchSession(currentLibraryID, mode);
        let container = isChat ? chatResults : results;
        let view = resultsView(state, mode);
        state.viewPage = view.number;
        (isChat ? chatInput : query).value = state.draft;
        (isChat ? chatSend : search).disabled = state.pending || state.loadingMore;
        if (isChat) {
            chatMode.value = state.searchMode;
            chatMode.disabled = state.pending || state.loadingMore;
            chatInput.setAttribute("placeholder", state.searchMode === "evidence"
                ? ui("Aussage eingeben, z. B.: Modell X zeigt auf Datensatz Y Overfitting.", "Enter a claim, e.g.: Model X overfits on dataset Y.")
                : ui("Stelle eine Frage an deine Bibliothek", "Ask your library a question"));
            chatSend.textContent = state.searchMode === "evidence" ? ui("Belege suchen", "Find evidence") : ui("Frage senden", "Send question");
            let messagesChanged = renderedMessages !== state.messages;
            if (messagesChanged || chatHistory.children.length < state.messages.length) {
                let followChat = messagesChanged || chatHistory.scrollHeight - chatHistory.scrollTop - chatHistory.clientHeight < 30;
                if (messagesChanged) chatHistory.replaceChildren();
                renderedMessages = state.messages;
                for (let message of state.messages.slice(chatHistory.children.length)) addBubble(message);
                if (followChat) chatHistory.scrollTop = chatHistory.scrollHeight;
            }
            chatFilterRow.style.display = state.reviewed && state.hits !== null ? "flex" : "none";
            chatShowAll.checked = state.showAll;
            chatShowAll.disabled = state.pending || state.loadingMore;
        }
        container.replaceChildren();
        if (isChat && state.queries.length) add(container, "p", ui("Suchanfragen: ", "Search queries: ") +
            state.queries.map(([language, value]) => language + ": " + value).join(" · "),
            "color:var(--zqs-muted);line-height:1.5;");
        if (state.hits !== null) {
            if (isChat && state.evidence) renderEvidence(container, state, view.hits);
            else if (state.progressive && !state.retrievalComplete && !view.hits.length) add(container, "p", ui(
                "In diesem Zwischenstand noch keine passenden Zitate. Weitere Kandidaten sind noch ungeprüft.",
                "No matching quotes in this partial result yet. More candidates remain unchecked."));
            else if (view.filtered && !view.hits.length && state.hits.length) add(container, "p", ui(
                "Keine von der KI ausgewählten Zitate. Mit „Alle Treffer anzeigen“ kannst du die übrigen Fundstellen ansehen.",
                "No AI-selected quotes. Enable ‘Show all results’ to view the other passages."));
            else renderHits(container, view.hits);
            if (!isChat && !view.hits.length && state.retrievalComplete !== false) add(container, "small", ui(
                "Die Grafik zeigt ähnliche Dokumente; für Zitate muss auch eine ausreichend passende Textstelle vorliegen. Prüfe, ob die PDF verarbeitet wurde, und suche mit dem konkreten Zitat oder prägnanten Begriffen.",
                "The chart shows similar documents; quotes also require a sufficiently matching passage. Check that the PDF is processed, then search using the actual quotation or specific terms."),
                "display:block;line-height:1.5;color:var(--zqs-muted);");
            if (isChat && !state.reviewed && state.hits.length) add(container, "small", ui(
                "Lokale Treffer – keine KI-Auswahl verfügbar.", "Local results – no AI selection available."), "color:var(--zqs-muted);");
            if (isChat && state.progressive && state.showAll) add(container, "small", ui(
                "Nachgeladene Seiten werden lokal geprüft. Nur ausdrücklich markierte Stellen wurden von der KI ausgewählt.",
                "Additional pages are checked locally. Only explicitly marked passages were selected by AI."), "color:var(--zqs-muted);");
        }
        else if (!state.pending) add(container, "p", ui(
            "Hier erscheinen passende Textstellen aus dieser Bibliothek.",
            "Matching passages from this library will appear here."), "margin:0;color:var(--zqs-muted);");
        renderPagination(mode, state, view);
        renderDocumentOverview(mode, state);
        renderSearchStatus(mode, state);
    };
    onSessionChange = (id, mode, progressOnly) => {
        if (id !== currentLibraryID || overlay.zitatlotseClosing) return;
        if (progressOnly) renderSearchStatus(mode, getSearchSession(id, mode));
        else renderSearchSession(mode);
    };
    searchSessionListeners.add(onSessionChange);
    overlay.zitatlotseProviderChanged = () => renderSearchStatus("chat", getSearchSession(currentLibraryID, "chat"));
    chatInput.addEventListener("input", () => {
        getSearchSession(currentLibraryID, "chat").draft = chatInput.value;
    });
    chatMode.addEventListener("change", () => {
        let state = getSearchSession(currentLibraryID, "chat");
        if (state.pending || state.loadingMore) return;
        state.searchMode = chatMode.value;
        notifySearchSession(currentLibraryID, "chat");
    });
    query.addEventListener("input", () => {
        getSearchSession(currentLibraryID, "direct").draft = query.value;
    });
    chatReset.addEventListener("click", () => {
        let state = getSearchSession(currentLibraryID, "chat");
        if (state.jobID) request(state.jobEndpoint + "/cancel", {library_id:currentLibraryID,job_id:state.jobID,
            collection_id:state.scope.collection_id || 0}).catch(error => Zotero.logError(error));
        resetSearchSession(currentLibraryID, "chat");
        chatInput.focus();
    });
    searchReset.addEventListener("click", () => {
        resetSearchSession(currentLibraryID, "direct");
        query.focus();
    });
    chatShowAll.addEventListener("change", () => {
        let state = getSearchSession(currentLibraryID, "chat");
        state.showAll = chatShowAll.checked;
        state.viewPage = 1;
        notifySearchSession(currentLibraryID, "chat");
    });
    const loadNonEmptyResults = async (payload, libraryID, mode, state) => {
        let previousScored = -1;
        while (isCurrentSearchSession(libraryID, mode, state)) {
            let data = await request("/search", payload);
            if (!isCurrentSearchSession(libraryID, mode, state)) return null;
            if (!payload.search_id && data.rag_timing) state.ragTiming = data.rag_timing;
            if (data.results?.length || !data.has_more || data.retrieval_complete !== false) return data;
            if (!data.search_id || !Number.isInteger(data.scored_chunks) || data.scored_chunks <= previousScored)
                throw new Error(ui("Die Suche macht keinen Fortschritt. Bitte erneut suchen.",
                    "Search is not making progress. Please run it again."));
            previousScored = data.scored_chunks;
            state.status = ui("Durchsuche Bibliothek … ", "Searching library… ") + data.scored_chunks +
                " / " + data.candidate_count + ui(" Kandidaten geprüft", " candidates checked");
            notifySearchSession(libraryID, mode);
            // Empty windows are progress, not result pages. Keep the spinner
            // active until an actual quotation or a completed search is found.
            payload = {library_id:libraryID, collection_id:state.scope.collection_id || 0,
                search_id:data.search_id, offset:data.next_offset, limit:RESULTS_PER_PAGE};
        }
        return null;
    };
    const goToResultsPage = async (mode, number) => {
        let libraryAtStart = currentLibraryID;
        let state = getSearchSession(libraryAtStart, mode);
        let view = resultsView(state, mode);
        if (number < 1 || number > view.count || state.pending || state.loadingMore) return;
        if (view.filtered || state.resultPages[number]) {
            state.viewPage = number;
            notifySearchSession(libraryAtStart, mode);
            return;
        }
        if (!state.page?.id) return;
        state.loadingMore = true;
        state.status = ui("Lade Seite ", "Loading page ") + number + " …";
        notifySearchSession(libraryAtStart, mode);
        try {
            let offset = state.totalResults === null && state.resultPages[number - 1]
                ? state.resultPages[number - 1].next : (number - 1) * RESULTS_PER_PAGE;
            let data = await loadNonEmptyResults({library_id:libraryAtStart,
                collection_id:state.scope.collection_id || 0,search_id:state.page.id,offset,limit:RESULTS_PER_PAGE},
                libraryAtStart, mode, state);
            if (!data || !isCurrentSearchSession(libraryAtStart, mode, state)) return;
            if (!data.results.length && !data.has_more && state.resultPages[number - 1]) {
                state.resultPages[number - 1].hasMore = false;
                state.retrievalComplete = data.retrieval_complete !== false;
                state.scoredChunks = data.scored_chunks;
                state.candidateCount = data.candidate_count;
                state.viewPage = number - 1;
                state.status = ui("Suche abgeschlossen. Keine weiteren passenden Zitate.",
                    "Search complete. No further matching quotes.");
                return;
            }
            storeResultsPage(state, data, number);
            state.viewPage = number;
            state.status = ui("Seite ", "Page ") + number;
        } catch (error) {
            if (isCurrentSearchSession(libraryAtStart, mode, state)) {
                if (/abgelaufen|expired/i.test(error.message)) {
                    state.status = ui("Die Suche ist abgelaufen. Bitte erneut suchen.",
                        "The search expired. Run it again.");
                } else state.status = ui("Weitere Treffer konnten nicht geladen werden: ",
                    "Could not load more passages: ") + error.message;
            }
        } finally {
            state.loadingMore = false;
            if (isCurrentSearchSession(libraryAtStart, mode, state)) notifySearchSession(libraryAtStart, mode);
        }
    };
    const runChat = () => {
        let libraryAtStart = currentLibraryID;
        let search = submitLibraryQuestion(libraryAtStart, chatInput.value, {
            searchLanguage:activeSearchLanguage,
            onComplete:() => {
                let scrollUnchanged = panel.scrollTop === panelScrollAtStart && chatHistory.scrollTop === historyScrollAtStart;
                notifySearchSession(libraryAtStart, "chat");
                if (scrollUnchanged && libraryAtStart === currentLibraryID && chatPanel.style.display !== "none" && !overlay.zitatlotseClosing)
                    chatResults.scrollIntoView?.({block:"nearest",behavior:"smooth"});
            },
        });
        let panelScrollAtStart = panel.scrollTop;
        let historyScrollAtStart = chatHistory.scrollTop;
        return search;
    };
    chatSend.addEventListener("click", runChat);
    chatInput.addEventListener("keydown", event => {
        if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); runChat(); }
    });
    const runSearch = async () => {
        let question = query.value.trim();
        if (!question) { report(ui("Bitte einen Suchbegriff eingeben.", "Enter a search term.")); return; }
        let libraryAtStart = currentLibraryID;
        let state = getSearchSession(libraryAtStart, "direct");
        if (state.pending || state.loadingMore) return;
        state.draft = query.value;
        beginSearch(state);
        state.searchLanguage = activeSearchLanguage;
        clearDocumentOverview(state);
        state.hits = null;
        state.page = null;
        state.resultPages = {};
        state.totalResults = null;
        state.viewPage = 1;
        state.status = ui("Durchsuche Bibliothek …", "Searching library…");
        notifySearchSession(libraryAtStart, "direct");
        try {
            state.scope = await collectionSearchScope(libraryAtStart, libraryCollections.get(libraryAtStart) || 0);
            if (!isCurrentSearchSession(libraryAtStart, "direct", state)) return;
            let data = await loadNonEmptyResults({library_id:libraryAtStart,...state.scope,query:question,limit:20,
                search_language:state.searchLanguage},
                libraryAtStart, "direct", state);
            if (!data || !isCurrentSearchSession(libraryAtStart, "direct", state)) return;
            state.hits = data.results;
            state.page = {id:data.search_id,next:data.next_offset,hasMore:data.has_more};
            storeResultsPage(state, data);
            state.status = Number.isInteger(data.total_results)
                ? data.total_results + ui(" Fundstellen in dieser Bibliothek gefunden.", " passages found in this library.")
                : data.results.length + ui(" Fundstellen aus dieser Bibliothek angezeigt.", " passages shown from this library.");
            loadDocumentOverview(libraryAtStart, "direct", state, question);
        } catch (error) {
            if (isCurrentSearchSession(libraryAtStart, "direct", state))
                state.status = ui("Suche fehlgeschlagen: ", "Search failed: ") + error.message;
        } finally {
            state.searchFinishedAt = searchClock();
            state.pending = false;
            if (isCurrentSearchSession(libraryAtStart, "direct", state)) notifySearchSession(libraryAtStart, "direct");
        }
    };
    search.addEventListener("click", runSearch);
    query.addEventListener("keydown", event => { if (event.key === "Enter") runSearch(); });
    overlay.zitatlotseSetLibrary(libraryID);
    updateSelectedItem();
    overlay.zitatlotseShowTab(tab);
    health.click();
    loadSearchSettings();
    animateSearchWindow(overlay, shell, launchRect);
}

function createFloatingAssistant(win) {
    let doc = win.document;
    const add = (parent, tag, label, className) => {
        let node = element(doc, tag, label);
        if (className) node.classList.add(className);
        parent.append(node);
        return node;
    };
    let root = element(doc, "div");
    root.id = "zqs-floating-assistant";
    let launch = add(root, "button", undefined, "zqs-assistant-launch");
    launch.type = "button";
    launch.title = ui(
        "Mit Zitatlotse chatten. Doppelklick öffnet die vollständige Suche.",
        "Chat with Zitatlotse. Double-click to open the full search.");
    launch.setAttribute("aria-label", launch.title);
    launch.setAttribute("aria-expanded", "false");
    const focusLaunch = () => {
        launch.classList.add("zqs-assistant-restored-focus");
        launch.focus();
    };
    launch.addEventListener("blur", () => launch.classList.remove("zqs-assistant-restored-focus"));
    addMascotImage(launch, "meadow", "search-meadow.webp");
    let idleMascot = addWavingMascot(launch);
    const showSearchMascot = addSearchMascots(launch);
    showSearchMascot();
    let mini = add(root, "form", undefined, "zqs-mini-chat");
    mini.hidden = true;
    mini.setAttribute("aria-label", ui("Schnelle Suche", "Quick search"));
    let input = add(mini, "input");
    input.type = "text";
    input.placeholder = ui("Deine Frage …", "Your question…");
    input.setAttribute("aria-label", ui("Frage an die Bibliothek", "Question for the library"));
    let status = add(root, "p", "", "zqs-mini-status");
    status.id = "zqs-floating-assistant-status";
    status.setAttribute("role", "status");
    input.setAttribute("aria-describedby", status.id);
    let activeTiming = add(root, "p", "", "zqs-mini-status");
    let reply = add(root, "div", undefined, "zqs-mini-reply");
    reply.hidden = true;
    let replyText = add(reply, "div", "", "zqs-mini-reply-text");
    replyText.tabIndex = 0;
    replyText.setAttribute("aria-live", "polite");
    let replyTiming = add(reply, "p", "", "zqs-mini-reply-timing");
    let dismissReply = add(reply, "button", "×", "zqs-mini-reply-close");
    dismissReply.type = "button";
    dismissReply.title = ui("Antwort schließen", "Close answer");
    dismissReply.setAttribute("aria-label", dismissReply.title);
    const dismissedReplies = new WeakSet();
    let displayedReply = null;
    const showReply = answer => {
        if (answer === displayedReply) return;
        displayedReply = answer;
        reply.hidden = !answer;
        replyText.textContent = answer?.content.trim() || "";
        if (answer?.evidence) renderEvidenceDistribution(replyText, answer.evidence,
            {compact:true,barID:"zqs-mini-evidence-bar"});
    };
    dismissReply.addEventListener("click", () => {
        if (displayedReply) dismissedReplies.add(displayedReply);
        showReply(null);
        if (mini.hidden) focusLaunch();
        else input.focus();
    });
    const activeLibrary = () => selectedLibraryID(win.ZoteroPane) || Zotero.Libraries.userLibraryID;
    let libraryID;
    let clickTimer;
    let jumpAttempt = 0;
    let quickStatus = "";
    const hideInput = () => {
        mini.hidden = true;
        launch.setAttribute("aria-expanded", "false");
    };
    const resetInteraction = () => {
        win.clearTimeout(clickTimer);
        jumpAttempt++;
        quickStatus = "";
        hideInput();
    };
    const render = () => {
        if (root.hidden) return;
        let id = activeLibrary();
        if (id !== libraryID) {
            resetInteraction();
            libraryID = id;
        }
        let state = getSearchSession(id, "chat");
        let busy = state.pending || state.loadingMore;
        input.readOnly = busy;
        idleMascot.hidden = busy;
        showSearchMascot(busy ? state.mascot : null);
        if (input.value !== state.draft) input.value = state.draft;
        let lastActivity = state.activity.at(-1);
        let message = quickStatus || (state.pending
            ? (lastActivity && activityLabel(lastActivity)) || state.status
            : "");
        if (status.textContent !== message) status.textContent = message;
        let answer = !state.pending && state.hits !== null ? state.messages.at(-1) : null;
        showReply(answer?.role === "assistant" && answer.content.trim() && !dismissedReplies.has(answer) ? answer : null);
        let timing = searchTimingLabel(state);
        activeTiming.textContent = state.pending ? timing : "";
        replyTiming.textContent = displayedReply ? timing : "";
    };
    const refresh = (id, mode) => {
        if (mode === "chat" && (id === libraryID || id === activeLibrary())) render();
    };
    const toggle = () => {
        if (root.hidden || doc.getElementById("zqs-overlay")) return;
        render();
        if (!mini.hidden) { hideInput(); return; }
        mini.hidden = false;
        launch.setAttribute("aria-expanded", "true");
        input.focus();
    };
    const openFull = () => {
        win.clearTimeout(clickTimer);
        openSearchWindow(activeLibrary(), "chat", launch);
    };
    launch.addEventListener("click", event => {
        if (event.detail === 0) { toggle(); return; }
        if (event.detail > 1) return;
        win.clearTimeout(clickTimer);
        clickTimer = win.setTimeout(toggle, 350);
    });
    launch.addEventListener("dblclick", openFull);
    mini.addEventListener("keydown", event => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        hideInput();
        focusLaunch();
    });
    input.addEventListener("input", () => { getSearchSession(libraryID, "chat").draft = input.value; });
    mini.addEventListener("submit", async event => {
        event.preventDefault();
        let question = input.value.trim();
        let id = activeLibrary();
        let state = getSearchSession(id, "chat");
        if (!question || id !== libraryID || state.pending || state.loadingMore || mini.hidden || doc.getElementById("zqs-overlay")) return;
        quickStatus = "";
        let attempt = ++jumpAttempt;
        let canJump = () => attempt === jumpAttempt && !root.hidden &&
            !doc.getElementById("zqs-overlay") && activeLibrary() === id && isCurrentSearchSession(id, "chat", state);
        hideInput();
        focusLaunch();
        await submitLibraryQuestion(id, question, {searchMode:"auto"});
        if (!canJump()) return;
        if (state.hits === null) {
            quickStatus = state.status;
            render();
            return;
        }
        let matches = state.reviewed ? state.selectedHits ?? state.hits.filter(hit => hit.recommended === true) : state.hits;
        let hit = matches.find(candidate => Number(candidate.library_id) === Number(id) && candidate.attachment_key && candidate.quote);
        if (!hit) {
            quickStatus = ui("Keine passende Textstelle zum Öffnen gefunden.", "No matching passage to open.");
            render();
            return;
        }
        quickStatus = ui("Textstelle wird im PDF gesucht …", "Locating the passage in the PDF…");
        render();
        try {
            await openQuoteInPDF(hit, () => {
                if (attempt !== jumpAttempt) return;
                quickStatus = "";
                render();
            }, canJump);
        } catch (error) {
            if (!canJump()) return;
            quickStatus = error.message;
            render();
        }
    });
    searchSessionListeners.add(refresh);
    return {
        root,
        onMenuOpened() {
            resetInteraction();
            render();
        },
        onMenuClosed: render,
        updateLibrary() {
            if (libraryID !== activeLibrary()) render();
        },
        destroy() {
            resetInteraction();
            searchSessionListeners.delete(refresh);
            root.remove();
        },
        updateVisibility() {
            root.hidden = Zotero.Prefs.get(ASSISTANT_VISIBILITY_PREF, true) === false;
            if (root.hidden) resetInteraction();
            else render();
        },
    };
}

function destroyFloatingAssistant(win) {
    floatingAssistants.get(win)?.destroy();
    floatingAssistants.delete(win);
}

function renderSection({ body, item }) {
    try {
    body.replaceChildren();
    let doc = body.ownerDocument;
    let box = element(doc, "div");
    box.style.cssText = "display:block;width:100%;max-width:100%;min-width:0;box-sizing:border-box;padding:10px;overflow:hidden;";
    let info = element(doc, "div", item
        ? ui("Ausgewählt: ", "Selected: ") + (item.getField("title") || item.attachmentFilename || item.key)
        : ui("Bitte links einen Eintrag oder eine PDF-Datei auswählen.", "Select an item or PDF on the left."));
    info.style.cssText = "white-space:normal;overflow-wrap:anywhere;margin-bottom:10px;line-height:1.35;";
    let status = element(doc, "div", ui("Bereit", "Ready"));
    status.style.cssText = "white-space:normal;overflow-wrap:anywhere;line-height:1.35;margin-top:8px;";
    let single = element(doc, "button", item?.isAttachment() ? ui("Diese PDF verarbeiten", "Process this PDF")
        : ui("Diesen Eintrag verarbeiten", "Process this item"));
    single.style.cssText = "appearance:none;-moz-appearance:none;display:flex;align-items:center;justify-content:center;width:100%;max-width:100%;min-height:42px;box-sizing:border-box;background:#5b36bf;color:white;font-weight:700;line-height:1.25;text-align:center;padding:10px;border:0;border-radius:7px;margin:0 0 8px;cursor:pointer;white-space:normal;box-shadow:0 2px 6px #24134d55;";
    centerButton(single);
    single.disabled = !item || (!item.isRegularItem() && !item.isAttachment());
    let scan = element(doc, "button", ui("Alle neuen/geänderten PDFs verarbeiten", "Process all new/changed PDFs"));
    scan.style.cssText = "appearance:none;-moz-appearance:none;display:flex;align-items:center;justify-content:center;width:100%;max-width:100%;min-height:42px;box-sizing:border-box;background:#ffbf47;color:#292132;font-weight:700;line-height:1.25;text-align:center;padding:9px 10px;border:0;border-radius:7px;margin:0 0 8px;white-space:normal;cursor:pointer;";
    centerButton(scan);
    let search = element(doc, "button", ui("KI-Suche öffnen", "AI search"));
    search.style.cssText = "appearance:none;-moz-appearance:none;display:flex;align-items:center;justify-content:center;width:100%;max-width:100%;min-height:38px;box-sizing:border-box;padding:8px;line-height:1.25;text-align:center;white-space:normal;cursor:pointer;";
    centerButton(search);
    box.append(info, single, scan, search, status);
    let paneProgress = makeProgress(box);
    single.addEventListener("click", async () => {
        single.disabled = true;
        paneProgress.start();
        status.textContent = ui("Eintrag wird verarbeitet …", "Processing item…");
        try {
            let summary = await indexItem(item, message => { status.textContent = message; });
            status.textContent = summaryText(summary);
        } catch (error) {
            status.textContent = ui("Fehler: ", "Error: ") + error.message;
        } finally { single.disabled = false; paneProgress.stop(); }
    });
    scan.addEventListener("click", async () => {
        let libraryID = selectedLibraryID();
        if (!libraryID) { status.textContent = ui("Bitte eine Bibliothek auswählen.", "Select a library."); return; }
        scan.disabled = true;
        paneProgress.start();
        status.textContent = ui("Bibliothek wird geprüft …", "Checking library…");
        try {
            let summary = await indexLibrary(libraryID, (current, message, total) => {
                paneProgress.update(current.pdfs, total);
                status.textContent = message || current.checked + ui(" PDFs geprüft; ", " PDFs checked; ") +
                    current.indexed + ui(" verarbeitet …", " processed…");
            });
            status.textContent = summaryText(summary, true);
        } catch (error) {
            status.textContent = ui("Fehler: ", "Error: ") + error.message;
        } finally { scan.disabled = false; paneProgress.stop(); }
    });
    search.addEventListener("click", () => openSearchWindow(item?.libraryID, "chat", search));
    body.append(box);
    } catch (error) {
        body.textContent = ui("Zitatlotse konnte diesen Eintrag nicht anzeigen: ",
            "Zitatlotse could not display this item: ") + error.message;
        Zotero.logError(error);
    }
}

function startup({ rootURI }) {
    pluginRoot = rootURI;
    serviceStopping = false;
    registerProcessingColumn().catch(error => Zotero.logError(error));
    ensureLocalService().catch(error => Zotero.logError(error));
    // Recover after a full supervisor loss while Zotero remains open.
    serviceHeartbeat = setInterval(() => {
        if (!serviceStopping && runtimeState.phase !== "failed") ensureLocalService().catch(error => Zotero.logError(error));
        refreshProcessingColumn();
    }, 30000);
    for (let win of Zotero.getMainWindows()) onMainWindowLoad({ window: win });
    registeredSection = Zotero.ItemPaneManager.registerSection({
        paneID: "quote-search-section",
        pluginID: PLUGIN_ID,
        header: { l10nID: "zitatfinder-section", icon: pluginRoot + "search.svg" },
        sidenav: { l10nID: "zitatfinder-sidenav", icon: pluginRoot + "search.svg" },
        bodyXHTML: '<html:div style="padding:10px">' + ui("Eintrag auswählen, um PDFs zu verarbeiten.",
            "Select an item to process PDFs.") + '</html:div>',
        onInit: ({ body, item, setEnabled }) => {
            setEnabled(true);
            let section = body.closest("collapsible-section");
            if (section) section.open = true;
            renderSection({ body, item });
        },
        onItemChange: ({ body, item, setEnabled }) => {
            setEnabled(true);
            renderSection({ body, item });
        },
        onRender: renderSection,
        onToggle: renderSection,
    });
    observerID = Zotero.Notifier.registerObserver({
        notify: async (event, type, ids) => {
            if (type !== "item" || !["add", "modify"].includes(event)) return;
            for (let id of ids) {
                try {
                    let changed = Zotero.Items.get(id);
                    let parent = changed?.isAttachment() && changed.parentID
                        ? Zotero.Items.get(changed.parentID) : changed;
                    await indexItem(parent);
                } catch (error) { Zotero.logError(error); }
            }
        },
    }, ["item"], PLUGIN_ID);
}

function shutdown() {
    serviceStopping = true;
    if (serviceHeartbeat) clearInterval(serviceHeartbeat);
    if (processingRefreshTimer) clearTimeout(processingRefreshTimer);
    if (processingFetchTimer) clearTimeout(processingFetchTimer);
    processingRefreshTimer = processingFetchTimer = null;
    processingRecords.clear();
    processingPending.clear();
    processingBusy.clear();
    processingErrors.clear();
    processingChildLoads.clear();
    processingRowJobs.clear();
    if (registeredProcessingColumn) Zotero.ItemTreeManager.unregisterColumn(registeredProcessingColumn);
    registeredProcessingColumn = null;
    runtimeListeners.clear();
    searchSessions.clear();
    searchSessionListeners.clear();
    for (let win of floatingAssistants.keys()) destroyFloatingAssistant(win);
    if (observerID) Zotero.Notifier.unregisterObserver(observerID);
    if (registeredSection) Zotero.ItemPaneManager.unregisterSection(registeredSection);
    for (let win of Zotero.getMainWindows()) onMainWindowUnload({ window: win });
}

function isZitatlotseSectionButton(button) {
    let pane = button?.dataset?.pane;
    // Zotero namespaces paneID with the plugin ID; use its returned ID and legacy suffix.
    return typeof pane === "string" && (pane === registeredSection ||
        pane === "quote-search-section" || pane.endsWith("-quote-search-section") ||
        button.dataset.l10nId === "zitatfinder-sidenav");
}

function syncSidenavSearchButtons(win) {
    let doc = win.document;
    let sidenavs = [...(doc.querySelectorAll?.("item-pane-sidenav") || [])];
    let visible = node => {
        if (!node || node.hidden || node.parentElement?.hidden) return false;
        let rects = node.getClientRects?.();
        if (rects && !rects.length) return false;
        let style = win.getComputedStyle?.(node);
        return style?.display !== "none" && style?.visibility !== "hidden";
    };
    let host = sidenavs.find(visible);
    for (let sidenav of sidenavs) {
        // Keep the processing section, but remove its larger navigation icon from the UI.
        let nativeButtons = [...(sidenav.querySelectorAll?.('.btn[data-pane]') || []),
            ...(sidenav.shadowRoot?.querySelectorAll('.btn[data-pane]') || [])];
        for (let button of nativeButtons.filter(isZitatlotseSectionButton)) {
            let wrapper = button.closest?.(".pin-wrapper") || button.parentElement || button;
            wrapper.classList.add("zqs-native-sidenav-hidden");
            button.setAttribute("aria-hidden", "true");
            button.tabIndex = -1;
        }
        let quick = sidenav.querySelector(".zqs-quick-search");
        if (!quick && sidenav === host) {
            quick = doc.createElementNS(HTML, "button");
            quick.className = "zqs-quick-search";
            quick.type = "button";
            quick.title = ui("Zitatlotse: KI-Suche öffnen", "Zitatlotse: AI search");
            quick.setAttribute("aria-label", quick.title);
            quick.style.cssText = "appearance:none;box-sizing:border-box;width:32px;height:32px;" +
                "margin:4px auto;padding:3px;border:0;border-radius:6px;cursor:pointer;" +
                "background-color:transparent;background-position:center;background-repeat:no-repeat;" +
                "background-size:24px 24px;flex:none;";
            quick.style.backgroundImage = 'url("' + pluginRoot + 'search.svg")';
            quick.addEventListener("click", event => {
                if (event.button !== 0) return;
                event.preventDefault();
                event.stopPropagation();
                if (Date.now() - lastPanelCloseAt < 300) return;
                animateOpenButton(quick);
                openSearchWindow(selectedLibraryID() || Zotero.Libraries.userLibraryID, "chat", quick);
            });
            let locate = sidenav.querySelector('.btn[data-action="locate"]')?.parentElement;
            sidenav.insertBefore(quick, locate || sidenav.querySelector("popupset") || null);
        }
        if (!quick) continue;
        let showQuick = sidenav === host;
        let display = showQuick ? "flex" : "none";
        if (quick.style.display !== display) quick.style.display = display;
        quick.tabIndex = showQuick ? 0 : -1;
    }
}

function onMainWindowLoad({ window }) {
    window.MozXULElement.insertFTLIfNeeded("zitatfinder.ftl");
    let doc = window.document;
    ensureWindowStyles(doc);
    if (!floatingAssistants.has(window)) {
        let assistant = createFloatingAssistant(window);
        floatingAssistants.set(window, assistant);
        doc.documentElement.append(assistant.root);
        assistant.updateVisibility();
    }
    let syncQueued = false;
    let scheduleSync = () => {
        if (syncQueued) return;
        syncQueued = true;
        setTimeout(() => {
            syncQueued = false;
            syncSidenavSearchButtons(window);
            floatingAssistants.get(window)?.updateLibrary();
        }, 50);
    };
    scheduleSync();
    if (window.MutationObserver && doc.documentElement) {
        window.ZitatlotseSidenavObserver = new window.MutationObserver(scheduleSync);
        window.ZitatlotseSidenavObserver.observe(doc.documentElement, {
            childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "style", "disabled", "aria-selected"],
        });
    }
    let tools = doc.getElementById("toolsMenu");
    if (!tools) return;
    doc.getElementById("zitatlotse-menubar")?.remove();
    let menu = doc.createElementNS(XUL, "menu");
    menu.id = "zitatlotse-menubar";
    menu.setAttribute("label", "Zitatlotse");
    let popup = doc.createElementNS(XUL, "menupopup");
    for (let [label, tab] of [[ui("KI-Suche öffnen", "AI search"), "chat"],
        [ui("Direkte Suche", "Direct search"), "search"],
        [ui("Gespeicherte Zitate", "Saved quotes"), "saved"],
        [ui("Verbindungen …", "Connections…"), "settings"],
        [ui("Einstellungen …", "Settings…"), "preferences"]]) {
        let entry = doc.createElementNS(XUL, "menuitem");
        entry.setAttribute("label", label);
        entry.addEventListener("command", () => openSearchWindow(selectedLibraryID() || Zotero.Libraries.userLibraryID, tab));
        popup.appendChild(entry);
    }
    menu.appendChild(popup);
    tools.after(menu);
}

function onMainWindowUnload({ window }) {
    destroyFloatingAssistant(window);
    window.document.getElementById("zqs-notice-overlay")?.zitatlotseCloseNotice();
    window.ZitatlotseSidenavObserver?.disconnect();
    delete window.ZitatlotseSidenavObserver;
    for (let button of window.document.querySelectorAll?.(".zqs-quick-search") || []) button.remove();
    let overlay = window.document.getElementById("zqs-overlay");
    if (overlay?.zitatlotseClose) overlay.zitatlotseClose();
    else overlay?.remove();
    window.document.getElementById("zitatlotse-menubar")?.remove();
    window.document.getElementById("zqs-progress-style")?.remove();
    window.document.getElementById("zqs-window-style")?.remove();
    window.document.documentElement.removeAttribute(MASCOT_ACCESS_ATTRIBUTE);
    window.document.querySelector('[href="zitatfinder.ftl"]')?.remove();
}

function install() {}
function uninstall() {}
