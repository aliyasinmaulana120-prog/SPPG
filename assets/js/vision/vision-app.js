import "./camera-manager.js";
import { HandDetector } from "./hand-detector.js";

/* ==========================================================================
   SPPG VISION · HOLOGRAM 3D  (V2.0)
   Kamera tangan HANYA aktif di tampilan 3D (Simulasi CWS · 3D) dan HANYA menggerakkan
   gambar 3D seperti hologram. Tidak ada pointer, klik, drag, scroll, atau keyboard virtual.

   Gestur (satu tangan):
     Telapak terbuka  : putar model 3D mengikuti gerak tangan (meluncur saat dilepas)
     Telunjuk saja    : putar halus (pelan, presisi)
     Telunjuk+tengah  : geser model 3D (pan)
     Jempol+telunjuk  : zoom 3D — rentangkan = mendekat, rapatkan = menjauh
     Kepalan          : tahan / rem (model berhenti, tangan bebas berpindah posisi)
   ========================================================================== */

const $=id=>document.getElementById(id);
const SETTINGS_KEY="sppg_hgwc_holo_v1";
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const on=(id,ev,fn)=>{const el=document.getElementById(id);if(el)el.addEventListener(ev,fn);};   // elemen yang hilang tidak boleh mematikan seluruh skrip
const put=(id,prop,val)=>{const el=document.getElementById(id);if(el)el[prop]=val;};
const MODE_LABEL={rotate:"Putar 3D",fine:"Putar halus",pan:"Geser 3D",zoom:"Zoom 3D",hold:"Tahan"};
const BONES=[[0,1],[1,2],[2,3],[3,4],[0,5],[5,6],[6,7],[7,8],[5,9],[9,10],[10,11],[11,12],[9,13],[13,14],[14,15],[15,16],[13,17],[17,18],[18,19],[19,20],[0,17]];

const state={
  active:false,paused:false,hand:false,raf:0,tickRaf:0,detector:null,stream:null,lastFrame:0,tickT:0,toastTimer:null,
  aspect:16/9,lostSince:0,unavailSince:0,available:false,
  rotSens:8,zoomSens:8,inertia:true,autoSpin:false,autoStart:false,
  mode:"hold",votes:[],last:null,w:{yaw:0,pitch:0},
  zoom:{armed:false,active:false,base:1,last:1,fs:1}
};
const video=$("hgwc-video"),panel=$("hgwc-panel"),root=$("hgwc-root"),skel=$("hgwc-skel");

/* ---------- UI helper ---------- */
function toast(msg){const el=$("hgwc-toast");el.textContent=msg;el.classList.add("show");clearTimeout(state.toastTimer);state.toastTimer=setTimeout(()=>el.classList.remove("show"),2400);}
function status(t){$("hgwc-status").textContent=t;}
function setOwner(t){$("hgwc-camera-owner").textContent=t;}
let hud=null;
function setGesture(text){
  if($("hgwc-gesture").textContent!==text)$("hgwc-gesture").textContent=text;
  if(!hud){hud=document.createElement("div");hud.id="hgwc-hud";hud.className="hgwc-hud";hud.style.cssText="position:fixed;left:50%;top:14px;transform:translateX(-50%);z-index:99985;background:rgba(10,30,46,.88);border:1px solid rgba(91,174,218,.55);color:#eaf7ff;border-radius:999px;padding:7px 16px;font:800 12px system-ui,sans-serif;letter-spacing:.08em;pointer-events:none;";root.appendChild(hud);}
  hud.textContent=text;hud.style.opacity=(state.active&&!state.paused&&text!=="—")?"1":"0";
}
function updateButtons(){
  $("hgwc-start").disabled=state.active;$("hgwc-pause").disabled=!state.active;$("hgwc-stop").disabled=!state.active;
  $("hgwc-pause").textContent=state.paused?"Resume":"Pause";
  $("hgwc-launcher").classList.toggle("is-active",state.active&&!state.paused);
}

