// 将正式页面和正式 controller 打成离线预览；仅替换宿主 bridge 为内存演示。
import { readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
const root = new URL("../", import.meta.url)
const output = process.argv[2]
if (!output) throw new Error("请提供已存在的 outputs 目录")
const read = path => readFileSync(new URL(path, root), "utf8")
const demoBridge = `
(function () {
  const catalog = [
    {model:'group/demo-code',displayName:'代码路由 · 演示',contextWindow:1000000,capabilities:{thinking:{modes:['enabled'],supportsEffort:true},tools:true,vision:true}},
    {model:'group/demo-fast',displayName:'快速路由 · 演示',contextWindow:128000,capabilities:{thinking:{modes:[]},tools:true}},
    {model:'provider/demo-reasoner',displayName:'推理模型 · 演示',contextWindow:256000,capabilities:{thinking:{modes:['enabled']},tools:true}},
    {model:'provider/demo-vision',displayName:'视觉模型 · 演示',contextWindow:128000,capabilities:{vision:true,tools:true}}
  ];
  const servers = [{id:'demo-a',name:'开发服务器 · 演示',host:'dev.example.invalid',port:22,user:'demo'}, {id:'demo-b',name:'实验服务器 · 演示',host:'lab.example.invalid',port:22,user:'demo'}];
  const initial = (configured, def, global) => ({ok:true,revision:'demo-1',configured,available:catalog,defaultModel:def,globalDefault:global,providerExists:true,catalogOk:true,catalogError:'',baseUrl:'http://127.0.0.1:23425/v1'});
  const data = {
    'demo-a':initial([catalog[0],catalog[1],{model:'legacy/demo-old',displayName:'原有模型 · 网关暂未返回',contextWindow:64000}],catalog[0].model,'magpie/'+catalog[1].model),
    'demo-b':initial([catalog[2]],catalog[2].model,'magpie/'+catalog[2].model)
  };
  let options = {servers,deployUrl:'http://127.0.0.1:23425',tunnel:{enabled:false},modelQueue:[]};
  const seen = new Set();
  window.__QODER_SSH_SNAPSHOT__ = {at:Date.now(),servers,status:{},hasSecret:{'demo-a':true,'demo-b':true},gateway:{deployUrl:options.deployUrl},modelStates:{},testResults:{}};
  window.magpie = {ready:Promise.resolve(),options:{
    get:async () => structuredClone(options),
    set:async next => {
      options = structuredClone(next);
      const snap = window.__QODER_SSH_SNAPSHOT__;
      snap.servers = structuredClone(options.servers || []);
      for (const job of options.modelQueue || []) {
        const key = job.id+'|'+job.requestId;
        if (seen.has(key)) continue;
        seen.add(key);
        let result = structuredClone(data[job.id]);
        if (!result) { snap.modelStates[job.id]={ok:false,status:'error',error:'演示服务器不存在',requestId:job.requestId,action:job.action}; continue; }
        if (job.action === 'apply') {
          if (job.expectedRevision !== result.revision) { snap.modelStates[job.id]={ok:false,status:'error',error:'演示配置版本已变更，请重新读取',requestId:job.requestId,action:job.action}; continue; }
          const map = new Map([...catalog,...result.configured].map(item => [item.model,item]));
          const removed = result.configured.map(item=>item.model).filter(id=>!job.selectedIds.includes(id));
          const added = job.selectedIds.filter(id=>!result.configured.some(item=>item.model===id));
          if (!job.selectedIds.length && job.allowEmpty !== true) continue;
          const previousDefault = result.defaultModel;
          const oldGlobal = result.globalDefault;
          if (job.selectedIds.length && oldGlobal.startsWith('magpie/') && !job.selectedIds.includes(oldGlobal.slice(7)) && job.allowGlobalDefaultChange !== true) continue;
          result.configured = job.selectedIds.map(id=>map.get(id));
          result.defaultModel = job.defaultModel;
          if (oldGlobal.startsWith('magpie/') && (previousDefault!==job.defaultModel || !job.selectedIds.includes(oldGlobal.slice(7)))) result.globalDefault=job.defaultModel?'magpie/'+job.defaultModel:'';
          result.revision = 'demo-'+Date.now();
          Object.assign(result,{changed:true,added,removed,backup:'/home/demo/.qoder-cn/settings.json.demo.bak',path:'/home/demo/.qoder-cn/settings.json'});
          data[job.id]=structuredClone(result);
        }
        snap.at=Date.now();
        snap.modelStates[job.id]={...result,id:job.id,requestId:job.requestId,action:job.action,status:'ready',at:Date.now()};
      }
    }
  }};
  // 不下载快照，不连接网关；正式app只从上面的演示快照读取。
  window.__QODER_PREVIEW__ = true;
})();`
let html = read("page/index.html")
html = html.replace(/<link rel="stylesheet" href="style.css[^\"]*">/, () => "<style>" + read("page/style.css") + "</style>")
html = html.replace('<script src="_magpie/bridge.js"></script>', () => "<script>" + demoBridge + "</script>")
html = html.replace('<script src="snapshot.js"></script>', "")
html = html.replace(/<script src="model-manager.js[^\"]*" defer><\/script>/, "")
html = html.replace(/<script src="app.js[^\"]*" defer><\/script>/, "")
html = html.replace('<header>', '<header><p style="padding:10px 12px;border:1px solid #b7cec5;border-radius:6px;background:#f1f7f4;color:#264d3b">离线交互预览 · 全部为演示数据，不连接 SSH、不保存到真实服务器。请点击「管理模型」体验搜索、增删、默认项保护与应用。</p>')
const boot = `
// 仅预览跳过动态script网络请求，正式页面仍使用原快照轮询。
reloadSnapshot = async function () {};
// 非模型按钮需要真实宿主/远端，每次重绘都保持禁用，不模拟它们的成功。
const previewRenderServers = renderServers;
renderServers = function (...args) {
  previewRenderServers(...args);
  for (const n of document.querySelectorAll('.srv-actions button')) if(n.textContent!=='管理模型'){n.disabled=true;n.title='此操作需要正式宿主与SSH连接';}
};
main().then(async function () { await openModels(snapshot().servers[0]); await refresh();
  for (const id of ['save-gw','add-srv','tun-toggle']) { const n=document.getElementById(id); if(n){n.disabled=true;n.title='预览仅演示模型管理';} }
});`
const app = read("page/app.js").split("\nmain().catch(")[0]
const scripts = [read("page/model-manager.js"), app, boot].map(source => "<script>" + source.replace(/<\/script/gi, "<\\/script") + "</script>").join("\n")
html = html.replace("</body>", scripts + "\n</body>")
html = html.replace('<title>qoder-ssh</title>', '<title>qoder-ssh 3.1.0 模型管理离线预览</title>')
const target = join(output, "qoder-ssh-3.1.0-preview.html")
writeFileSync(target, html, "utf8")
console.log("PREVIEW", target, "bytes", Buffer.byteLength(html), "source", fileURLToPath(root))
