// Exercise the Zotero startup path: fresh XPI, cached runtime, updates and retry.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path').win32;
const version = JSON.parse(fs.readFileSync('plugin/manifest.json','utf8')).version;
const meta = {version,platform:'win-x64',runtime_sha256:'a'.repeat(64),backend_sha256:'b'.repeat(64)};
const setupScript = 'fixture setup script';
const bootstrap = fs.readFileSync('plugin/bootstrap.js','utf8');
const root = 'C:\\Users\\Test\\.zitatlotse';
function harness(options={}) {
    let live=options.live || false, launches=[], files=new Map(), fail=options.fail;
    const splitMeta = options.split ? {...meta, runtime_url:'https://github.com/fixture.zip', runtime_size:123} : meta;
    let promptCount = 0;
    const localZip = 'C:\\Users\\Test\\Downloads\\windows-x64-runtime.zip';
    const addonPath = 'C:\\Users\\Test\\Zotero Profile\\extensions\\quote-search@local.example.xpi';
    const marker={...meta,executable:path.join(root,'runtime',meta.runtime_sha256.slice(0,16),'pythonw.exe'),
        launcher:path.join(root,'backend','launcher.py')};
    if(options.cached) files.set(path.join(root,'installation.json'),marker);
    if(options.runtimeReady) files.set(path.join(path.dirname(marker.executable),'.complete'),meta.runtime_sha256);
    let stops = 0, dropNextLaunch = options.dropNextLaunch;
    const searches = [];
    const context=vm.createContext({
        APP_STARTUP:1, APP_SHUTDOWN:2, ADDON_ENABLE:3, ADDON_INSTALL:5, ADDON_UPGRADE:7, ADDON_DOWNGRADE:8,
        crypto:{randomUUID:()=> '10000000-0000-4000-8000-000000000001'},
        setTimeout: callback => callback(), PathUtils:{join:path.join},
        IOUtils:{makeDirectory:async()=>{},exists:async file=>file!==addonPath || !options.archiveMissing,readJSON:async file=>{
            if(!files.has(file)) throw new Error('missing'); return files.get(file);
        },readUTF8:async file=>files.get(file),stat:async file=>({size:files.get(file)?.length || 0}),
        writeJSON:async(file,data)=>files.set(file,data),writeUTF8:async(file,data)=>files.set(file,data)},
        Services:{appinfo:{processID:12345},prompt:{
            confirmEx(){ promptCount++; return options.choice ?? 0; },
        },io:{newURI:()=>({scheme:'jar',QueryInterface:()=>({JARFile:{QueryInterface:()=>({file:{path:addonPath}})}})})}},
        Zotero:{isWin:true,locale:'en-US',getMainWindows:()=>options.split ? [{browsingContext:{}}] : [],logError(){},
            ItemPaneManager:{registerSection:()=>null},File:{
                getResourceAsync:async()=>{throw new Error('File read operation failed');},
                getContentsAsync:async()=>{throw new Error('File read operation failed');},
            },
            HTTP:{request:async(method,url,requestOptions)=>{
                // Real Zotero HTTP rejects installed jar: URLs containing @ before setup starts.
                if(url.startsWith('jar:'))throw new Error('NS_ERROR_FAILURE [nsIURI.username]');
                if(url.endsWith('/health')) assert.equal(requestOptions.noCache, true);
                if(url.endsWith('/search')) searches.push({method,body:requestOptions.body,live:Boolean(live)});
                if(!live){const error=new Error('connection refused'); error.status=0; throw error;}
                if(url.endsWith('/service/stop')) {
                    live=false;
                    return {responseText:'{"ok":true}'};
                }
                if(url.endsWith('/chat/status')) {
                    assert.equal(requestOptions.errorDelayMax,0,'Zotero must not replay loopback errors');
                    if(options.statusTimeout) {
                        assert.equal(requestOptions.headers['X-Zitatlotse-Request-Id'], '10000000000040008000000000000001');
                        throw new Error('Request timed out after 5000 ms');
                    }
                    throw Object.assign(new Error('HTTP POST failed with status code 400'),{status:400,
                        xmlhttp:{responseText:JSON.stringify({error:'Suche abgelaufen',error_code:'search_expired'})}});
                }
                return {responseText:JSON.stringify({ok:true,service:options.foreign?'other-app':'zitatlotse',version:live==='old'?'0.26.3':version})};}}},
        Components:{interfaces:{},classes:{
            '@mozilla.org/filepicker;1':{createInstance:()=>({
                init(){},appendFilter(){},open(callback){callback(options.cancelPicker ? 1 : 0);},
                returnOK:0, file:{path:localZip},
            })},
            '@mozilla.org/process/environment;1':{getService:()=>({get:name=>({USERPROFILE:'C:\\Users\\Test',SystemRoot:'C:\\Windows'})[name]||''})},
            '@mozilla.org/file/local;1':{createInstance:()=>({initWithPath(file){this.path=file;},exists:()=>true})},
            '@mozilla.org/process/util;1':{createInstance:()=>({init(file){this.executable=file.path;},
                get isRunning(){return this.executable.endsWith('pythonw.exe') && Boolean(live);},
                kill(){stops++;live=false;},
                runwAsync(args, _length, observer){
                    launches.push({executable:this.executable,args,startHidden:this.startHidden,noShell:this.noShell});
                    if(this.executable.endsWith('powershell.exe')) {
                        const status=args[args.indexOf('-StatusPath')+1];
                        files.set(status,{phase:fail?'failed':'ready',percent:fail?0:100,error:fail?'disk full':''});
                        if(!fail)files.set(path.join(root,'installation.json'),marker);
                    } else {
                        live=fail || dropNextLaunch ? false : options.afterLaunchVersion || true;
                        dropNextLaunch=false;
                    }
                    if (!options.observerMissing) observer.observe({exitValue:fail?1:0},'process-finished');
                }})}
        }}
    });
    vm.runInContext(bootstrap.replace('const BUNDLED_RUNTIME = null;',
        'const BUNDLED_RUNTIME = '+JSON.stringify({manifest:splitMeta,setupScript})+';'),context);
    vm.runInContext('pluginRoot="jar:file:///C:/Users/Test/Zotero%20Profile/extensions/quote-search@local.example.xpi!/"',context);
    return {context,launches,files,addonPath,searches,localZip,get promptCount(){return promptCount;},get stops(){return stops;},
        setFail(value){fail=value;},stop(){live=false;},
        run:()=>vm.runInContext('ensureLocalService()',context)};
}
(async()=>{
    const confirmed=harness({split:true});
    await Promise.all([confirmed.run(),confirmed.run()]);
    assert.equal(confirmed.promptCount,1,'Concurrent requests share one download prompt');
    assert.ok(confirmed.launches[0].args.includes('-DownloadRuntime'));
    const declined=harness({split:true,choice:1});
    await assert.rejects(declined.run(),/set up the local runtime/);
    assert.equal(declined.launches.length,0,'Declining does not invoke the installer');
    const selected=harness({split:true,choice:2});
    await selected.run();
    assert.deepEqual(Array.from(selected.launches[0].args.slice(-2)),['-RuntimeArchive',selected.localZip]);
    const cancelled=harness({split:true,choice:2,cancelPicker:true});
    await assert.rejects(cancelled.run(),/set up the local runtime/);
    assert.equal(cancelled.launches.length,0);
    const reusable=harness({split:true,runtimeReady:true});
    await reusable.run();
    assert.equal(reusable.promptCount,0,'A backend update reuses the already installed Python runtime');
    assert.ok(!reusable.launches[0].args.includes('-DownloadRuntime'));
    for (const reason of ['ADDON_INSTALL', 'ADDON_UPGRADE', 'ADDON_DOWNGRADE']) {
        const test = harness({split:true,runtimeReady:true});
        vm.runInContext('onMainWindowLoad = () => {}', test.context);
        vm.runInContext(`startup({rootURI:pluginRoot}, ${reason})`,test.context);
        assert.ok(vm.runInContext('serviceLaunchPromise',test.context), `${reason} starts without a search`);
        await vm.runInContext('serviceLaunchPromise',test.context);
        assert.equal(test.launches.length,2);
        assert.equal(test.promptCount,0);
    }
    let test=harness();
    vm.runInContext('startup({rootURI:pluginRoot}, APP_STARTUP)',test.context);
    await vm.runInContext('serviceLaunchPromise',test.context);
    assert.equal(test.launches.length,2,'Zotero starts the installer and one supervisor before the first question');
    await Promise.all([test.run(),test.run(),test.run()]);
    assert.equal(test.launches.length,2,'Concurrent requests reuse the service started with Zotero');
    assert.ok(test.launches[0].executable.endsWith('powershell.exe'));
    assert.equal(test.launches[0].startHidden,true,'Windows must suppress the console before the executable starts');
    assert.equal(test.launches[0].noShell,true,'Launch the helper directly, without a shell window');
    assert.equal(test.launches[0].args[test.launches[0].args.indexOf('-WindowStyle')+1],'Hidden');
    assert.ok(test.launches[0].args.includes(test.addonPath));
    assert.ok(test.launches[0].args.includes('-PrepareOnly'),'The installer must not leave a detached process');
    assert.equal(test.files.get(path.join(root,'setup-'+version+'.ps1')),setupScript,
        'Setup uses the embedded script even if Zotero cannot read add-on resources');
    assert.deepEqual(Array.from(test.launches[1].args.slice(-3)),['--supervise','--owner-pid','12345']);
    assert.equal(vm.runInContext('runtimeState.phase',test.context),'ready');
    await test.run(); assert.equal(test.launches.length,2,'A ready service is reused');
    test.stop();
    await assert.rejects(vm.runInContext('getServiceJSON("/status")',test.context),/Send a new question/);
    assert.equal(test.launches.length,2,'A passive index/status request does not wake the service');
    await vm.runInContext('startSearchService().then(()=>request("/search", {library_id:1,query:"restart regression"}))',test.context);
    assert.deepEqual(test.searches.map(search=>[search.method,JSON.parse(search.body).query,search.live]),[
        ['POST','restart regression',true],
    ],'A new question starts the worker before submitting the query');
    assert.equal(test.launches.length,3);
    assert.ok(test.launches[2].executable.endsWith('pythonw.exe'),'Reboot/cold start uses bundled Python directly');
    assert.equal(test.launches[2].startHidden,true,'Cached-runtime starts also stay hidden');
    assert.equal(test.launches[2].noShell,true);
    assert.ok(!test.launches[2].executable.includes('.venv'),'No external Python environment');
    vm.runInContext('shutdown()',test.context);
    assert.equal(test.stops,1,'Shutdown tells its tracked supervisor to leave');
    await assert.rejects(test.run(),/shutting down/);
    test=harness({cached:true});
    vm.runInContext('startup({rootURI:pluginRoot}, APP_STARTUP)',test.context);
    await vm.runInContext('serviceLaunchPromise',test.context);
    vm.runInContext('shutdown({}, APP_SHUTDOWN)',test.context);
    assert.equal(test.stops,0,'The supervisor observes app exit and shuts down its worker itself');
    await assert.rejects(test.run(),/shutting down/);
    test=harness({cached:true}); await test.run();
    assert.equal(test.launches.length,1); assert.ok(test.launches[0].executable.endsWith('pythonw.exe'));
    test=harness({cached:true,dropNextLaunch:true});
    await Promise.all([test.run(),test.run()]);
    assert.equal(test.launches.length,2,'An early launcher exit gets one shared retry');
    test=harness({cached:true,live:true});
    test.stop(); // The connection drops while Zotero is polling a running job.
    await assert.rejects(vm.runInContext(
        'request("/chat/status", {library_id:1,job_id:"old-job"}, {timeout:5000})',test.context),
        error=>error.code==='local_service_unavailable','Polling does not restart a failed worker');
    assert.equal(test.launches.length,0);
    const timeout=harness({cached:true,live:true,statusTimeout:true});
    await assert.rejects(vm.runInContext(
        'request("/chat/status", {library_id:1,job_id:"fixture-private-job"}, {timeout:5000})',timeout.context),
        error=>error.code==='local_service_timeout','A timeout is distinct from a failed connection');
    const logged=timeout.files.get(path.join(root,'client-diagnostics.jsonl'));
    assert.equal(JSON.parse(logged).reason,'timeout');
    assert.equal(JSON.parse(logged).timeout_ms,5000);
    assert.doesNotMatch(logged,/fixture-private-job/);
    await vm.runInContext('startSearchService()',test.context);
    await assert.rejects(vm.runInContext(
        'request("/chat/status", {library_id:1,job_id:"old-job"}, {timeout:5000})',test.context),
        error=>error.code==='search_expired' && error.message==='Suche abgelaufen',
        'An expired job on the new worker is not reported as service downtime');
    assert.equal(test.launches.length,1);
    await test.run();
    assert.equal(test.launches.length,1,'The recovered service stays available');
    await vm.runInContext('stopLocalService()',test.context);
    assert.equal(vm.runInContext('runtimeState.phase',test.context),'sleeping');
    vm.runInContext('startup({rootURI:pluginRoot}, 3)',test.context);
    await assert.rejects(vm.runInContext('getServiceJSON("/settings")',test.context),/new question to wake/);
    assert.equal(test.launches.length,1,'Manual stop survives settings checks and add-on reactivation in the same session');
    await vm.runInContext('startSearchService()',test.context);
    assert.equal(test.launches.length,2,'A new question wakes the stopped service');
    test=harness({observerMissing:true}); await test.run();
    assert.equal(vm.runInContext('runtimeState.phase',test.context),'ready',
        'The verified installation marker releases startup without an installer-exit callback');
    const status=await vm.runInContext('serviceRequest("GET", "/status", {timeout:5000})',test.context);
    assert.ok(status.responseText, 'Dependent settings/index requests are no longer blocked');
    test=harness({observerMissing:true,afterLaunchVersion:'old'});
    await assert.rejects(test.run(), /did not start/, 'An older healthy worker must not release the start barrier');
    const delayed={observerMissing:true,afterLaunchVersion:'old'};
    test=harness(delayed);
    vm.runInContext('let clockTicks=0; Date.now=()=>clockTicks+=31000;',test.context);
    await assert.rejects(test.run(), /did not start/, 'Starting is bounded to one minute');
    delayed.afterLaunchVersion=undefined;
    await test.run();
    assert.equal(vm.runInContext('runtimeState.phase',test.context),'ready', 'A timed-out start can be retried');
    test=harness({cached:true,afterLaunchVersion:'old'});
    vm.runInContext('let clockTicks=0; Date.now=()=>clockTicks+=31000;',test.context);
    await assert.rejects(test.run(), /did not start/, 'Cached-runtime starts also have a wall-clock deadline');
    test=harness({live:'old'}); await test.run();
    assert.equal(test.launches.length,2,'Older running backend is upgraded before use');
    test=harness({fail:true}); await assert.rejects(test.run(),/disk full/);
    assert.equal(vm.runInContext('runtimeState.phase',test.context),'failed');
    test.setFail(false); await test.run(); assert.equal(test.launches.length,3,'Failed setup can be retried');
    test=harness({archiveMissing:true});
    await assert.rejects(test.run(),/Reinstall the current XPI/);
    assert.equal(test.launches.length,0,'A missing physical XPI is detected before running setup');
    test=harness({cached:true,archiveMissing:true});
    await test.run();
    assert.equal(test.launches.length,1,'A matching prepared runtime can start without reading the XPI');
    test=harness({live:true,foreign:true}); await assert.rejects(test.run(),/another application/);
    assert.equal(test.launches.length,0,'Do not replace an unrelated service on the port');
    console.log('XPI setup, bundled runtime, updates, reboot path, single launch, retry and port conflict: OK');
})().catch(error=>{console.error(error);process.exitCode=1;});