/* ---------- Pengaturan ---------- */
function loadSettings(){
  try{
    const s=JSON.parse(localStorage.getItem(SETTINGS_KEY)||"{}");
    state.autoStart=!!s.autoStart;state.rotSens=Number(s.rotSens)||8;state.zoomSens=Number(s.zoomSens)||8;
    state.inertia=s.inertia!==false;state.autoSpin=!!s.autoSpin;
  }catch(e){}
  put("hgwc-auto","checked",state.autoStart);put("hgwc-rot-sensitivity","value",state.rotSens);put("hgwc-zoom-sensitivity","value",state.zoomSens);
  put("hgwc-inertia","checked",state.inertia);put("hgwc-autospin","checked",state.autoSpin);
}
function saveSettings(){try{localStorage.setItem(SETTINGS_KEY,JSON.stringify({autoStart:state.autoStart,rotSens:state.rotSens,zoomSens:state.zoomSens,inertia:state.inertia,autoSpin:state.autoSpin}));}catch(e){}}

/* ---------- Akses kamera 3D di iframe simulasi ---------- */
function get3D(){
  const f=document.getElementById("cwsFrame");
  if(!f||f.dataset.v!=="3d"||!f.getClientRects().length||document.hidden)return null;
  try{const w=f.contentWindow;if(w&&w.CAM&&w.UN&&w.UN.length)return {f,w,cam:w.CAM};}catch(e){}
  return null;
}
function resetView(){
  const A=get3D();if(!A){toast("Buka tampilan 3D terlebih dahulu.");return;}
  state.w.yaw=0;state.w.pitch=0;
  try{const b=A.f.contentDocument.querySelector('[data-preset="all"]');if(b){b.click();return;}}catch(e){}
  A.cam.flyTo([0,25,0],120,0.25,0.18);
}
/* Kendali hanya tersedia saat tampilan 3D benar-benar terlihat. */
function syncAvailability(){
  const ok=!!get3D();state.available=ok;
  const show=ok||state.active;
  root.classList.toggle("is-off",!show);
  const L=$("hgwc-launcher");if(L)L.style.display=show?"":"none";      // inline: tetap benar walau CSS lama masih di cache
  if(!ok){
    if(!state.unavailSince)state.unavailSince=performance.now();
    const gone=performance.now()-state.unavailSince;
    if(state.active&&gone>1500){stop();toast("Vision hanya aktif di tampilan 3D. Kamera dimatikan.");}
    if(!state.active&&gone>800&&!panel.hidden)panel.hidden=true;
  }else state.unavailSince=0;
}

/* ---------- One-Euro filter ---------- */
class LowPass{constructor(){this.y=null;}filter(x,a){this.y=this.y===null?x:a*x+(1-a)*this.y;return this.y;}}
class OneEuro{
  constructor(minCutoff=1.4,beta=.012,dCutoff=1){this.minCutoff=minCutoff;this.beta=beta;this.dCutoff=dCutoff;this.reset();}
  reset(){this.xf=new LowPass();this.dxf=new LowPass();this.t=null;}
  alpha(c,dt){const tau=1/(2*Math.PI*c);return 1/(1+tau/dt);}
  filter(v,tms){
    if(this.t===null){this.t=tms;this.xf.filter(v,1);this.dxf.filter(0,1);return v;}
    const dt=Math.max(.001,(tms-this.t)/1000);this.t=tms;
    const ed=this.dxf.filter((v-this.xf.y)/dt,this.alpha(this.dCutoff,dt));
    return this.xf.filter(v,this.alpha(this.minCutoff+this.beta*Math.abs(ed),dt));
  }
}
const fX=new OneEuro(),fY=new OneEuro();

/* ---------- Pengukuran & klasifikasi gestur (tidak bergantung jarak ke kamera) ---------- */
function measure(lm){
  const A=state.aspect,d=(a,b)=>Math.hypot((lm[a].x-lm[b].x)*A,lm[a].y-lm[b].y);
  const hs=Math.max(.04,d(0,9));
  const ext=(tip,pip)=>d(tip,0)>d(pip,0)*1.06;
  const index=ext(8,6),middle=ext(12,10),ring=ext(16,14),pinky=ext(20,18);
  return {hs,index,middle,ring,pinky,thumbOut:d(4,2)/hs>.40,pr:d(4,8)/hs,
    cx:(lm[0].x+lm[5].x+lm[9].x+lm[13].x+lm[17].x)/5,cy:(lm[0].y+lm[5].y+lm[9].y+lm[13].y+lm[17].y)/5};
}
function classify(m){
  const n=(m.index?1:0)+(m.middle?1:0)+(m.ring?1:0)+(m.pinky?1:0);
  if(m.thumbOut&&m.index&&!m.middle&&!m.ring&&!m.pinky&&m.pr>.42)return "zoom";
  if(m.index&&m.middle&&!m.ring&&!m.pinky)return "pan";
  if(n>=3)return "rotate";
  if(n===1&&m.index)return "fine";
  return "hold";
}
function setMode(cand,now){
  const v=state.votes;v.push(cand);if(v.length>6)v.shift();
  if(cand===state.mode)return;
  let n=0;for(const c of v)if(c===cand)n++;
  if(n>=(cand==="hold"?3:4)){
    state.mode=cand;state.last=null;
    state.zoom.armed=false;state.zoom.active=false;
    if(cand==="hold"){state.w.yaw=0;state.w.pitch=0;}      // kepalan = rem
  }
}

