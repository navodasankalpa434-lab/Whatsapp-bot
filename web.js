import http from 'http';
import crypto from 'crypto';
import { config } from './config.js';
import { getSetting, setSetting } from './db.js';
import { getLogo, setLogo } from './helpers.js';
import { setButtons } from './ui.js';

const sessions = new Map();
const COOKIE = 'sx_admin';
const safeEqual = (a,b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x,y);
};
const json = (res, code, body) => {
  res.writeHead(code, { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store' });
  res.end(JSON.stringify(body));
};
const bodyOf = req => new Promise((resolve,reject) => {
  let raw=''; req.on('data',c=>{ raw+=c; if(raw.length>2_000_000) reject(new Error('Request too large')); });
  req.on('end',()=>{ try { resolve(JSON.parse(raw||'{}')); } catch { resolve({}); } });
});
const cookieOf = req => (req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(COOKIE+'='))?.split('=').slice(1).join('=') || '';
const page = () => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#080b13"><title>SHADOWXCHEATZZ • Control Center</title><style>
:root{--bg:#080b13;--panel:#101725;--panel2:#141e2e;--line:#25344a;--text:#edf4ff;--muted:#8292aa;--red:#ff304b;--blue:#21b7ff;--green:#27d991}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 15% -5%,#142d4a 0,transparent 40%),radial-gradient(ellipse at 100% 0,#3b101c 0,transparent 35%),var(--bg);color:var(--text);font:15px system-ui,Segoe UI,sans-serif;min-height:100vh}
button,input{font:inherit}button{cursor:pointer;border:0;border-radius:11px;padding:11px 15px;background:linear-gradient(100deg,#a90e2d,var(--red));color:white;font-weight:750}button.alt{background:#1b2b40;border:1px solid var(--line)}button.danger{background:#441523;border:1px solid #8d2941}button:disabled{opacity:.5;cursor:wait}
.wrap{max-width:1180px;margin:auto;padding:25px 18px 60px}.top{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:24px}.brand{display:flex;align-items:center;gap:13px}.mark{width:46px;height:46px;border-radius:14px;background:linear-gradient(145deg,#ff304b,#155fba);display:grid;place-items:center;font-weight:950;font-size:19px;box-shadow:0 0 25px #ff304b33}.brand h1{font-size:18px;letter-spacing:1.3px;margin:0}.brand small{color:var(--muted)}.pill{border:1px solid #24533f;color:#75edb8;background:#10271f;border-radius:30px;padding:7px 11px;font-size:12px}
.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:13px;margin:20px 0}.stat,.panel{background:linear-gradient(160deg,#121d2c,#0d1420);border:1px solid var(--line);border-radius:17px;padding:17px;box-shadow:0 12px 35px #0003}.stat small{color:var(--muted)}.stat strong{display:block;font-size:27px;margin-top:7px}.layout{display:grid;grid-template-columns:1.35fr .8fr;gap:15px}.panel h2{font-size:16px;margin:0 0 15px}.row{display:flex;align-items:center;justify-content:space-between;gap:12px}.muted{color:var(--muted);font-size:13px}.formrow{display:flex;gap:8px;margin:12px 0}.formrow input,.login input{min-width:0;flex:1;background:#080f19;color:white;border:1px solid var(--line);border-radius:10px;padding:12px;outline:none}.formrow input:focus,.login input:focus{border-color:var(--blue)}.account{padding:14px 0;border-top:1px solid var(--line)}.account:first-of-type{border-top:0}.tag{font-size:11px;border-radius:20px;padding:5px 8px;background:#172538;color:#a9c4e5}.tag.online{background:#103326;color:#72e9b4}.tag.offline{background:#3a2020;color:#ff9ca5}.actions{display:flex;gap:7px;flex-wrap:wrap;margin-top:10px}.actions button{font-size:12px;padding:8px 10px}.switchrow{display:flex;align-items:center;justify-content:space-between;padding:13px 0;border-top:1px solid var(--line)}.switch{position:relative;width:48px;height:27px;background:#344256;border-radius:30px;cursor:pointer;flex:none}.switch:after{content:'';position:absolute;width:19px;height:19px;left:4px;top:4px;background:#fff;border-radius:50%;transition:.2s}.switch.on{background:#087fbd}.switch.on:after{left:25px}.notice{color:#ffb9c0;font-size:13px;min-height:20px;margin-top:8px}.hidden{display:none!important}.login{max-width:410px;margin:12vh auto;padding:26px}.login h2{margin-top:0}.login input{width:100%;margin:10px 0}.empty{color:var(--muted);text-align:center;padding:25px}.pair{color:#8bd9ff;font-family:monospace;font-size:16px;letter-spacing:2px;margin-top:7px}
@media(max-width:800px){.grid{grid-template-columns:repeat(2,1fr)}.layout{grid-template-columns:1fr}.top{align-items:flex-start}.brand h1{font-size:15px}}@media(max-width:420px){.grid{gap:8px}.stat{padding:13px}.stat strong{font-size:22px}.formrow{flex-direction:column}}
</style></head><body><div id="login" class="panel login"><div class="brand"><div class="mark">SX</div><div><h1>SHADOWXCHEATZZ</h1><small>Secure administrator access</small></div></div><h2 style="margin-top:26px">Admin Login</h2><p class="muted">Enter your dashboard password to continue.</p><form id="loginForm"><input id="password" type="password" placeholder="Admin password" autocomplete="current-password" required><button style="width:100%">UNLOCK DASHBOARD</button></form><div id="loginMsg" class="notice"></div></div>
<div id="app" class="wrap hidden"><header class="top"><div class="brand"><div class="mark">SX</div><div><h1>SHADOWXCHEATZZ</h1><small>WhatsApp Multi-Account Control Center</small></div></div><div class="row"><span class="pill">● ADMIN SESSION</span><button class="alt" id="logout">LOG OUT</button></div></header>
<div class="grid"><div class="stat"><small>CONNECTED NUMBERS</small><strong id="onlineCount">0</strong></div><div class="stat"><small>TOTAL ACCOUNTS</small><strong id="totalCount">0</strong></div><div class="stat"><small>OFFLINE / WAITING</small><strong id="offlineCount">0</strong></div><div class="stat"><small>BOT ENGINE</small><strong style="font-size:19px;color:var(--green)">RUNNING</strong></div></div>
<div class="layout"><section class="panel"><div class="row"><h2>WhatsApp Accounts</h2><span class="muted">Connect multiple numbers</span></div><div class="formrow"><input id="number" placeholder="Country code + number (9477...)" inputmode="numeric"><input id="label" placeholder="Account label (optional)"><button id="add">ADD NUMBER</button></div><div class="muted">After adding, open WhatsApp → Linked devices → Link with phone number instead.</div><div id="accounts"><div class="empty">Loading accounts…</div></div><div id="accountMsg" class="notice"></div></section>
<aside class="panel"><h2>Bot Controls</h2><div class="switchrow"><div><b>Interactive buttons</b><div class="muted">Show or hide menu buttons</div></div><div class="switch" id="buttons"></div></div><div class="switchrow"><div><b>Maintenance mode</b><div class="muted">Pause automatic message handling</div></div><div class="switch" id="maintenance"></div></div><div class="switchrow"><div><b>Group messages</b><div class="muted">Allow bot commands in groups</div></div><div class="switch" id="groups"></div></div><div class="switchrow"><div><b>Read receipts</b><div class="muted">Mark incoming messages as read</div></div><div class="switch" id="readReceipts"></div></div><div class="notice" id="settingsMsg"></div><hr style="border:0;border-top:1px solid var(--line);margin:18px 0"><h2>Branding</h2><div class="muted">Upload a new shared bot menu logo (JPG/PNG, max 1.5 MB).</div><input type="file" id="logo" accept="image/png,image/jpeg" style="margin:12px 0;color:var(--muted);max-width:100%"><button class="alt" id="uploadLogo">UPDATE LOGO</button><div class="notice" id="logoMsg"></div></aside></div><p class="muted" style="text-align:center;margin-top:25px">SHADOWXCHEATZZ • Multi-WhatsApp Manager</p></div>
<script>
let csrf='';
const $=id=>document.getElementById(id);
async function api(path,method='GET',data){const r=await fetch('/api'+path,{method,headers:{'Content-Type':'application/json',...(csrf?{'X-CSRF-Token':csrf}:{})},body:data?JSON.stringify(data):undefined});const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.error||'Request failed');return d}
function msg(id,t){$(id).textContent=t||''}
async function boot(){try{const d=await api('/me');csrf=d.csrf; $('login').classList.add('hidden');$('app').classList.remove('hidden');await refresh()}catch{$('login').classList.remove('hidden')}}
$('loginForm').onsubmit=async e=>{e.preventDefault();msg('loginMsg','Checking…');try{const d=await api('/login','POST',{password:$('password').value});csrf=d.csrf;$('password').value='';await boot()}catch(e){msg('loginMsg',e.message)}};
$('logout').onclick=async()=>{try{await api('/logout','POST',{})}catch{}location.reload()};
async function refresh(){const d=await api('/dashboard');const list=d.accounts||[];$('onlineCount').textContent=list.filter(x=>x.status==='online').length;$('totalCount').textContent=list.length;$('offlineCount').textContent=list.filter(x=>x.status!=='online').length;$('accounts').innerHTML=list.length?list.map(x=>'<div class=\"account\"><div class=\"row\"><div><b>'+esc(x.label)+'</b><div class=\"muted\">+'+esc(x.number)+' '+(x.connectedNumber?'• Connected as +'+esc(x.connectedNumber):'')+'</div></div><span class=\"tag '+(x.status==='online'?'online':'offline')+'\">'+esc(x.status)+'</span></div>'+(x.pairing?'<div class=\"pair\">PAIR CODE: '+esc(x.pairing)+'</div>':'')+'<div class=\"actions\"><button class=\"alt\" onclick=\"pair(\''+esc(x.id)+'\')\">GET PAIR CODE</button><button class=\"alt\" onclick=\"renameAccount(\''+esc(x.id)+'\',\''+esc(x.label)+'\')\">RENAME</button><button class=\"alt\" onclick=\"restartAccount(\''+esc(x.id)+'\')\">RESTART</button><button class=\"danger\" onclick=\"removeAccount(\''+esc(x.id)+'\')\">REMOVE</button></div></div>').join(''):'<div class=\"empty\">No WhatsApp numbers added yet. Add your first number above.</div>';$('buttons').classList.toggle('on',d.settings.buttons);$('maintenance').classList.toggle('on',d.settings.maintenance);$('groups').classList.toggle('on',d.settings.groups);$('readReceipts').classList.toggle('on',d.settings.readReceipts)}
function esc(v){return String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
$('add').onclick=async()=>{msg('accountMsg','Adding account…');try{const d=await api('/accounts','POST',{number:$('number').value,label:$('label').value});$('number').value='';$('label').value='';msg('accountMsg','Account added. Pair code will appear when ready.');await refresh()}catch(e){msg('accountMsg',e.message)}};
window.pair=async id=>{try{const d=await api('/accounts/'+id+'/pair','POST',{});msg('accountMsg','Pairing code: '+d.code);await refresh()}catch(e){msg('accountMsg',e.message)}};
window.renameAccount=async(id,current)=>{const label=prompt('New account label',current);if(label===null)return;try{await api('/accounts/'+id,'PATCH',{label});await refresh()}catch(e){msg('accountMsg',e.message)}};
window.restartAccount=async id=>{if(!confirm('Restart this WhatsApp connection?'))return;try{await api('/accounts/'+id+'/restart','POST',{});await refresh()}catch(e){msg('accountMsg',e.message)}};
window.removeAccount=async id=>{if(!confirm('Remove this account and erase its saved WhatsApp session?'))return;try{await api('/accounts/'+id,'DELETE');await refresh()}catch(e){msg('accountMsg',e.message)}};
for(const key of ['buttons','maintenance','groups','readReceipts'])$(key).onclick=async()=>{const enabled=!$(key).classList.contains('on');try{await api('/settings','POST',{[key]:enabled});await refresh();msg('settingsMsg','Settings saved.')}catch(e){msg('settingsMsg',e.message)}};
$('uploadLogo').onclick=async()=>{const f=$('logo').files[0];if(!f)return msg('logoMsg','Choose an image first.');if(f.size>1.5*1024*1024)return msg('logoMsg','Image must be 1.5 MB or smaller.');const reader=new FileReader();reader.onload=async()=>{try{await api('/logo','POST',{data:reader.result});msg('logoMsg','Logo updated.')}catch(e){msg('logoMsg',e.message)}};reader.readAsDataURL(f)};
boot();setInterval(()=>{if(!$('app').classList.contains('hidden'))refresh().catch(()=>{})},10000);
</script></body></html>`;

export function startWeb(manager) {
  const sessionsFor = req => sessions.get(cookieOf(req));
  const server = http.createServer(async (req,res)=>{
    try{
      const url=new URL(req.url,'http://localhost');
      if(req.method==='GET'&&url.pathname==='/'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});return res.end(page())}
      if(req.method==='POST'&&url.pathname==='/api/login'){
        const b=await bodyOf(req);if(!safeEqual(b.password||'',config.ADMIN_PASSWORD))return json(res,401,{error:'Incorrect admin password.'});
        const token=crypto.randomBytes(32).toString('hex'),csrf=crypto.randomBytes(24).toString('hex');
        sessions.set(token,{csrf,created:Date.now()});
        res.writeHead(200,{'Set-Cookie':`${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Secure`, 'Content-Type':'application/json','Cache-Control':'no-store'});
        return res.end(JSON.stringify({ok:true,csrf}));
      }
      const token=cookieOf(req), session=sessionsFor(req);
      if(url.pathname==='/api/me'&&req.method==='GET')return session?json(res,200,{csrf:session.csrf}):json(res,401,{error:'Login required.'});
      if(url.pathname==='/api/logout'&&req.method==='POST'){sessions.delete(token);res.writeHead(200,{'Set-Cookie':`${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Secure; Max-Age=0`,'Content-Type':'application/json'});return res.end('{"ok":true}')}
      if(!session)return json(res,401,{error:'Login required.'});
      if(req.method!=='GET'&&!safeEqual(req.headers['x-csrf-token']||'',session.csrf))return json(res,403,{error:'Invalid request token.'});
      if(req.method==='GET'&&url.pathname==='/api/dashboard'){
        const defaults={buttons:true,maintenance:false,groups:true,readReceipts:false};
        const stored=await getSetting('dashboard_settings',{});
        return json(res,200,{accounts:manager.list(),settings:{...defaults,...stored}});
      }
      if(req.method==='POST'&&url.pathname==='/api/accounts'){
        const b=await bodyOf(req);const a=await manager.add(b.number,b.label);return json(res,201,{ok:true,id:a.id});
      }
      let m=url.pathname.match(/^\/api\/accounts\/([0-9]+)(?:\/(pair|restart))?$/);
      if(m){
        const [,id,action]=m;
        if(req.method==='POST'&&action==='pair')return json(res,200,{code:await manager.pair(id)});
        if(req.method==='POST'&&action==='restart'){await manager.restart(id);return json(res,200,{ok:true})}
        if(req.method==='PATCH'&&!action){const b=await bodyOf(req);await manager.update(id,b);return json(res,200,{ok:true})}
        if(req.method==='DELETE'&&!action){await manager.remove(id);return json(res,200,{ok:true})}
      }
      if(req.method==='POST'&&url.pathname==='/api/settings'){
        const b=await bodyOf(req), current=await getSetting('dashboard_settings',{buttons:true,maintenance:false,groups:true,readReceipts:false});
        const allowed=['buttons','maintenance','groups','readReceipts'];for(const k of allowed)if(typeof b[k]==='boolean')current[k]=b[k];
        await setSetting('dashboard_settings',current);await setButtons(current.buttons);
        return json(res,200,{ok:true});
      }
      if(req.method==='POST'&&url.pathname==='/api/logo'){
        const b=await bodyOf(req);const match=String(b.data||'').match(/^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/);
        if(!match)return json(res,400,{error:'Upload a JPG or PNG image.'});
        const buf=Buffer.from(match[2],'base64');if(buf.length>1.5*1024*1024)return json(res,413,{error:'Image is too large.'});
        await setLogo(buf);return json(res,200,{ok:true});
      }
      res.writeHead(404);res.end('Not found');
    }catch(e){console.error('Dashboard API:',e);json(res,400,{error:e.message||'Request failed.'})}
  });
  const port=process.env.PORT||8000;server.listen(port,()=>console.log(`🌐 SHADOWXCHEATZZ dashboard listening on ${port}`));return server;
}