/* ---------- Penggerak 3D ---------- */
function handDelta(m,px,py,now){
  const L=state.last;
  if(!L){state.last={x:px,y:py,t:now};return null;}
  const dt=clamp(now-L.t,8,80);
  const dx=-((px-L.x)/1000*state.aspect)/m.hs, dy=((py-L.y)/1000)/m.hs;   // satuan: ukuran tangan; dx>0 = tangan ke kanan
  state.last={x:px,y:py,t:now};
  const dz=.0025,soft=v=>Math.abs(v)<=dz?0:v-Math.sign(v)*dz;
  return {dx:soft(dx),dy:soft(dy),dt};
}
function doRotate(A,m,px,py,now,scale){
  const d=handDelta(m,px,py,now);if(!d)return;
  const g=state.rotSens/8*scale,acc=v=>1+Math.min(.8,Math.abs(v)*30);
  const dyaw=clamp(-d.dx*1.2*g*acc(d.dx),-.3,.3),dpit=clamp(d.dy*.9*g*acc(d.dy),-.3,.3);
  A.cam.goal=null;A.cam.yaw+=dyaw;A.cam.pitch=clamp(A.cam.pitch+dpit,-1.45,1.45);
  state.w.yaw=state.w.yaw*.6+(dyaw/d.dt)*.4;state.w.pitch=state.w.pitch*.6+(dpit/d.dt)*.4;
}
function doPan(A,m,px,py,now){
  const d=handDelta(m,px,py,now);if(!d)return;
  const g=state.rotSens/8;state.w.yaw=0;state.w.pitch=0;
  A.cam.goal=null;A.cam.pan(clamp(d.dx*420*g,-80,80),clamp(d.dy*420*g,-80,80));
}
function doZoom(A,m){
  const z=state.zoom,span=Math.max(.05,m.pr);state.w.yaw=0;state.w.pitch=0;
  if(!z.armed){z.armed=true;z.active=false;z.base=span;z.last=span;z.fs=span;return;}
  if(!z.active){if(Math.abs(Math.log(span/z.base))<.08)return;z.active=true;z.base=span;z.last=span;z.fs=span;return;}
  z.fs+=(span-z.fs)*.5;
  const d=Math.log(z.fs/z.last);z.last=z.fs;
  A.cam.goal=null;A.cam.dist=clamp(A.cam.dist*Math.exp(-d*1.5*state.zoomSens/8),4,520);
}
/* Inersia (meluncur saat dilepas) + putar otomatis saat tidak ada tangan */
function tick(t){
  if(!state.active){state.tickRaf=0;return;}
  state.tickRaf=requestAnimationFrame(tick);
  const dt=clamp(t-(state.tickT||t),1,50);state.tickT=t;
  if(state.paused)return;
  const A=get3D();if(!A)return;
  if(state.hand&&state.mode!=="hold")return;      // tangan sedang mengendalikan
  const w=state.w;
  if(state.inertia&&(Math.abs(w.yaw)>.00002||Math.abs(w.pitch)>.00002)){
    A.cam.goal=null;A.cam.yaw+=w.yaw*dt;A.cam.pitch=clamp(A.cam.pitch+w.pitch*dt,-1.45,1.45);
    const k=Math.pow(.93,dt/16.7);w.yaw*=k;w.pitch*=k;
  }else{w.yaw=0;w.pitch=0;if(state.autoSpin&&!state.hand){A.cam.goal=null;A.cam.yaw+=.00035*dt;}}
}

/* ---------- Kerangka tangan di pratinjau ---------- */
function drawSkeleton(lm,mode){
  if(!skel)return;
  const W=skel.clientWidth,H=skel.clientHeight,dpr=Math.min(2,window.devicePixelRatio||1);
  if(skel.width!==Math.round(W*dpr)||skel.height!==Math.round(H*dpr)){skel.width=Math.round(W*dpr);skel.height=Math.round(H*dpr);}
  const c=skel.getContext("2d");c.setTransform(dpr,0,0,dpr,0,0);c.clearRect(0,0,W,H);
  if(!lm)return;
  const vw=video.videoWidth||1280,vh=video.videoHeight||720,sc=Math.min(W/vw,H/vh),ox=(W-vw*sc)/2,oy=(H-vh*sc)/2;
  const P=p=>[ox+p.x*vw*sc,oy+p.y*vh*sc];
  const col=mode==="hold"?"#ff8a8a":mode==="zoom"?"#b69cff":mode==="pan"?"#ffd166":"#35d49a";
  c.strokeStyle=col;c.lineWidth=2;c.lineCap="round";
  c.beginPath();BONES.forEach(([a,b])=>{const A=P(lm[a]),B=P(lm[b]);c.moveTo(A[0],A[1]);c.lineTo(B[0],B[1]);});c.stroke();
  c.fillStyle="#fff";lm.forEach(p=>{const q=P(p);c.beginPath();c.arc(q[0],q[1],2.2,0,6.283);c.fill();});
}

/* ---------- Pemrosesan frame ---------- */
function processGesture(lm,now){
  state.aspect=(video.videoWidth&&video.videoHeight)?video.videoWidth/video.videoHeight:16/9;
  const m=measure(lm);
  $("hgwc-detection").textContent="1 tangan terdeteksi";$("hgwc-hand-lost").style.display="none";
  $("hgwc-fingers").textContent=(m.thumbOut?"T":"–")+(m.index?"I":"–")+(m.middle?"M":"–")+(m.ring?"R":"–")+(m.pinky?"P":"–")+" · "+m.pr.toFixed(2);
  const px=fX.filter(m.cx*1000,now),py=fY.filter(m.cy*1000,now);
  setMode(classify(m),now);
  const A=get3D();
  drawSkeleton(lm,state.mode);
  if(!A){setGesture("3D belum siap");return;}
  switch(state.mode){
    case "rotate":doRotate(A,m,px,py,now,1);break;
    case "fine":doRotate(A,m,px,py,now,.35);break;
    case "pan":doPan(A,m,px,py,now);break;
    case "zoom":doZoom(A,m);break;
    default:state.last=null;
  }
  setGesture(MODE_LABEL[state.mode]||"—");
}
function handLost(now){
  if(!state.lostSince)state.lostSince=now;
  if(now-state.lostSince<250)return;
  if(state.hand){state.hand=false;state.last=null;state.votes.length=0;state.mode="hold";state.zoom.armed=false;state.zoom.active=false;fX.reset();fY.reset();drawSkeleton(null);}
  $("hgwc-detection").textContent="Tangan tidak terdeteksi";$("hgwc-hand-lost").style.display="grid";
  setGesture(Math.abs(state.w.yaw)>.00002&&state.inertia?"Meluncur":"Menunggu tangan");
}
function frame(now){
  if(!state.active||state.paused)return;
  if(now-state.lastFrame>=14){
    state.lastFrame=now;
    try{
      const result=state.detector.detect(video,now);
      if(result!==null&&result!==undefined){            // null = belum ada frame kamera baru
        const lm=result.landmarks&&result.landmarks[0];
        if(lm){state.lostSince=0;state.hand=true;processGesture(lm,now);}
        else handLost(now);
      }
    }catch(err){console.error("Vision frame error",err);toast("Terjadi kesalahan deteksi. Sistem dijeda.");pause();return;}
  }
  if(state.active&&!state.paused)state.raf=requestAnimationFrame(frame);
}

/* ---------- Siklus kamera ---------- */
async function start(){
  if(state.active)return;
  if(!get3D()){toast("Vision hanya bisa diaktifkan di tampilan 3D.");return;}
  const scannerOverlay=document.getElementById("scanOverlay");
  if(scannerOverlay?.classList.contains("active")){toast("Tutup scanner QR terlebih dahulu, lalu aktifkan Vision.");return;}
  if(!window.isSecureContext&&location.hostname!=="localhost"){toast("Kamera membutuhkan HTTPS atau localhost.");return;}
  try{
    status("Meminta izin kamera…");setOwner("Meminta kamera");
    state.stream=await window.SPPGCameraManager.acquire("hgwc",{video:{facingMode:"user",width:{ideal:1280,min:640},height:{ideal:720,min:360},aspectRatio:{ideal:1.777},frameRate:{ideal:30,max:30}},audio:false});
    video.srcObject=state.stream;await video.play();
    status("Memuat model deteksi…");
    state.detector=new HandDetector();await state.detector.initialize();
    state.active=true;state.paused=false;setOwner("Vision");$("hgwc-camera-badge").textContent="KAMERA AKTIF";
    fX.reset();fY.reset();state.lostSince=0;state.last=null;state.votes.length=0;state.mode="hold";
    root.classList.remove("is-off");updateButtons();status("Aktif");setGesture("Menunggu tangan");
    toast("Hologram aktif. Buka telapak tangan dan gerakkan untuk memutar model 3D.");
    state.lastFrame=0;state.tickT=0;state.raf=requestAnimationFrame(frame);state.tickRaf=requestAnimationFrame(tick);
  }catch(err){
    console.error("Vision start error",err);cleanup();status("Gagal diaktifkan");setOwner("Tidak digunakan");
    toast(err?.name==="NotAllowedError"?"Izin kamera ditolak.":("Gagal memulai kamera: "+(err.message||"periksa koneksi dan izin kamera.")));
  }
}
function cleanup(){
  cancelAnimationFrame(state.raf);state.raf=0;cancelAnimationFrame(state.tickRaf);state.tickRaf=0;
  try{state.detector?.close();}catch(e){}state.detector=null;
  if(state.stream){window.SPPGCameraManager.release("hgwc");state.stream=null;}
  video.pause();video.srcObject=null;state.active=false;state.paused=false;state.hand=false;
  state.w.yaw=0;state.w.pitch=0;state.last=null;state.mode="hold";drawSkeleton(null);
  $("hgwc-camera-badge").textContent="KAMERA NONAKTIF";
  $("hgwc-hand-lost").style.display="grid";$("hgwc-hand-lost").textContent="Tunjukkan satu tangan ke kamera";
  if(hud)hud.style.opacity="0";updateButtons();
}
function stop(){cleanup();status("Nonaktif");setOwner("Tidak digunakan");$("hgwc-gesture").textContent="—";}
function pause(){if(!state.active)return;state.paused=true;cancelAnimationFrame(state.raf);state.raf=0;state.w.yaw=0;state.w.pitch=0;status("Dijeda");setGesture("Pause");if(hud)hud.style.opacity="0";updateButtons();}
function resume(){if(!state.active||!state.paused)return;state.paused=false;fX.reset();fY.reset();state.last=null;state.lostSince=0;status("Aktif");updateButtons();state.raf=requestAnimationFrame(frame);}
function togglePause(){state.paused?resume():pause();}

function bind(){
  on("hgwc-launcher","click",()=>{
    if(!get3D()&&!state.active){toast("Buka Simulasi CWS lalu pilih tampilan 3D untuk memakai Vision.");return;}
    panel.hidden=!panel.hidden;
  });
  on("hgwc-close","click",()=>{panel.hidden=true;});
  on("hgwc-start","click",start);
  on("hgwc-stop","click",()=>stop());
  on("hgwc-pause","click",togglePause);
  on("hgwc-reset-view","click",resetView);
  on("hgwc-auto","change",e=>{state.autoStart=e.target.checked;saveSettings();});
  on("hgwc-rot-sensitivity","input",e=>{state.rotSens=Number(e.target.value);saveSettings();});
  on("hgwc-zoom-sensitivity","input",e=>{state.zoomSens=Number(e.target.value);saveSettings();});
  on("hgwc-inertia","change",e=>{state.inertia=e.target.checked;if(!state.inertia){state.w.yaw=0;state.w.pitch=0;}saveSettings();});
  on("hgwc-autospin","change",e=>{state.autoSpin=e.target.checked;saveSettings();});
  document.addEventListener("visibilitychange",()=>{if(document.hidden&&state.active)pause();});
  window.addEventListener("pagehide",()=>{if(state.active)stop();});
}
window.SPPGHGWC={isActive:()=>state.active,stop:()=>stop()};
async function maybeAutoStart(){
  if(!state.autoStart)return;
  try{const p=await navigator.permissions?.query?.({name:"camera"});if(p?.state==="granted"&&get3D())start();}catch(e){}
}
loadSettings();bind();updateButtons();syncAvailability();setInterval(syncAvailability,400);
setInterval(()=>{if(state.autoStart&&!state.active&&get3D())maybeAutoStart();},2500);
