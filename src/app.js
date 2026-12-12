import { DB } from "./seedData.js";
import { ouraSyncDue, ouraLookbackDays } from "./ouraSync.mjs";
import { MUSCLE, STRENGTH_BURN } from "./domain.js";
import { parseWorkoutCsv } from "./importWorkoutCsv.js";
import { makeNonce, signInWithGoogleCredential, currentUser, signOut as supaSignOut, accessToken } from "./auth.js";
import { loadAll, saveAll, insertEntry, insertEntries, upsertCreatine, deleteCreatine,
  insertFood, deleteFood, insertFavorite, deleteFavorite, saveStrengthCycle as persistStrengthCyclePlan,
  recordAiUsageRow, backfillToSupabase, upsertOuraDaily } from "./data.js";
import coachTompahlUrl from "./assets/coaches/tompahl.jpg";
import coachCalgaroUrl from "./assets/coaches/calgaro.jpg";
import coachJompahlUrl from "./assets/coaches/jompahl.jpg";

const muscleOf = n => MUSCLE[n] || "Other";

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}

const COACHES = [
  { id:"tompahl", name:"Tompahl", label:"Coach Tompahl", initials:"CT", image:coachTompahlUrl },
  { id:"calgaro", name:"Calgaro", label:"Coach Calgaro", initials:"CC", image:coachCalgaroUrl },
  { id:"jompahl", name:"Jompahl", label:"Coach Jompahl", initials:"CJ", image:coachJompahlUrl },
];
function selectedCoach(){
  const id=(STORE&&STORE.coachId)||localStorage.getItem("strengthlog.coachId")||"jompahl";
  return COACHES.find(c=>c.id===id)||COACHES[2];
}
function setCoach(id){
  const coach=COACHES.find(c=>c.id===id)||COACHES[2];
  if(STORE) { STORE.coachId=coach.id; saveStore(STORE); }
  localStorage.setItem("strengthlog.coachId", coach.id);
  renderCoachIdentity();
}

// ---- storage ----
const LS_KEY = "strengthlog.v2";
function loadStore(){
  try{ const r=localStorage.getItem(LS_KEY); return r?JSON.parse(r):{entries:[],food:[],profile:null,aiUsage:[]}; }
  catch(e){ return {entries:[],food:[],profile:null,aiUsage:[]}; }
}
function saveStore(s){ try{ localStorage.setItem(LS_KEY, JSON.stringify(s)); }catch(e){ toast("Storage unavailable"); } schedulePush(); }

/* ===================== AUTH + CLOUD SYNC ===================== */
let CLIENT_ID_RESOLVED = "";   // fetched from /api/config at startup
const API_URL = "/api/sync";
const SESSION_URL = "/api/session";
let ID_TOKEN = null;        // Google ID token during sign-in, then "session" for the HttpOnly app session
let CURRENT_USER = null;    // {email, name}
let GOOGLE_INITIALIZED=false;
let SIGNIN_NONCE=null;      // raw nonce for the current one-tap init (hashed copy given to Google)
let pushTimer=null;
let FIRST_PULL_DONE=false;  // becomes true after the initial load; gates pushes

function syncPayload(){
  return {entries:STORE.entries||[], food:STORE.food||[], weights:STORE.weights||[],
    creatine:STORE.creatine||[],
    foodFavorites:STORE.foodFavorites||[],
    hiddenFood:STORE.hiddenFood||[], profile:STORE.profile||{}, aiUsage:STORE.aiUsage||[],
    ouraDaily:STORE.ouraDaily||[], withingsLastSync:STORE.withingsLastSync||null,
    withingsBaseWeight:STORE.withingsBaseWeight||null,
    strengthCycle:STORE.strengthCycle||null,
    coachId:STORE.coachId||selectedCoach().id, seedImported:!!STORE.seedImported};
}
function applyPayload(d){
  if(!d) return;
  STORE.entries=d.entries||[]; STORE.food=d.food||[]; STORE.weights=d.weights||[];
  STORE.creatine=d.creatine||[];
  STORE.foodFavorites=d.foodFavorites||[];
  STORE.hiddenFood=d.hiddenFood||[]; STORE.aiUsage=d.aiUsage||[]; STORE.ouraDaily=d.ouraDaily||[];
  STORE.withingsLastSync=d.withingsLastSync||null;
  STORE.withingsBaseWeight=d.withingsBaseWeight||null;
  STORE.strengthCycle=d.strengthCycle||null;
  if(d.coachId) STORE.coachId=d.coachId;
  if(d.profile&&Object.keys(d.profile).length) STORE.profile=d.profile;
  if(typeof d.seedImported!=="undefined") STORE.seedImported=!!d.seedImported;
  try{ localStorage.setItem(LS_KEY, JSON.stringify(STORE)); }catch(e){}
}

function calcBmr(profile){
  const base=(10*profile.weight_kg)+(6.25*profile.height_cm)-(5*profile.age);
  return Math.round(base + (profile.sex==="female" ? -161 : 5));
}

function goalFromWeights(weight, target){
  if(!target || Math.abs(target-weight)<1) {
    return {goal:"maintain", calorie_delta:0, deficit_target:0, label:"Maintain"};
  }
  if(target<weight) {
    return {goal:"cut", calorie_delta:-400, deficit_target:400, label:"Cut"};
  }
  return {goal:"gain", calorie_delta:250, deficit_target:0, label:"Gain"};
}

function applyWelcomeProfile({weight, height, age, activityMult, targetWeight}){
  const goal=goalFromWeights(weight, targetWeight);
  const profile={
    ...(STORE.profile||{}),
    weight_kg:weight,
    height_cm:height,
    age,
    sex:(STORE.profile&&STORE.profile.sex)||"male",
    activityMult,
    protein_per_kg:(STORE.profile&&STORE.profile.protein_per_kg)||2.0,
    target_weight_kg:targetWeight,
    onboardingComplete:true,
    ...goal,
  };
  profile.bmr=calcBmr(profile);
  profile.maintenance=Math.round(profile.bmr*activityMult);
  STORE.profile=profile;
  STORE.weights=STORE.weights||[];
  const today=localDateString();
  if(!STORE.weights.some(w=>w.date===today)) STORE.weights.push({date:today, kg:weight});
  saveStore(STORE);
}

function profileIncomplete(){
  const p=STORE.profile||{};
  return !p.onboardingComplete || !p.weight_kg || !p.height_cm || !p.age || !p.target_weight_kg;
}

function recordAiUsage(usage){
  if(!usage) return;
  const inputTokens=usage.inputTokens||0;
  const outputTokens=usage.outputTokens||0;
  STORE.aiUsage=STORE.aiUsage||[];
  STORE.aiUsage.push({
    id:"ai"+Date.now()+Math.random().toString(36).slice(2,6),
    createdAt:new Date().toISOString(),
    provider:usage.provider||"anthropic",
    model:usage.model||"",
    requestType:usage.requestType||"text",
    inputTokens,
    outputTokens,
    totalTokens:inputTokens+outputTokens,
  });
  persistAiUsage(usage);
  saveStore(STORE);
}

function aiUsageSummary(){
  const now=new Date();
  const month=now.toISOString().slice(0,7);
  const all=STORE.aiUsage||[];
  const monthRows=all.filter(u=>(u.createdAt||"").slice(0,7)===month);
  return {
    totalRequests:all.length,
    monthRequests:monthRows.length,
    monthImages:monthRows.filter(u=>u.requestType==="image").length,
    monthTokens:monthRows.reduce((sum,u)=>sum+(u.totalTokens||0),0),
  };
}

function renderAiUsageStatus(){
  const el=document.getElementById("aiUsageStatus");
  if(!el) return;
  const s=aiUsageSummary();
  const cell=(label,value)=>`<div><div style="color:var(--faint); font-size:10.5px; text-transform:uppercase; letter-spacing:0.05em">${label}</div><div class="mono" style="font-weight:700; margin-top:2px">${value}</div></div>`;
  el.innerHTML=[
    cell("This month", s.monthRequests+" req"),
    cell("Photo scans", s.monthImages),
    cell("Month tokens", fmt0(s.monthTokens)),
    cell("All time", s.totalRequests+" req"),
  ].join("");
}

// --- Bring-your-own AI key (OpenRouter) ---
async function aiKeyCall(action, data={}){
  const response=await fetch("/api/ai-key",{method:"POST",headers:{"Content-Type":"application/json","Authorization":"Bearer "+(await accessToken())},
    body:JSON.stringify({action, ...data})});
  const result=await response.json().catch(()=>({ok:false,error:"Invalid response from the server."}));
  if(!result.ok) throw new Error(result.error||"AI key request failed.");
  return result;
}
function setAiKeyUi({hasKey=false, model="", message=""}={}){
  const status=document.getElementById("aiKeyStatus");
  const removeBtn=document.getElementById("aiKeyRemove");
  const modelInput=document.getElementById("aiModelInput");
  if(!status) return;
  if(removeBtn) removeBtn.style.display=hasKey?"inline-flex":"none";
  if(model && modelInput && !modelInput.value) modelInput.value=model;
  if(message){ status.textContent=message; return; }
  status.textContent=hasKey
    ? `On · using your OpenRouter key with ${model||"your model"}`
    : "Off · requests use the app's AI budget";
}
async function renderAiKeyStatus(){
  const msg=document.getElementById("aiKeyMsg");
  if(msg) msg.textContent="";
  const input=document.getElementById("aiKeyInput");
  if(input) input.value="";
  if(!ID_TOKEN){ setAiKeyUi({message:"Sign in to use your own AI key."}); return; }
  setAiKeyUi({message:"Checking…"});
  try{
    const result=await aiKeyCall("status");
    setAiKeyUi({hasKey:result.hasKey, model:result.model});
  }catch(e){ setAiKeyUi({message:e.message}); }
}

function setAvatar(el, coach){
  if(!el) return;
  el.textContent="";
  el.style.backgroundImage=`url("${coach.image}")`;
  el.title=coach.label;
}

function renderCoachIdentity(){
  const coach=selectedCoach();
  document.getElementById("coachHeaderName").textContent=coach.label;
  setAvatar(document.getElementById("coachHeaderAvatar"), coach);
  const picker=document.getElementById("coachPicker");
  if(picker){
    picker.innerHTML=COACHES.map(c=>`<button class="coachPick ${c.id===coach.id?"on":""}" data-coach="${c.id}" title="${c.label}" aria-label="${c.label}" style="background-image:url('${c.image}')"></button>`).join("");
    picker.querySelectorAll("[data-coach]").forEach(btn=>btn.onclick=()=>setCoach(btn.dataset.coach));
  }
}

function fillAccountProfileForm(){
  const p=STORE.profile||{};
  document.getElementById("acctWeight").value=p.weight_kg||"";
  document.getElementById("acctHeight").value=p.height_cm||"";
  document.getElementById("acctAge").value=p.age||"";
  document.getElementById("acctActivity").value=String(p.activityMult||1.2);
  document.getElementById("acctTarget").value=p.target_weight_kg||p.weight_kg||"";
  document.getElementById("acctProfileMsg").textContent=profileIncomplete()?"Add these details for better calorie targets.":"";
}

function saveAccountProfile(){
  const weight=parseFloat(document.getElementById("acctWeight").value);
  const height=parseFloat(document.getElementById("acctHeight").value);
  const age=parseInt(document.getElementById("acctAge").value,10);
  const activityMult=parseFloat(document.getElementById("acctActivity").value);
  const targetWeight=parseFloat(document.getElementById("acctTarget").value);
  const msg=document.getElementById("acctProfileMsg");
  if(!weight||weight<30||weight>250){ msg.textContent="Check weight."; return; }
  if(!height||height<120||height>230){ msg.textContent="Check height."; return; }
  if(!age||age<13||age>100){ msg.textContent="Check age."; return; }
  if(!targetWeight||targetWeight<30||targetWeight>250){ msg.textContent="Check target."; return; }
  applyWelcomeProfile({weight,height,age,activityMult,targetWeight});
  msg.textContent="Saved.";
  renderCalories();
}

function desiredCalorieDelta(profile){
  if(typeof profile.calorie_delta==="number") return profile.calorie_delta;
  return -(profile.deficit_target||400);
}

function goalText(profile){
  const d=desiredCalorieDelta(profile);
  if(d<0) return "−"+fmt0(Math.abs(d))+" kcal";
  if(d>0) return "+"+fmt0(d)+" kcal";
  return "maintenance";
}

function schedulePush(){
  if(!ID_TOKEN) return;            // not signed in → local only
  if(!FIRST_PULL_DONE) return;     // never push before we've loaded from the server
  clearTimeout(pushTimer);
  pushTimer=setTimeout(pushNow, 1500);
}
async function pushNow(){
  if(!ID_TOKEN) return;
  if(!FIRST_PULL_DONE) return;
  setSyncStatus("Saving…","wait");
  try{
    await saveAll(STORE);
    const t=new Date().toLocaleTimeString(); setSyncStatus("Saved ✓ "+t,"ok");
  }catch(e){ setSyncStatus("Save error: "+(e.message||e),"err"); }
}
async function pullNow(){
  if(!ID_TOKEN) return;
  setSyncStatus("Loading your data…","wait");
  try{
    const remote=await loadAll();
    // Most collections now round-trip through Supabase, so use the remote payload as
    // the signed-in source of truth while keeping local cache as the offline fallback.
    const hasRemote=remote.weights.length||remote.entries.length||remote.ouraDaily.length||remote.profile.onboardingComplete;
    if(hasRemote){
      if(remote.profile&&Object.keys(remote.profile).length) STORE.profile=remote.profile;
      if(remote.coachId) STORE.coachId=remote.coachId;
      STORE.seedImported=remote.seedImported;
      STORE.weights=remote.weights;
      STORE.entries=remote.entries;
      STORE.creatine=remote.creatine;
      STORE.food=remote.food;
      STORE.foodFavorites=remote.foodFavorites;
      STORE.strengthCycle=remote.strengthCycle;
      STORE.aiUsage=remote.aiUsage;
      STORE.ouraDaily=remote.ouraDaily;
      try{ localStorage.setItem(LS_KEY, JSON.stringify(STORE)); }catch(e){}
      FIRST_PULL_DONE=true;
    } else {
      // brand-new account: start blank, run onboarding.
      STORE.weights=STORE.weights||[]; STORE.aiUsage=STORE.aiUsage||[];
      STORE.seedImported=true;
      if(STORE.profile) STORE.profile.onboardingComplete=false;
      try{ localStorage.setItem(LS_KEY, JSON.stringify(STORE)); }catch(e){}
      FIRST_PULL_DONE=true;
      startOnboardingChat();
    }
    const t=new Date().toLocaleTimeString(); setSyncStatus("Synced ✓ "+t,"ok");
    buildStrip(); buildSelect(); renderStrength(); rebuildDatalist();
    if(document.getElementById("view-overview").classList.contains("on")) renderOverview();
    if(document.getElementById("view-cardio").classList.contains("on")) buildCardio();
    if(document.getElementById("view-calories").classList.contains("on")) renderCalories();
    if(!new URLSearchParams(location.search).has("oura")) maybeAutoSyncOura();
  }catch(e){ setSyncStatus("Load error: "+(e.message||e),"err"); }
}
// Persist a newly added workout/cardio entry to Supabase (entries are append-only).
// STORE already holds it for immediate UI; this writes the durable rows.
async function persistNewEntry(entry){
  try{ setSyncStatus("Saving…","wait"); await insertEntry(entry); setSyncStatus("Saved ✓ "+new Date().toLocaleTimeString(),"ok"); }
  catch(e){ setSyncStatus("Couldn't save to the cloud: "+(e.message||e),"err"); }
}
async function persistNewEntries(entries){
  try{ await insertEntries(entries); }
  catch(e){ setSyncStatus("Some items didn't save to the cloud: "+(e.message||e),"err"); }
}
function setSyncStatus(msg,kind){
  const el=document.getElementById("syncStatus"); if(el){
    const col=kind==="ok"?"var(--green)":kind==="err"?"var(--red)":kind==="wait"?"var(--amber)":"var(--muted)";
    el.style.color=col; el.textContent=msg;
  }
  const b=document.getElementById("acctBtn");
  if(b&&CURRENT_USER){ b.textContent=(CURRENT_USER.name||"Account").split(" ")[0]; }
}

/* ---- Google Sign-In ---- */
function useSignedInUser(newUser, authToken="session"){
  // if switching accounts on this device, wipe local cache so we don't show stale data
  const prevSub=localStorage.getItem("strengthlog.sub");
  if(prevSub && newUser.sub && prevSub!==newUser.sub){
    STORE={entries:[],food:[],foodFavorites:[],weights:[],hiddenFood:[],profile:JSON.parse(JSON.stringify(DB.profile)),seedImported:false};
    try{ localStorage.setItem(LS_KEY, JSON.stringify(STORE)); }catch(e){}
  }
  if(newUser.sub) localStorage.setItem("strengthlog.sub", newUser.sub);
  CURRENT_USER=newUser;
  ID_TOKEN=authToken;
  FIRST_PULL_DONE=false;
  sessionStorage.removeItem("idtoken");
  showApp();
  pullNow().finally(handleIntegrationReturns);
}
async function restoreAppSession(){
  try{
    const user=await currentUser();     // reads the persisted Supabase session (no network)
    if(!user) return false;
    useSignedInUser(user);
    return true;
  }catch(e){ return false; }
}
async function renewAppSession(){ /* Supabase auto-refreshes the session; nothing to do */ }
async function handleCredential(resp){
  try{
    const user=await signInWithGoogleCredential(resp.credential, SIGNIN_NONCE);
    if(!user) throw new Error("Sign-in did not return a session.");
    useSignedInUser(user);
  }catch(e){
    setSyncStatus("Google sign-in failed: "+(e.message||e),"err");
  }
}
function showApp(){
  document.getElementById("signinOverlay").style.display="none";
  document.getElementById("appWrap").style.display="block";
  document.getElementById("coachFab").style.display="block";
  if(document.getElementById("view-overview").classList.contains("on")) renderOverview();
  const b=document.getElementById("acctBtn");
  if(b&&CURRENT_USER) b.textContent=(CURRENT_USER.name||"Account").split(" ")[0];
  if(new URLSearchParams(location.search).has("welcomePreview")) startOnboardingChat();
  if(STORE.profile && STORE.profile.onboardingComplete===false) startOnboardingChat();
}
function requireSignIn(){
  clearStravaActivities();
  ID_TOKEN=null; CURRENT_USER=null; sessionStorage.removeItem("idtoken");
  document.getElementById("appWrap").style.display="none";
  document.getElementById("coachFab").style.display="none";
  document.getElementById("coachOverlay").style.display="none";
  document.getElementById("signinOverlay").style.display="flex";
  initGoogle();
}
function showLocalDevSignIn(message){
  const btnWrap=document.getElementById("gsiButton");
  const msg=document.getElementById("signinMsg");
  if(msg) msg.textContent=message||"Local API config is unavailable. You can continue in local-only mode.";
  if(!btnWrap || btnWrap.dataset.localReady) return;
  btnWrap.dataset.localReady="1";
  btnWrap.innerHTML=`<button class="primary" id="localDevBtn" style="border-radius:22px; padding:11px 18px">Continue locally</button>`;
  document.getElementById("localDevBtn").addEventListener("click",()=>{
    ID_TOKEN=null;
    CURRENT_USER={email:"local@strength-log.dev", name:"Local dev", sub:"local-dev"};
    FIRST_PULL_DONE=false;
    showApp();
    toast("Local-only mode: sync and AI calls need Vercel/API config.");
  });
}
async function initGoogle(){
  if(GOOGLE_INITIALIZED) return;
  if(!window.google||!google.accounts){ setTimeout(initGoogle,300); return; }
  if(!CLIENT_ID_RESOLVED){
    // fetch the public client ID from the server, then retry
    fetch("/api/config").then(r=>r.json()).then(j=>{
      CLIENT_ID_RESOLVED=j.clientId||"";
      if(!CLIENT_ID_RESOLVED){ showLocalDevSignIn("No Google client ID returned. Continue locally, or run through Vercel with env vars."); return; }
      initGoogle();
    }).catch(()=>{ showLocalDevSignIn("Couldn't reach /api/config. Continue locally, or run the Vercel API runtime."); });
    return;
  }
  // One-tap + Supabase nonce: Google gets the hashed value, Supabase gets the raw one.
  const {raw,hashed}=await makeNonce();
  SIGNIN_NONCE=raw;
  google.accounts.id.initialize({client_id:CLIENT_ID_RESOLVED, callback:handleCredential, auto_select:true, nonce:hashed});
  GOOGLE_INITIALIZED=true;
  google.accounts.id.renderButton(document.getElementById("gsiButton"),
    {theme:"filled_black", size:"large", text:"continue_with", shape:"pill", width:280, locale:"en"});
  google.accounts.id.prompt();
}

function showWelcomeModal(){
  const modal=document.getElementById("welcomeModal");
  if(!modal) return;
  const p=STORE.profile||DB.profile;
  document.getElementById("welcomeWeight").value=p.weight_kg||"";
  document.getElementById("welcomeHeight").value=p.height_cm||"";
  document.getElementById("welcomeAge").value=p.age||"";
  document.getElementById("welcomeActivity").value=String(p.activityMult||1.2);
  document.getElementById("welcomeTarget").value=p.target_weight_kg||p.weight_kg||"";
  document.getElementById("welcomeError").textContent="";
  modal.style.display="flex";
}

function closeWelcomeModal(){
  const modal=document.getElementById("welcomeModal");
  if(modal) modal.style.display="none";
}

function saveWelcomeProfile(){
  const weight=parseFloat(document.getElementById("welcomeWeight").value);
  const height=parseFloat(document.getElementById("welcomeHeight").value);
  const age=parseInt(document.getElementById("welcomeAge").value,10);
  const activityMult=parseFloat(document.getElementById("welcomeActivity").value);
  const targetWeight=parseFloat(document.getElementById("welcomeTarget").value);
  const err=document.getElementById("welcomeError");
  if(!weight||weight<30||weight>250){ err.textContent="Enter a realistic current weight in kg."; return; }
  if(!height||height<120||height>230){ err.textContent="Enter a realistic height in cm."; return; }
  if(!age||age<13||age>100){ err.textContent="Enter a realistic age."; return; }
  if(!targetWeight||targetWeight<30||targetWeight>250){ err.textContent="Enter a realistic target weight in kg."; return; }
  applyWelcomeProfile({weight,height,age,activityMult,targetWeight});
  closeWelcomeModal();
  buildStrip(); buildSelect(); renderStrength(); rebuildDatalist();
  if(document.getElementById("view-cardio").classList.contains("on")) buildCardio();
  if(document.getElementById("view-calories").classList.contains("on")) renderCalories();
  else renderCalories();
  toast("Profile set up ✓");
}

let STORE = loadStore();
if(!STORE.profile) STORE.profile = JSON.parse(JSON.stringify(DB.profile));
if(!STORE.weights) STORE.weights = [];
if(!STORE.creatine) STORE.creatine = [];
if(!STORE.foodFavorites) STORE.foodFavorites = [];
if(!STORE.ouraDaily) STORE.ouraDaily = [];
// never show the built-in demo data in the multi-user app; real data comes from the Sheet
if(typeof STORE.seedImported==="undefined") STORE.seedImported = true;

function entries(){ const base = STORE.seedImported ? [] : DB.entries; return base.concat(STORE.entries).slice().sort((a,b)=> a.date<b.date?-1:1); }
function strengthEntries(){ return entries().filter(e=>e.kind==="strength"); }
function cardioEntries(){ return entries().filter(e=>e.kind==="cardio"); }
function foodEntries(){ const hidden=STORE.hiddenFood||[]; const base = STORE.seedImported ? [] : (DB.food||[]); return base.concat(STORE.food||[]).filter(f=>!hidden.includes(f._id)); }
function foodFavoriteEntries(){
  return (STORE.foodFavorites||[]).filter(f=>f&&f.name).slice().sort((a,b)=>(a.name||"").localeCompare(b.name||""));
}

function fmt(n){ if(n===null||n===undefined) return "—"; return (Math.round(n*10)/10).toString(); }
function fmt0(n){ return Math.round(n).toLocaleString(); }
function fmtDate(d){ const [y,m,da]=d.split("-"); return `${da}/${m}`; }
function localDateString(date=new Date()){
  const y=date.getFullYear();
  const m=String(date.getMonth()+1).padStart(2,"0");
  const d=String(date.getDate()).padStart(2,"0");
  return `${y}-${m}-${d}`;
}
function validCalendarDate(value){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(value||"")) return false;
  const [y,m,d]=value.split("-").map(Number);
  const date=new Date(y,m-1,d);
  return date.getFullYear()===y&&date.getMonth()===m-1&&date.getDate()===d;
}
function addLocalDays(ymd, days){
  const [y,m,d]=ymd.split("-").map(Number);
  const date=new Date(y,m-1,d);
  date.setDate(date.getDate()+days);
  return localDateString(date);
}
function pace(min){ const m=Math.floor(min); const s=Math.round((min-m)*60); return `${m}:${s.toString().padStart(2,'0')}`; }

let toastTimer=null;
function toast(msg){ const t=document.getElementById("toast"); t.textContent=msg; t.classList.add("show");
  clearTimeout(toastTimer); toastTimer=setTimeout(()=>t.classList.remove("show"),2200); }

/* ===================== STRENGTH ===================== */
function isAssisted(name){ return /assisted/i.test(name); }
function isBodyweight(sets){ return sets.every(s=> s.weight===0); }
function hasLevels(sets){ return sets.some(s=> s.weight===null); }
function setLabel(set){
  if(set.duration_sec) return `${set.duration_sec}s`;
  const weight=set.weight===null?"lvl":set.weight===0?"BW":set.weight;
  return `${set.reps}×${weight}`;
}

function sessionMetric(ex, metric){
  const sets=ex.sets;
  if(metric==="volume"){ let v=0,any=false; sets.forEach(s=>{ if(typeof s.weight==="number"&&s.weight>0){v+=s.reps*s.weight;any=true;} }); return any?v:null; }
  const assisted=isAssisted(ex.name), bw=isBodyweight(sets), levels=hasLevels(sets);
  if(metric==="topweight"){
    if(assisted){ let b=null; sets.forEach(s=>{ if(typeof s.weight==="number"){ if(b===null||s.weight>b.weight||(s.weight===b.weight&&s.reps>b.reps)) b=s; } }); return b?b.weight:null; }
    if(bw) return Math.max(...sets.map(s=>s.reps));
    if(levels) return null;
    let mx=null; sets.forEach(s=>{ if(typeof s.weight==="number"&&s.weight>0){ if(mx===null||s.weight>mx) mx=s.weight; } }); return mx;
  }
  if(assisted){ let b=null; sets.forEach(s=>{ if(typeof s.weight==="number"){ const sc=s.weight*(1+s.reps/30); if(b===null||sc>b) b=sc; } }); return b; }
  if(bw) return Math.max(...sets.map(s=>s.reps));
  if(levels) return null;
  let b=null; sets.forEach(s=>{ if(typeof s.weight==="number"&&s.weight>0){ const sc=s.weight*(1+s.reps/30); if(b===null||sc>b) b=sc; } }); return b;
}
function exerciseSeries(name, metric){
  const out=[]; strengthEntries().forEach(s=> s.exercises.forEach(ex=>{ if(ex.name===name){ const v=sessionMetric(ex,metric); if(v!==null&&v!==undefined) out.push({date:s.date,value:v}); } })); return out;
}
function exerciseList(){
  const seen={}; strengthEntries().forEach(s=> s.exercises.forEach(e=>{ seen[e.name]=(seen[e.name]||0)+1; }));
  return Object.keys(seen).sort((a,b)=>{ const ga=muscleOf(a),gb=muscleOf(b); if(ga!==gb) return ga<gb?-1:1; return a<b?-1:1; }).map(n=>({name:n,count:seen[n],muscle:muscleOf(n)}));
}
const TREND_RANGES={week:{days:7,label:"week"},month:{days:30,label:"month"},sixMonths:{days:183,label:"6 months"},year:{days:365,label:"year"}};
function rowsInTrendRange(rows,rangeKey){
  const range=TREND_RANGES[rangeKey]||TREND_RANGES.week;
  const cutoff=Date.parse(localDateString()+"T00:00:00Z")-range.days*86400000;
  return rows.filter(row=>Date.parse(row.date+"T00:00:00Z")>=cutoff);
}
let CURRENT_EX="Bench Press", CURRENT_METRIC="topweight", chart=null;
let STRENGTH_RANGE=localStorage.getItem("strengthlog.strengthRange")||"sixMonths";
if(!TREND_RANGES[STRENGTH_RANGE]) STRENGTH_RANGE="sixMonths";

function metricMeta(name){
  const allSets=[]; strengthEntries().forEach(s=>s.exercises.forEach(e=>{ if(e.name===name) allSets.push(...e.sets); }));
  const bw=allSets.length&&allSets.every(s=>s.weight===0); const levels=allSets.some(s=>s.weight===null);
  return {assisted:isAssisted(name),bw,levels};
}
function buildStrip(){
  const ss=rowsInTrendRange(strengthEntries(),STRENGTH_RANGE); const types={Push:0,Pull:0,Legs:0,Other:0}; let sets=0,vol=0;
  ss.forEach(s=>{ types[s.type]=(types[s.type]||0)+1; s.exercises.forEach(e=>e.sets.forEach(st=>{ sets++; if(typeof st.weight==="number"&&st.weight>0) vol+=st.reps*st.weight; })); });
  document.getElementById("strip").innerHTML=`
    <div class="stat"><div class="k">Sessions</div><div class="v mono">${ss.length}</div></div>
    <div class="stat"><div class="k">Working volume</div><div class="v mono">${(vol/1000).toFixed(1)}<small> t</small></div></div>
    <div class="stat"><div class="k">Total sets</div><div class="v mono">${sets}</div></div>
    <div class="stat"><div class="k">Push / Pull / Legs</div><div class="v mono" style="font-size:19px">${types.Push} · ${types.Pull} · ${types.Legs}</div></div>`;
}

function renderOverview(){
  const today=localDateString();
  const start=addLocalDays(today,-6);
  const training=entries().filter(entry=>validCalendarDate(entry.date)&&entry.date<=today);
  const week=training.filter(entry=>entry.date>=start);
  const {intake,protein}=dayTotals(today);
  const stats=[
    ["Strength sessions",week.filter(entry=>entry.kind==="strength").length,"","Last 7 days"],
    ["Cardio sessions",week.filter(entry=>entry.kind==="cardio").length,"","Last 7 days"],
    ["Calories logged",fmt0(intake),"kcal","Today"],
    ["Protein logged",fmt0(protein),"g","Today"],
  ];
  document.getElementById("overviewDate").textContent=new Intl.DateTimeFormat("en",{dateStyle:"full"}).format(new Date());
  document.getElementById("overviewStats").innerHTML=stats.map(([label,value,unit,period])=>
    `<div class="stat"><div class="k">${label}</div><div class="v mono">${value} <small>${unit}</small></div><div class="statPeriod">${period}</div></div>`).join("");
  const recent=training.slice(-5).reverse();
  document.getElementById("overviewActivity").innerHTML=recent.length?recent.map(entry=>{
    const strength=entry.kind==="strength";
    const title=strength?(entry.name||entry.type||"Strength session"):(entry.activity||"Cardio session");
    const detail=strength?`${entry.exercises.length} exercises`:(entry.duration_min==null?"Cardio":`${fmt(entry.duration_min)} min`);
    return `<li><div><strong>${escapeHtml(title)}</strong><span>${escapeHtml(detail)}</span></div><time datetime="${entry.date}">${fmtDate(entry.date)}</time></li>`;
  }).join(""):`<li class="emptyActivity">No training logged yet.</li>`;
}

function calendarDayNumber(ymd){
  if(!validCalendarDate(ymd)) return null;
  const [year,month,day]=ymd.split("-").map(Number);
  return Math.floor(Date.UTC(year,month-1,day)/86400000);
}

function strengthCycleProgress(cycle=STORE.strengthCycle,today=localDateString()){
  if(!cycle||!validCalendarDate(cycle.startDate)) return null;
  const elapsedDays=calendarDayNumber(today)-calendarDayNumber(cycle.startDate);
  const totalWeeks=Number.isInteger(Number(cycle.totalWeeks))?Math.max(1,Math.min(52,Number(cycle.totalWeeks))):null;
  if(elapsedDays<0) return {elapsedDays,totalWeeks,currentWeek:0,completedWeeks:0,progress:0};
  const currentWeek=Math.floor(elapsedDays/7)+1;
  const completedWeeks=Math.floor(elapsedDays/7);
  return {elapsedDays,totalWeeks,currentWeek,completedWeeks,progress:totalWeeks?Math.min(100,(elapsedDays/(totalWeeks*7))*100):0};
}

function cyclePhase(progress){
  if(!progress||progress.currentWeek<1) return "not started";
  if(!progress.totalWeeks) return "in progress";
  const ratio=progress.currentWeek/progress.totalWeeks;
  if(ratio>1) return "past the planned end";
  if(ratio<=0.34) return "early";
  if(ratio<=0.75) return "middle";
  return "late";
}

function renderStrengthCycle(){
  const summary=document.getElementById("cycleSummary");
  const edit=document.getElementById("cycleEdit");
  const remove=document.getElementById("cycleRemove");
  const cycle=STORE.strengthCycle;
  const progress=strengthCycleProgress(cycle);
  if(!cycle||!progress){
    summary.innerHTML=`<div class="cycleEyebrow">Current cycle</div><div class="cycleMain"><h2 id="cycleTitle">No active strength cycle</h2></div><div class="cycleEmpty">Add your mesocycle start date so progress and coaching stay in context.</div>`;
    edit.textContent="Set cycle";
    remove.style.display="none";
    return;
  }
  const daysUntil=Math.abs(progress.elapsedDays);
  const weekLabel=progress.currentWeek<1?`Starts in ${daysUntil} day${daysUntil===1?"":"s"}`:
    `Week ${progress.currentWeek}${progress.totalWeeks?` of ${progress.totalWeeks}`:""}`;
  const completedLabel=progress.currentWeek<1?`Starts ${cycle.startDate}`:
    `${progress.completedWeeks} full week${progress.completedWeeks===1?"":"s"} completed · started ${cycle.startDate}`;
  summary.innerHTML=`<div class="cycleEyebrow">Current cycle</div><div class="cycleMain"><h2 id="cycleTitle">${escapeHtml(cycle.name)}</h2><span class="cycleWeek">${weekLabel}</span></div><div class="cycleMeta">${completedLabel}</div>${progress.totalWeeks?`<div class="cycleProgress" aria-label="Cycle progress"><span style="width:${progress.progress}%"></span></div>`:""}`;
  edit.textContent="Edit cycle";
  remove.style.display="";
}

function openStrengthCycleForm(){
  const cycle=STORE.strengthCycle||{};
  document.getElementById("cycleName").value=cycle.name||"Strength mesocycle";
  document.getElementById("cycleStart").value=cycle.startDate||localDateString();
  document.getElementById("cycleWeeks").value=cycle.totalWeeks||8;
  document.querySelector(".cycleCard").classList.add("editing");
}

function closeStrengthCycleForm(){ document.querySelector(".cycleCard").classList.remove("editing"); }

function saveStrengthCycle(){
  const name=document.getElementById("cycleName").value.trim();
  const startDate=document.getElementById("cycleStart").value;
  const totalWeeks=Number(document.getElementById("cycleWeeks").value);
  if(!name){ toast("Give the cycle a name"); return; }
  if(!validCalendarDate(startDate)){ toast("Pick a valid start date"); return; }
  if(!Number.isInteger(totalWeeks)||totalWeeks<1||totalWeeks>52){ toast("Planned weeks must be between 1 and 52"); return; }
  STORE.strengthCycle={name,startDate,totalWeeks};
  persistStrengthCycle(STORE.strengthCycle);
  saveStore(STORE);
  closeStrengthCycleForm();
  renderStrengthCycle();
  toast("Strength cycle saved ✓");
}

function strengthCycleCoachContext(strength=strengthEntries()){
  const cycle=STORE.strengthCycle;
  const progress=strengthCycleProgress(cycle);
  if(!cycle||!progress) return "No current strength cycle is set.";
  if(progress.currentWeek<1) return `[Current strength cycle] ${cycle.name} starts ${cycle.startDate} (${Math.abs(progress.elapsedDays)} days from now).`;
  const sessionsInCycle=strength.filter(session=>session.date>=cycle.startDate).length;
  return `[Current strength cycle] ${cycle.name}, started ${cycle.startDate}; currently week ${progress.currentWeek}${progress.totalWeeks?` of ${progress.totalWeeks}`:""}, ${progress.completedWeeks} full weeks completed, ${cyclePhase(progress)} phase, ${sessionsInCycle} strength sessions logged during this cycle.`;
}

function buildSelect(){
  const sel=document.getElementById("exSelect"); const list=exerciseList(); let html="",lastG=null;
  list.forEach(e=>{ if(e.muscle!==lastG){ if(lastG!==null) html+="</optgroup>"; html+=`<optgroup label="${e.muscle}">`; lastG=e.muscle; } html+=`<option value="${e.name.replace(/"/g,'&quot;')}">${e.name} (${e.count})</option>`; });
  if(lastG!==null) html+="</optgroup>"; sel.innerHTML=html;
  if(!list.find(e=>e.name===CURRENT_EX)&&list.length) CURRENT_EX=list[0].name; sel.value=CURRENT_EX;
}
function renderStrength(){
  renderStrengthCycle();
  document.querySelectorAll("#strengthRangeSeg button").forEach(button=>button.classList.toggle("on",button.dataset.range===STRENGTH_RANGE));
  const meta=metricMeta(CURRENT_EX); const series=rowsInTrendRange(exerciseSeries(CURRENT_EX,CURRENT_METRIC),STRENGTH_RANGE);
  document.getElementById("exName").textContent=CURRENT_EX;
  document.getElementById("exTag").textContent=muscleOf(CURRENT_EX);
  document.getElementById("histExName").textContent=CURRENT_EX;
  let unit="kg",note="";
  if(meta.assisted){ unit=""; note="Assistance load (kg). Less assistance = stronger — the line climbing toward zero is progress."; }
  else if(meta.bw){ unit=" reps"; note="Bodyweight exercise — tracking reps in the top set."; }
  else if(meta.levels&&CURRENT_METRIC!=="volume"){ note="Some sessions use machine levels, so only weighted sessions appear here."; }
  if(CURRENT_METRIC==="volume"){ unit=" kg"; note="Total weighted volume (reps × weight, summed across sets)."; }
  if(CURRENT_METRIC==="e1rm"&&!meta.assisted&&!meta.bw) note="Epley estimate from your best working set: weight × (1 + reps/30).";
  if(CURRENT_METRIC==="topweight"&&meta.assisted) note="Least assistance used in a session (closer to 0 is stronger).";
  document.getElementById("metricNote").textContent=note;
  const dEl=document.getElementById("exDelta");
  if(series.length>=2){ const a=series[0].value,b=series[series.length-1].value,diff=b-a;
    const cls=diff>0.05?"up":diff<-0.05?"down":"flat"; const arrow=cls==="up"?"▲":cls==="down"?"▼":"●";
    dEl.innerHTML=`<span class="${cls}">${arrow} ${diff>0?"+":""}${fmt(diff)}${unit}</span> <span style="color:var(--faint)">selected period</span>`;
  } else dEl.innerHTML=`<span class="flat">${series.length?'single session':'no sessions'} in selected period</span>`;
  drawLine("mainChart", series, unit, meta);
  buildHist(); buildPR();
}
function drawLine(canvasId, series, unit, meta){
  if(typeof Chart==="undefined") return;
  const ctx=document.getElementById(canvasId); const labels=series.map(p=>fmtDate(p.date)); const vals=series.map(p=>p.value);
  if(chart&&canvasId==="mainChart") chart.destroy();
  const grad=ctx.getContext("2d").createLinearGradient(0,0,0,300);
  grad.addColorStop(0,"rgba(66,217,192,0.22)"); grad.addColorStop(1,"rgba(66,217,192,0.01)");
  let runMax=-Infinity; const prF=vals.map(v=>{ const p=v>runMax; if(v>runMax)runMax=v; return p; });
  const c=new Chart(ctx,{type:"line",data:{labels,datasets:[{data:vals,borderColor:"#42d9c0",backgroundColor:grad,fill:true,borderWidth:2.5,tension:0.28,
    pointRadius:vals.map((v,i)=>prF[i]?5:3.5),pointBackgroundColor:vals.map((v,i)=>prF[i]?"#42d9c0":"#182433"),pointBorderColor:"#42d9c0",pointBorderWidth:2,pointHoverRadius:6}]},
    options:{responsive:true,maintainAspectRatio:false,interaction:{intersect:false,mode:"index"},
      plugins:{legend:{display:false},tooltip:{backgroundColor:"#0e1116",borderColor:"#2c323d",borderWidth:1,titleColor:"#e8eaed",bodyColor:"#f5a623",padding:11,displayColors:false,
        titleFont:{family:"Inter",weight:"600",size:12},bodyFont:{family:"SF Mono, monospace",size:14,weight:"700"},
        callbacks:{title:(it)=>series[it[0].dataIndex].date,label:(it)=>`${fmt(it.raw)}${unit}${prF[it.dataIndex]?"   ★ PR":""}`}}},
      scales:{x:{grid:{color:"rgba(44,50,61,0.5)"},ticks:{color:"#5a626f",font:{family:"SF Mono, monospace",size:10.5},maxRotation:0}},
        y:{grid:{color:"rgba(44,50,61,0.5)"},ticks:{color:"#5a626f",font:{family:"SF Mono, monospace",size:10.5}}}}}});
  if(canvasId==="mainChart") chart=c;
}
function buildHist(){
  const rows=[]; let runMax=-Infinity;
  rowsInTrendRange(strengthEntries(),STRENGTH_RANGE).forEach(s=>s.exercises.forEach(e=>{ if(e.name===CURRENT_EX){ const m=sessionMetric(e,"e1rm"); const pr=m!==null&&m>runMax; if(m!==null&&m>runMax)runMax=m; rows.push({date:s.date,sets:e.sets,e1:m,pr}); } }));
  rows.reverse(); let html=`<tr><th>Date</th><th>Sets (reps × kg)</th><th class="r">e1RM</th></tr>`;
  rows.forEach(r=>{ const pills=r.sets.map(st=>`<span class="setpill mono">${setLabel(st)}</span>`).join("");
    html+=`<tr><td class="mono" style="white-space:nowrap">${r.date}</td><td>${pills}</td><td class="r mono ${r.pr?'pr':''}">${r.e1===null?"—":fmt(r.e1)}${r.pr?" ★":""}</td></tr>`; });
  document.getElementById("histTable").innerHTML=html;
}
function buildPR(){
  const best={}; strengthEntries().forEach(s=>s.exercises.forEach(e=>{ const m=sessionMetric(e,"e1rm"); if(m===null) return;
    if(!best[e.name]||m>best[e.name].val) best[e.name]={val:m,date:s.date,muscle:muscleOf(e.name),assisted:isAssisted(e.name),bw:isBodyweight(e.sets)}; }));
  const arr=Object.keys(best).map(n=>({name:n,...best[n]})).filter(x=>!x.assisted&&!x.bw).sort((a,b)=>b.val-a.val).slice(0,10);
  let html=`<tr><th>Exercise</th><th class="r">e1RM</th></tr>`;
  arr.forEach(x=>{ html+=`<tr><td>${x.name}<div style="color:var(--faint);font-size:11px">${x.muscle} · ${x.date}</div></td><td class="r mono pr">${fmt(x.val)}<small style="color:var(--faint)"> kg</small></td></tr>`; });
  document.getElementById("prTable").innerHTML=html;
}

/* ===================== CARDIO ===================== */
let CARDIO_METRIC="pace", cardioChart=null, CARDIO_ACT=null;
let CARDIO_RANGE=localStorage.getItem("strengthlog.cardioRange")||"sixMonths";
if(!TREND_RANGES[CARDIO_RANGE]) CARDIO_RANGE="sixMonths";
// activities that track distance/pace; everything else is calorie-only
const DISTANCE_ACTIVITIES=["Run","Walk","Cycle","Row","Swim","Hike"];
function isDistanceActivity(name){ return DISTANCE_ACTIVITIES.some(a=> (name||"").toLowerCase().startsWith(a.toLowerCase())); }

function buildCardio(){
  const all=cardioEntries();
  document.querySelectorAll("#cardioRangeSeg button").forEach(button=>button.classList.toggle("on",button.dataset.range===CARDIO_RANGE));
  // populate activity selector from logged activities
  const acts=[...new Set(all.map(c=>c.activity||"Cardio"))];
  if(!acts.length) acts.push("Run");
  // default selection: Run if present, else first
  if(!CARDIO_ACT || !acts.includes(CARDIO_ACT)) CARDIO_ACT = acts.includes("Run")?"Run":acts[0];
  const sel=document.getElementById("cardioActSelect");
  sel.innerHTML=acts.map(a=>`<option value="${a.replace(/"/g,'&quot;')}">${a}</option>`).join("");
  sel.value=CARDIO_ACT;

  const ce=rowsInTrendRange(all.filter(c=>(c.activity||"Cardio")===CARDIO_ACT),CARDIO_RANGE);
  const distbased=isDistanceActivity(CARDIO_ACT);

  // show/hide metric buttons based on activity type; calorie-only forces "calories"
  document.querySelectorAll("#cardioSeg button").forEach(b=>{
    const m=b.dataset.m;
    b.style.display = (!distbased && (m==="pace"||m==="distance")) ? "none" : "";
  });
  if(!distbased){
    CARDIO_METRIC="calories";
    document.querySelectorAll("#cardioSeg button").forEach(x=>x.classList.toggle("on",x.dataset.m==="calories"));
  }

  let totDist=0,totTime=0,totCal=0; ce.forEach(c=>{ totDist+=c.distance_km||0; totTime+=c.duration_min||0; totCal+=c.calories||0; });
  const bestPace=ce.filter(c=>c.pace_min_km).length?Math.min(...ce.filter(c=>c.pace_min_km).map(c=>c.pace_min_km)):0;
  document.getElementById("cardioStrip").innerHTML = distbased ? `
    <div class="stat"><div class="k">Sessions</div><div class="v mono">${ce.length}</div></div>
    <div class="stat"><div class="k">Total distance</div><div class="v mono">${totDist.toFixed(1)}<small> km</small></div></div>
    <div class="stat"><div class="k">Best pace</div><div class="v mono">${bestPace?pace(bestPace):"—"}<small> /km</small></div></div>
    <div class="stat"><div class="k">Calories</div><div class="v mono">${fmt0(totCal)}</div></div>` : `
    <div class="stat"><div class="k">Sessions</div><div class="v mono">${ce.length}</div></div>
    <div class="stat"><div class="k">Total time</div><div class="v mono">${Math.round(totTime)}<small> min</small></div></div>
    <div class="stat"><div class="k">Calories</div><div class="v mono">${fmt0(totCal)}</div></div>
    <div class="stat"><div class="k">Avg / session</div><div class="v mono">${ce.length?fmt0(totCal/ce.length):0}<small> kcal</small></div></div>`;

  const series=ce.map(c=>({date:c.date, pace:c.pace_min_km, distance:c.distance_km, calories:c.calories}));
  const metric = distbased ? CARDIO_METRIC : "calories";
  const vals=series.map(p=>p[metric]); const labels=series.map(p=>fmtDate(p.date));
  const ctx=document.getElementById("cardioChart"); if(cardioChart) cardioChart.destroy();
  const grad=ctx.getContext("2d").createLinearGradient(0,0,0,300); grad.addColorStop(0,"rgba(91,155,213,0.22)"); grad.addColorStop(1,"rgba(91,155,213,0.01)");
  cardioChart=new Chart(ctx,{type:series.length===1?"bar":"line",data:{labels,datasets:[{data:vals,borderColor:"#5b9bd5",backgroundColor:series.length===1?"#5b9bd5":grad,fill:true,borderWidth:2.5,tension:0.28,pointRadius:4,pointBackgroundColor:"#5b9bd5",borderRadius:6,maxBarThickness:60}]},
    options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},tooltip:{backgroundColor:"#0e1116",borderColor:"#2c323d",borderWidth:1,titleColor:"#e8eaed",bodyColor:"#5b9bd5",padding:11,displayColors:false,
      callbacks:{title:(it)=>series[it[0].dataIndex].date,label:(it)=> metric==="pace"?pace(it.raw)+" /km":metric==="distance"?it.raw+" km":fmt0(it.raw)+" kcal"}}},
      scales:{x:{grid:{color:"rgba(44,50,61,0.5)"},ticks:{color:"#5a626f",font:{family:"SF Mono, monospace",size:10.5},maxRotation:0}},
        y:{grid:{color:"rgba(44,50,61,0.5)"},ticks:{color:"#5a626f",font:{family:"SF Mono, monospace",size:10.5},callback:v=>metric==="pace"?pace(v):v}}}}});
  document.getElementById("cardioNote").textContent = metric==="pace"?"Pace per km (lower is faster — a downward line means you're getting quicker).":metric==="distance"?"Distance per session.":"Calories burned per session.";

  // table
  let html=`<tr><th>Date</th><th>Activity</th><th class="r">Dist</th><th class="r">Time</th><th class="r">Pace</th><th class="r">kcal</th></tr>`;
  ce.slice().reverse().forEach(c=>{ html+=`<tr><td class="mono" style="white-space:nowrap">${c.date}</td><td>${c.activity}${c.note?`<div style="color:var(--faint);font-size:11px">${c.note}</div>`:""}</td>
    <td class="r mono">${c.distance_km?c.distance_km.toFixed(2):"—"}</td><td class="r mono">${c.duration_min?Math.round(c.duration_min)+'m':"—"}</td>
    <td class="r mono">${c.pace_min_km?pace(c.pace_min_km):"—"}</td><td class="r mono">${c.calories?fmt0(c.calories):"—"}</td></tr>`; });
  document.getElementById("cardioTable").innerHTML=html;
}

/* ===================== CALORIES ===================== */
let CAL_DAY=localDateString();
function profile(){ return STORE.profile; }
function workoutBurnForDay(day){
  let burn=0;
  entries().forEach(e=>{ if(e.date!==day) return;
    if(e.kind==="cardio") burn+=e.calories||0;
    else if(e.kind==="strength") burn+=STRENGTH_BURN[e.type]||280; });
  return burn;
}
function foodForDay(day){ return foodEntries().filter(f=>f.date===day); }
function creatineForDay(day){
  const grams=Number((STORE.creatine||[]).find(entry=>entry.date===day)?.grams||0);
  return Number.isFinite(grams)?Math.max(0,Math.min(20,grams)):0;
}
function creatineTarget(profileData=profile()){
  const target=Number(profileData.creatine_target_g||5);
  return [3,5,10,15,20].includes(target)?target:5;
}
function setCreatineForDay(day,grams){
  STORE.creatine=(STORE.creatine||[]).filter(entry=>entry.date!==day);
  if(grams>0) STORE.creatine.push({date:day,grams});
  persistCreatine(day, grams>0?grams:0);
}
async function persistCreatine(date, grams){
  if(!ID_TOKEN || !FIRST_PULL_DONE) return;   // only after a signed-in load
  try{ if(grams>0) await upsertCreatine(date,grams); else await deleteCreatine(date); }
  catch(e){ setSyncStatus("Couldn't save creatine to the cloud: "+(e.message||e),"err"); }
}
async function persistFoodAdd(food){
  if(!ID_TOKEN || !FIRST_PULL_DONE) return;
  try{ await insertFood(food); }catch(e){ setSyncStatus("Couldn't save food to the cloud: "+(e.message||e),"err"); }
}
async function persistFoodDelete(id){
  if(!ID_TOKEN || !FIRST_PULL_DONE) return;
  try{ await deleteFood(id); }catch(e){ setSyncStatus("Couldn't remove food in the cloud: "+(e.message||e),"err"); }
}
async function persistFavoriteAdd(fav){
  if(!ID_TOKEN || !FIRST_PULL_DONE) return;
  try{ await insertFavorite(fav); }catch(e){ setSyncStatus("Couldn't save favorite: "+(e.message||e),"err"); }
}
async function persistFavoriteDelete(id){
  if(!ID_TOKEN || !FIRST_PULL_DONE) return;
  try{ await deleteFavorite(id); }catch(e){ setSyncStatus("Couldn't remove favorite: "+(e.message||e),"err"); }
}
async function persistStrengthCycle(plan){
  if(!ID_TOKEN || !FIRST_PULL_DONE) return;
  try{ await persistStrengthCyclePlan(plan); }catch(e){ setSyncStatus("Couldn't save the cycle to the cloud: "+(e.message||e),"err"); }
}
async function persistAiUsage(usage){
  if(!ID_TOKEN || !FIRST_PULL_DONE) return;
  try{ await recordAiUsageRow(usage); }catch(e){ /* usage stats are best-effort */ }
}
function ouraForDay(day){ return (STORE.ouraDaily||[]).find(row=>row.date===day&&row.totalCalories>0)||null; }
function dayTotals(day,{includeOura=true}={}){
  const p=profile(); const maint=Math.round(p.bmr*parseFloat(p.activityMult||1.2));
  let workout=workoutBurnForDay(day);
  const foods=foodForDay(day); const intake=foods.reduce((a,f)=>a+(f.kcal||0),0);
  const protein=foods.reduce((a,f)=>a+(f.p||0),0);
  const oura=includeOura?ouraForDay(day):null;
  let base=maint, out=maint+workout;
  if(oura){
    out=oura.totalCalories;
    workout=oura.activeCalories||0;
    base=Math.max(0,out-workout);
  }
  const net=intake-out; // negative = deficit
  return {maint:base,workout,out,intake,protein,net,foods,oura};
}
function renderFoodFavorites(){
  const box=document.getElementById("foodFavorites");
  const list=document.getElementById("foodFavoriteList");
  const count=document.getElementById("foodFavoriteCount");
  if(!box||!list) return;
  const favorites=foodFavoriteEntries();
  count.textContent=favorites.length?`${favorites.length} saved`:"";
  if(!favorites.length){
    list.innerHTML=`<div class="favoriteEmpty">No favorites yet. Tap ☆ on a logged food to save it here.</div>`;
    return;
  }
  list.innerHTML=favorites.map(f=>`<div class="favoriteFood">
    <div>
      <div class="favoriteFoodName">${escapeHtml(f.name)}</div>
      <div class="macro">${f.p?`<span>P <b>${fmt(f.p)}g</b></span>`:""}${f.c?`<span>C <b>${fmt(f.c)}g</b></span>`:""}${f.fat?`<span>F <b>${fmt(f.fat)}g</b></span>`:""}</div>
    </div>
    <div class="favoriteFoodActions">
      <span class="mono">${fmt0(f.kcal)} kcal</span>
      <button class="ghost smallBtn" data-log-fav="${f._id}">Log</button>
      <button class="xBtn" data-remove-fav="${f._id}" title="Remove favorite">✕</button>
    </div>
  </div>`).join("");
  list.querySelectorAll("[data-log-fav]").forEach(b=> b.onclick=()=>logFoodFavorite(b.dataset.logFav));
  list.querySelectorAll("[data-remove-fav]").forEach(b=> b.onclick=()=>removeFoodFavorite(b.dataset.removeFav));
}
function renderCalories(){
  const p=profile();
  if(!p.activityMult) p.activityMult=1.2;
  document.getElementById("calDate").value=CAL_DAY;
  const t=dayTotals(CAL_DAY);
  document.getElementById("lMaint").textContent=fmt0(t.maint)+" kcal";
  document.getElementById("lWorkout").textContent=(t.workout?"+":"")+fmt0(t.workout)+" kcal";
  document.getElementById("lMaintLabel").textContent=t.oura?"Base / resting burn (Oura)":"Resting burn (BMR×activity)";
  document.getElementById("lWorkoutLabel").textContent=t.oura?"Active burn (Oura)":"Workout burn";
  document.getElementById("lOut").textContent=fmt0(t.out)+" kcal";
  document.getElementById("lIn").textContent=fmt0(t.intake)+" kcal";
  const deficit=-t.net;
  const targetDelta=desiredCalorieDelta(p);
  const deltaGap=t.net-targetDelta;
  const lNet=document.getElementById("lNet");
  lNet.textContent=(t.net<0?"−":"+")+fmt0(Math.abs(t.net))+" kcal";
  lNet.style.color=Math.abs(deltaGap)<=150?"var(--green)":Math.abs(deltaGap)<=300?"var(--amber)":"var(--red)";

  document.getElementById("netNum").innerHTML = (t.net<0?"−":"+")+fmt0(Math.abs(t.net))+`<small> kcal</small>`;
  document.getElementById("netSub").textContent = t.intake===0 ? "No food logged yet for this day" :
    (targetDelta<0 ? `Target: ${goalText(p)}. Current: ${t.net<0?"−":"+"}${fmt0(Math.abs(t.net))}.` :
    targetDelta>0 ? `Target: ${goalText(p)}. Current: ${t.net<0?"−":"+"}${fmt0(Math.abs(t.net))}.` :
    `Target: maintenance. Current: ${t.net<0?"−":"+"}${fmt0(Math.abs(t.net))}.`);

  // bar: food in vs total out
  const maxv=Math.max(t.out,t.intake,1); const fill=document.getElementById("calFill");
  const pct=Math.min(100,(t.intake/maxv)*100);
  fill.style.width=pct+"%"; fill.style.background = t.intake<=t.out?"var(--green)":"var(--red)";
  document.getElementById("barInLbl").textContent="in "+fmt0(t.intake);
  document.getElementById("barOutLbl").textContent="out "+fmt0(t.out);

  // verdict pill
  const v=document.getElementById("calVerdict"); const target=p.deficit_target||400;
  if(t.intake===0){ v.innerHTML=`<span class="verdict near">awaiting food</span>`; }
  else if(targetDelta<0 && deficit>=Math.abs(targetDelta)){ v.innerHTML=`<span class="verdict deficit">on track · −${fmt0(deficit)}</span>`; }
  else if(targetDelta<0 && deficit>0){ v.innerHTML=`<span class="verdict near">mild deficit · −${fmt0(deficit)}</span>`; }
  else if(targetDelta>0 && t.net>=targetDelta){ v.innerHTML=`<span class="verdict surplus">on track · +${fmt0(t.net)}</span>`; }
  else if(targetDelta>0 && t.net>0){ v.innerHTML=`<span class="verdict near">mild surplus · +${fmt0(t.net)}</span>`; }
  else if(targetDelta===0 && Math.abs(t.net)<=150){ v.innerHTML=`<span class="verdict near">near maintenance</span>`; }
  else { v.innerHTML=`<span class="verdict surplus">${t.net<0?"under":"over"} · ${t.net<0?"−":"+"}${fmt0(Math.abs(t.net))}</span>`; }

  // protein calculator
  if(!p.protein_per_kg) p.protein_per_kg=2.0;
  const proTarget=Math.round(p.weight_kg*p.protein_per_kg);
  const proEaten=Math.round(t.protein);
  document.getElementById("proPerKg").value=String(p.protein_per_kg);
  document.getElementById("proNum").innerHTML=`${proEaten}<small> / ${proTarget} g</small>`;
  const proPct=Math.min(100,proTarget?proEaten/proTarget*100:0);
  const pf=document.getElementById("proFill");
  pf.style.width=proPct+"%";
  pf.style.background = proEaten>=proTarget?"var(--green)":proEaten>=proTarget*0.8?"var(--amber)":"var(--blue)";
  document.getElementById("proEaten").textContent=proEaten+"g eaten";
  document.getElementById("proTarget").textContent=proTarget+"g target ("+p.protein_per_kg+" g/kg)";
  const proGap=proTarget-proEaten;
  if(t.protein===0) document.getElementById("proNote").textContent=`Aim for ${proTarget}g today to hold muscle while cutting — that's ${p.protein_per_kg} g per kg of bodyweight.`;
  else if(proGap>0) document.getElementById("proNote").textContent=`${proGap}g to go. A chicken breast (~45g), Greek yogurt (~15g), or a scoop of whey (~25g) closes the gap.`;
  else document.getElementById("proNote").textContent=`Target hit — ${proEaten}g logged. Good protein day for protecting muscle on a cut.`;

  // creatine counter
  const crTarget=creatineTarget(p);
  const crTaken=creatineForDay(CAL_DAY);
  p.creatine_target_g=crTarget;
  document.getElementById("creatineTarget").value=String(crTarget);
  document.getElementById("creatineNum").innerHTML=`${fmt(crTaken)}<small> / ${fmt(crTarget)} g</small>`;
  const crPct=Math.min(100,crTarget?crTaken/crTarget*100:0);
  const crFill=document.getElementById("creatineFill");
  crFill.style.width=crPct+"%";
  crFill.style.background=crTaken>=crTarget?"var(--green)":crTaken>0?"var(--amber)":"var(--blue)";
  document.getElementById("creatineTaken").textContent=fmt(crTaken)+"g logged";
  document.getElementById("creatineTargetLabel").textContent=fmt(crTarget)+"g target";
  document.getElementById("creatineDose").value=crTaken||"";
  const crGap=Math.max(0,crTarget-crTaken);
  document.getElementById("creatineNote").textContent=crTaken===0?"No creatine logged for this day.":
    crGap>0?`${fmt(crGap)}g remaining to reach the selected target.`:"Daily target reached.";

  // food list
  document.getElementById("foodDayLbl").textContent=fmtDate(CAL_DAY);
  const fl=document.getElementById("foodList");
  if(!t.foods.length){ fl.innerHTML=`<div style="color:var(--faint);font-size:13px;padding:8px 0">Nothing logged. Snap a meal photo in chat and I'll give you the numbers, or add manually below.</div>`; }
  else{
    fl.innerHTML=t.foods.map((f,i)=>{
      const isFav=!!findFavoriteForFood(f);
      return `<div class="foodItem"><div><div style="font-weight:600">${escapeHtml(f.name)}</div>
      <div class="macro">${f.p?`<span>P <b>${f.p}g</b></span>`:""}${f.c?`<span>C <b>${f.c}g</b></span>`:""}${f.fat?`<span>F <b>${f.fat}g</b></span>`:""}</div></div>
      <div style="display:flex;align-items:center;gap:10px"><span class="mono" style="font-weight:700">${fmt0(f.kcal)}</span>
      <button class="foodFavBtn ${isFav?"on":""}" data-fav-food="${f._id}" title="${isFav?"Already in favorites":"Add to favorites"}" aria-label="${isFav?"Already in favorites":"Add to favorites"}">${isFav?"★":"☆"}</button>
      <button class="xBtn" data-fi="${f._id}">✕</button></div></div>`;
    }).join("");
    fl.querySelectorAll("[data-fav-food]").forEach(b=> b.onclick=()=>{ addFoodFavorite(b.dataset.favFood); });
    fl.querySelectorAll("[data-fi]").forEach(b=> b.onclick=()=>{ removeFood(b.dataset.fi); });
  }
  renderFoodFavorites();

  // 7-day chart
  drawWeek();
  drawProteinWeek();
  drawCreatineWeek();
  // weight trend
  renderWeight();

  // profile panel
  document.getElementById("pStats").textContent=`${p.weight_kg} kg · ${p.height_cm} cm · ${p.age} y`;
  document.getElementById("pBmr").textContent=fmt0(p.bmr)+" kcal";
  document.getElementById("pMaint").textContent=fmt0(Math.round(p.bmr*parseFloat(p.activityMult)))+" kcal";
  document.getElementById("pTarget").textContent=goalText(p);
  document.getElementById("goalLbl").textContent=targetDelta<0?fmt0(Math.abs(targetDelta)):targetDelta>0?fmt0(targetDelta):"0";
  document.getElementById("pGoalHint").textContent=targetDelta<0?
    "Your target weight is lower than your current weight, so the app is aiming for a steady calorie deficit.":
    targetDelta>0?"Your target weight is higher than your current weight, so the app is aiming for a controlled surplus.":
    "Your target is close to your current weight, so the app is aiming around maintenance.";
  document.getElementById("pActivity").value=String(p.activityMult);
}
let weekChart=null;
function drawWeek(){
  const p=profile(); const target=Math.abs(desiredCalorieDelta(p));
  const days=[];
  for(let i=6;i>=0;i--) days.push(addLocalDays(CAL_DAY,-i));
  const nets=days.map(d=>{ const t=dayTotals(d); return t.intake===0?null:t.net; });
  const ctx=document.getElementById("weekChart"); if(weekChart) weekChart.destroy();
  weekChart=new Chart(ctx,{type:"bar",data:{labels:days.map(fmtDate),datasets:[{data:nets.map(n=>n===null?0:n),
    backgroundColor:nets.map(n=>n===null?"#2c323d":n<0?"#4ade80":"#e3604d"),borderRadius:5,maxBarThickness:34}]},
    options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},
      tooltip:{backgroundColor:"#0e1116",borderColor:"#2c323d",borderWidth:1,padding:10,displayColors:false,
        callbacks:{label:(it)=>{ const n=nets[it.dataIndex]; return n===null?"no food logged":(n<0?"−":"+")+fmt0(Math.abs(n))+" kcal"; }}},
      annotation:false},
      scales:{x:{grid:{display:false},ticks:{color:"#5a626f",font:{family:"SF Mono, monospace",size:10}}},
        y:{grid:{color:"rgba(44,50,61,0.5)"},ticks:{color:"#5a626f",font:{family:"SF Mono, monospace",size:10}},
          afterBuildTicks:(ax)=>{} }}}});
}
let proteinWeekChart=null;
function drawProteinWeek(){
  const p=profile();
  const proTarget=Math.round((p.weight_kg||0)*(p.protein_per_kg||2));
  const days=[];
  for(let i=6;i>=0;i--) days.push(addLocalDays(CAL_DAY,-i));
  const vals=days.map(d=>dayTotals(d).protein||0);
  const ctx=document.getElementById("proteinWeekChart"); if(proteinWeekChart) proteinWeekChart.destroy();
  proteinWeekChart=new Chart(ctx,{type:"bar",data:{labels:days.map(fmtDate),datasets:[{data:vals,
    backgroundColor:vals.map(v=>v>=proTarget?"#4ade80":v>=proTarget*0.8?"#f5a623":"#5b9bd5"),
    borderRadius:5,maxBarThickness:34}]},
    options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},
      tooltip:{backgroundColor:"#0e1116",borderColor:"#2c323d",borderWidth:1,padding:10,displayColors:false,
        callbacks:{label:(it)=>fmt0(it.raw)+"g protein"}}},
      scales:{x:{grid:{display:false},ticks:{color:"#5a626f",font:{family:"SF Mono, monospace",size:10}}},
        y:{grid:{color:"rgba(44,50,61,0.5)"},ticks:{color:"#5a626f",font:{family:"SF Mono, monospace",size:10},callback:v=>v+"g"},
          suggestedMax:Math.max(proTarget, ...vals, 1)}}}});
}

let creatineWeekChart=null;
function drawCreatineWeek(){
  const target=creatineTarget();
  const days=[];
  for(let i=6;i>=0;i--) days.push(addLocalDays(CAL_DAY,-i));
  const vals=days.map(creatineForDay);
  const ctx=document.getElementById("creatineWeekChart"); if(creatineWeekChart) creatineWeekChart.destroy();
  creatineWeekChart=new Chart(ctx,{type:"bar",data:{labels:days.map(fmtDate),datasets:[{data:vals,
    backgroundColor:vals.map(value=>value>=target?"#4ade80":value>0?"#f5a623":"#2c323d"),
    borderRadius:5,maxBarThickness:34}]},
    options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},
      tooltip:{backgroundColor:"#0e1116",borderColor:"#2c323d",borderWidth:1,padding:10,displayColors:false,
        callbacks:{label:(item)=>fmt(item.raw)+"g creatine"}}},
      scales:{x:{grid:{display:false},ticks:{color:"#5a626f",font:{family:"SF Mono, monospace",size:10}}},
        y:{min:0,max:20,grid:{color:"rgba(44,50,61,0.5)"},ticks:{stepSize:5,color:"#5a626f",font:{family:"SF Mono, monospace",size:10},callback:value=>value+"g"}}}}});
}

/* ---- weight tracking ---- */
function weights(){ return (STORE.weights||[]).slice().sort((a,b)=> a.date<b.date?-1:1); }
function weightDayMs(day){ return Date.parse(day+"T00:00:00Z"); }
function rollingAvg(arr, idx, windowDays){
  // Calendar-day window, so old sparse weigh-ins never leak into a 7-day average.
  const end=weightDayMs(arr[idx].date);
  const start=end-(windowDays-1)*86400000;
  let sum=0,count=0;
  for(let i=idx;i>=0;i--){
    const time=weightDayMs(arr[i].date);
    if(time<start) break;
    if(time<=end){ sum+=arr[i].kg; count++; }
  }
  return count?sum/count:arr[idx].kg;
}
function weeklyWeightRate(arr, averages){
  if(arr.length<3) return null;
  const lastIndex=arr.length-1;
  const lastTime=weightDayMs(arr[lastIndex].date);
  let refIndex=-1,bestDistance=Infinity,elapsed=0;
  for(let i=0;i<lastIndex;i++){
    const days=(lastTime-weightDayMs(arr[i].date))/86400000;
    if(days<5||days>9) continue;
    const distance=Math.abs(days-7);
    if(distance<bestDistance){ refIndex=i; bestDistance=distance; elapsed=days; }
  }
  if(refIndex===-1) return null;
  const rate=(averages[lastIndex]-averages[refIndex])/elapsed*7;
  return Number.isFinite(rate)?rate:null;
}
let WEIGHT_RANGE=localStorage.getItem("strengthlog.weightRange")||"week";
if(!TREND_RANGES[WEIGHT_RANGE]) WEIGHT_RANGE="week";
let weightChart=null;
function renderWeight(){
  const allWeights=weights();
  const latestEl=document.getElementById("wLatest");
  const rateEl=document.getElementById("wRate");
  const subEl=document.getElementById("wRateSub");
  document.querySelectorAll("#weightRangeSeg button").forEach(button=>button.classList.toggle("on",button.dataset.range===WEIGHT_RANGE));
  if(!allWeights.length){
    latestEl.innerHTML=`—<small> kg</small>`;
    rateEl.textContent=""; subEl.textContent="Log your morning weight, or connect Withings in Account for automatic scale sync.";
    if(weightChart) weightChart.destroy();
    const ctx=document.getElementById("weightChart");
    weightChart=new Chart(ctx,{type:"line",data:{labels:[],datasets:[{data:[]}]},options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false}}}});
    return;
  }
  const last=allWeights[allWeights.length-1];
  latestEl.innerHTML=`${last.kg.toFixed(1)}<small> kg</small>`;
  const range=TREND_RANGES[WEIGHT_RANGE];
  const cutoff=weightDayMs(localDateString())-range.days*86400000;
  const w=allWeights.filter(row=>weightDayMs(row.date)>=cutoff);

  // 7-day rolling average series
  const avg=w.map((p,i)=>rollingAvg(w,i,7));
  const weeklyRate=weeklyWeightRate(w,avg);
  const periodChange=w.length>=2?avg[avg.length-1]-avg[0]:null;
  const displayedChange=WEIGHT_RANGE==="week"?weeklyRate:periodChange;
  if(displayedChange!==null){
    const down=displayedChange<0;
    const suffix=WEIGHT_RANGE==="week"?"kg/wk":`kg / ${range.label}`;
    rateEl.innerHTML=`<span style="color:${down?'var(--green)':'var(--red)'}">${displayedChange>0?'+':''}${displayedChange.toFixed(2)} ${suffix}</span>`;
    let msg;
    if(WEIGHT_RANGE!=="week") msg=`Change across ${w.length} weigh-in${w.length===1?'':'s'} in the selected ${range.label}.`;
    else{
      const mag=Math.abs(displayedChange);
      if(down && mag>=0.3 && mag<=0.6) msg="In the ideal cut zone — fat loss with muscle spared.";
      else if(down && mag<0.3) msg="Slow loss. Fine, or tighten the deficit slightly if you want it faster.";
      else if(down && mag>0.6) msg="Fast loss — watch your lifts; if they dip, eat a bit more.";
      else msg="Trending up. If shredding is the goal, widen the deficit.";
    }
    subEl.textContent=msg+" (based on the 7-day average, not daily noise)";
  } else {
    rateEl.textContent="";
    subEl.textContent=`${w.length} weigh-in${w.length>1?'s':''} in this ${range.label} — more measurements are needed for a trend.`;
  }

  // chart: faint daily points + bold rolling avg line
  const labels=w.map(p=>fmtDate(p.date));
  const dailyValues=w.map(p=>Number(p.kg.toFixed(1)));
  const averageValues=avg.map(value=>Number(value.toFixed(1)));
  const ctx=document.getElementById("weightChart"); if(weightChart) weightChart.destroy();
  weightChart=new Chart(ctx,{type:"line",data:{labels,datasets:[
    {label:"Daily", data:dailyValues, borderColor:"rgba(139,147,161,0.25)", backgroundColor:"transparent",
      borderWidth:1, pointRadius:2.5, pointBackgroundColor:"rgba(139,147,161,0.5)", pointBorderWidth:0, tension:0, order:2},
    {label:"7-day avg", data:averageValues, borderColor:"#f5a623", backgroundColor:"transparent",
      borderWidth:2.5, pointRadius:0, tension:0.3, order:1}
  ]},
    options:{responsive:true,maintainAspectRatio:false,interaction:{intersect:false,mode:"index"},
      plugins:{legend:{display:true, labels:{color:"#8b93a1", font:{size:11}, boxWidth:14, usePointStyle:true}},
        tooltip:{backgroundColor:"#0e1116",borderColor:"#2c323d",borderWidth:1,padding:10,
          callbacks:{label:(it)=>`${it.dataset.label}: ${it.raw.toFixed(1)} kg`}}},
      scales:{x:{grid:{color:"rgba(44,50,61,0.4)"},ticks:{color:"#5a626f",font:{family:"SF Mono, monospace",size:10},maxRotation:0,autoSkip:true,maxTicksLimit:8}},
        y:{grid:{color:"rgba(44,50,61,0.5)"},ticks:{color:"#5a626f",font:{family:"SF Mono, monospace",size:10},callback:v=>Number(v).toFixed(1)+" kg"}}}}});
}
function saveWeight(){
  const v=parseFloat(document.getElementById("wInput").value);
  if(isNaN(v)||v<=0){ toast("Enter a weight in kg"); return; }
  STORE.weights=STORE.weights||[];
  // one entry per day — replace if same date exists
  const existing=STORE.weights.find(x=>x.date===CAL_DAY);
  if(existing){
    existing.kg=v;
    delete existing.source; delete existing.measuredAt; delete existing.externalId;
  }else STORE.weights.push({date:CAL_DAY, kg:v});
  saveStore(STORE);
  document.getElementById("wInput").value="";
  toast("Weight logged ✓");
  renderWeight();
}

function removeFood(id){
  // custom food: remove outright. seed food: add to a hidden set so it disappears.
  const before=(STORE.food||[]).length;
  STORE.food=(STORE.food||[]).filter(f=>f._id!==id);
  if((STORE.food||[]).length===before){
    STORE.hiddenFood=STORE.hiddenFood||[]; if(!STORE.hiddenFood.includes(id)) STORE.hiddenFood.push(id);
  } else { persistFoodDelete(id); }
  saveStore(STORE); renderCalories(); toast("Removed");
}

function foodFavoriteKey(food){
  return [
    (food.name||"").trim().toLowerCase(),
    Number(food.kcal||0),
    Number(food.p||0),
    Number(food.c||0),
    Number(food.fat||0),
  ].join("|");
}
function favoriteFromFood(food){
  return {
    _id:"fav"+Date.now()+Math.random().toString(36).slice(2,6),
    name:(food.name||"").trim(),
    kcal:Number(food.kcal||0),
    p:Number(food.p||0),
    c:Number(food.c||0),
    fat:Number(food.fat||0),
    createdAt:new Date().toISOString(),
  };
}
function findFoodById(id){ return foodEntries().find(f=>String(f._id)===String(id)); }
function findFavoriteForFood(food){
  if(!food) return null;
  const key=foodFavoriteKey(food);
  return (STORE.foodFavorites||[]).find(f=>foodFavoriteKey(f)===key)||null;
}
function addFoodFavorite(id){
  const food=findFoodById(id);
  if(!food){ toast("Food not found"); return; }
  const favorite=favoriteFromFood(food);
  if(!favorite.name||favorite.kcal<=0){ toast("Need a name and calories to favorite this"); return; }
  if(findFavoriteForFood(favorite)){ toast("Already in favorites"); return; }
  STORE.foodFavorites=STORE.foodFavorites||[];
  STORE.foodFavorites.push(favorite);
  persistFavoriteAdd(favorite);
  saveStore(STORE);
  renderCalories();
  toast("Added to favorites ★");
}
function removeFoodFavorite(id){
  STORE.foodFavorites=(STORE.foodFavorites||[]).filter(f=>String(f._id)!==String(id));
  persistFavoriteDelete(id);
  saveStore(STORE);
  renderCalories();
  toast("Favorite removed");
}
function logFoodFavorite(id){
  const fav=(STORE.foodFavorites||[]).find(f=>String(f._id)===String(id));
  if(!fav){ toast("Favorite not found"); return; }
  STORE.food=STORE.food||[];
  const loggedFav={
    _id:"f"+Date.now()+Math.random().toString(36).slice(2,6),
    date:CAL_DAY,
    name:fav.name,
    kcal:Number(fav.kcal||0),
    p:Number(fav.p||0),
    c:Number(fav.c||0),
    fat:Number(fav.fat||0),
    favoriteId:fav._id,
  };
  STORE.food.push(loggedFav);
  persistFoodAdd(loggedFav);
  saveStore(STORE);
  renderCalories();
  toast(`Logged ${fav.name} ✓`);
}
function addFoodFavoriteFromEntry(food){
  const favorite=favoriteFromFood(food);
  if(!favorite.name||favorite.kcal<=0) return false;
  if(findFavoriteForFood(favorite)) return false;
  STORE.foodFavorites=STORE.foodFavorites||[];
  STORE.foodFavorites.push(favorite);
  persistFavoriteAdd(favorite);
  return true;
}

/* ===================== FORMS ===================== */
// strength add
let exFormCount=0;
function setRowHTML(i){ return `<div class="setRow"><span class="ix mono">Set ${i}</span>
  <input type="number" class="sReps" placeholder="reps" min="0" step="1"><span style="color:var(--faint)">×</span>
  <input type="number" class="sWeight" placeholder="kg" step="0.1"><button class="xBtn rmSet">✕</button></div>`; }
function exBlockHTML(){ exFormCount++; return `<div class="exBlock">
  <div class="frow" style="margin-bottom:10px"><div class="field" style="flex:1"><label>Exercise</label>
  <input type="text" class="exName" list="exNames" placeholder="e.g. Bench Press"></div>
  <button class="xBtn rmEx" title="Remove">✕</button></div><div class="setList"></div>
  <button class="linkBtn addSet">+ Add set</button></div>`; }
function addSetTo(block){ const list=block.querySelector(".setList"); const i=list.children.length+1;
  const d=document.createElement("div"); d.innerHTML=setRowHTML(i); list.appendChild(d.firstElementChild);
  block.querySelectorAll(".rmSet").forEach(b=> b.onclick=()=>{ b.closest(".setRow").remove(); }); }
function addExBlock(){ const c=document.getElementById("exContainer"); const d=document.createElement("div"); d.innerHTML=exBlockHTML();
  const block=d.firstElementChild; c.appendChild(block); block.querySelector(".addSet").onclick=()=>addSetTo(block);
  block.querySelector(".rmEx").onclick=()=>block.remove(); addSetTo(block);addSetTo(block);addSetTo(block); }
function resetStrengthForm(){ document.getElementById("exContainer").innerHTML=""; exFormCount=0;
  document.getElementById("fDate").value=localDateString(); document.getElementById("fType").value="Push"; addExBlock(); }
function saveStrength(){
  const date=document.getElementById("fDate").value, type=document.getElementById("fType").value;
  if(!date){ toast("Pick a date"); return; }
  const exercises=[];
  document.querySelectorAll("#exContainer .exBlock").forEach(block=>{
    const name=block.querySelector(".exName").value.trim(); if(!name) return; const sets=[];
    block.querySelectorAll(".setRow").forEach(row=>{ const reps=parseFloat(row.querySelector(".sReps").value); const wRaw=row.querySelector(".sWeight").value;
      if(isNaN(reps)) return; let weight=wRaw===""?0:parseFloat(wRaw); if(isNaN(weight)) weight=0; sets.push({reps,weight}); });
    if(sets.length) exercises.push({name,muscle:muscleOf(name),sets}); });
  if(!exercises.length){ toast("Add at least one exercise"); return; }
  const strengthEntry={kind:"strength",date,type,exercises};
  STORE.entries.push(strengthEntry); saveStore(STORE); persistNewEntry(strengthEntry);
  toast("Session saved ✓"); document.getElementById("addForm").classList.remove("open"); document.getElementById("toggleForm").textContent="+ Add session";
  buildStrip(); buildSelect(); CURRENT_EX=exercises[0].name; document.getElementById("exSelect").value=CURRENT_EX; rebuildDatalist(); renderStrength();
}
// cardio add
function saveCardioEntry(){
  const date=document.getElementById("cDate").value, act=document.getElementById("cAct").value.trim()||"Run";
  const dist=parseFloat(document.getElementById("cDist").value), time=parseFloat(document.getElementById("cTime").value), cal=parseFloat(document.getElementById("cCal").value);
  if(!date){ toast("Pick a date"); return; }
  const e={kind:"cardio",date,activity:act};
  if(!isNaN(dist)) e.distance_km=dist; if(!isNaN(time)) e.duration_min=time;
  if(!isNaN(dist)&&!isNaN(time)&&dist>0) e.pace_min_km=time/dist; if(!isNaN(cal)) e.calories=cal;
  STORE.entries.push(e); saveStore(STORE); persistNewEntry(e); toast("Cardio saved ✓");
  document.getElementById("cardioForm").classList.remove("open"); document.getElementById("toggleCardio").textContent="+ Add cardio";
  buildCardio();
}
// food add
function saveFoodEntry(){
  const name=document.getElementById("foodName").value.trim(); const kcal=parseFloat(document.getElementById("foodKcal").value);
  if(!name||isNaN(kcal)){ toast("Need a name and calories"); return; }
  const f={_id:"f"+Date.now()+Math.random().toString(36).slice(2,6),date:CAL_DAY,name,kcal,
    p:parseFloat(document.getElementById("foodP").value)||0,c:parseFloat(document.getElementById("foodC").value)||0,fat:parseFloat(document.getElementById("foodF").value)||0};
  STORE.food=STORE.food||[]; STORE.food.push(f); persistFoodAdd(f); saveStore(STORE);
  ["foodName","foodKcal","foodP","foodC","foodF"].forEach(id=>document.getElementById(id).value="");
  document.getElementById("foodForm").classList.remove("open"); document.getElementById("toggleFood").textContent="+ Add food";
  toast("Food added ✓"); renderCalories();
}

function saveCreatine(){
  const raw=document.getElementById("creatineDose").value.trim();
  if(raw===""){ toast("Enter a creatine amount"); return; }
  const grams=Number(raw);
  if(!Number.isFinite(grams)||grams<0||grams>20){ toast("Creatine must be between 0 and 20 g"); return; }
  setCreatineForDay(CAL_DAY,grams);
  saveStore(STORE);
  renderCalories();
  toast(grams>0?`Saved ${fmt(grams)} g creatine ✓`:"Creatine cleared for this day");
}

function rebuildDatalist(){
  const names=[...new Set(strengthEntries().flatMap(s=>s.exercises.map(e=>e.name)))].sort();
  document.getElementById("exNames").innerHTML=names.map(n=>`<option value="${n.replace(/"/g,'&quot;')}">`).join("");
}

/* ===================== EVENTS / INIT ===================== */
function selectDashboard(v){
  document.querySelectorAll(".tabs button").forEach(button=>{
    const active=button.dataset.v===v;
    button.classList.toggle("on",active);
    if(active) button.setAttribute("aria-current","page");
    else button.removeAttribute("aria-current");
  });
  document.querySelectorAll(".view").forEach(x=>x.classList.remove("on"));
  document.getElementById("view-"+v).classList.add("on");
  window.scrollTo(0,0);
  if(v==="overview") renderOverview();
  if(v==="strength") renderStrength();
  if(v==="cardio"){ buildCardio(); refreshStrava(); }
  else clearStravaActivities();
  if(v==="calories"){
    renderCalories();
    maybeAutoSyncOura();
    maybeAutoSyncWithings(true);
  }
}
document.querySelector(".tabs").addEventListener("click",event=>{
  const button=event.target.closest("button[data-v]");
  if(button) selectDashboard(button.dataset.v);
});
function openStrengthLog(){
  if(!document.getElementById("view-strength").classList.contains("on")) selectDashboard("strength");
  const form=document.getElementById("addForm");
  if(!form.classList.contains("open")) document.getElementById("toggleForm").click();
  document.getElementById("fDate").focus();
}
document.getElementById("overviewLog").addEventListener("click",openStrengthLog);
document.getElementById("strengthLog").addEventListener("click",openStrengthLog);
document.getElementById("exSelect").addEventListener("change",e=>{ CURRENT_EX=e.target.value; renderStrength(); });
document.getElementById("metricSeg").addEventListener("click",e=>{ const b=e.target.closest("button"); if(!b) return;
  document.querySelectorAll("#metricSeg button").forEach(x=>x.classList.remove("on")); b.classList.add("on"); CURRENT_METRIC=b.dataset.m; renderStrength(); });
document.getElementById("cardioSeg").addEventListener("click",e=>{ const b=e.target.closest("button"); if(!b) return;
  document.querySelectorAll("#cardioSeg button").forEach(x=>x.classList.remove("on")); b.classList.add("on"); CARDIO_METRIC=b.dataset.m; buildCardio(); });
document.getElementById("cardioActSelect").addEventListener("change",e=>{ CARDIO_ACT=e.target.value; CARDIO_METRIC="pace"; buildCardio(); });
document.getElementById("strengthRangeSeg").addEventListener("click",e=>{
  const button=e.target.closest("button[data-range]"); if(!button) return;
  STRENGTH_RANGE=button.dataset.range; localStorage.setItem("strengthlog.strengthRange",STRENGTH_RANGE);
  buildStrip(); renderStrength();
});
document.getElementById("cardioRangeSeg").addEventListener("click",e=>{
  const button=e.target.closest("button[data-range]"); if(!button) return;
  CARDIO_RANGE=button.dataset.range; localStorage.setItem("strengthlog.cardioRange",CARDIO_RANGE); buildCardio();
});

document.getElementById("toggleForm").addEventListener("click",()=>{ const f=document.getElementById("addForm"); const open=f.classList.toggle("open");
  document.getElementById("toggleForm").textContent=open?"Close":"+ Add session"; if(open&&!document.getElementById("exContainer").children.length) resetStrengthForm(); });
document.getElementById("cancelBtn").addEventListener("click",()=>{ document.getElementById("addForm").classList.remove("open"); document.getElementById("toggleForm").textContent="+ Add session"; });
document.getElementById("addExBtn").addEventListener("click",addExBlock);
document.getElementById("saveBtn").addEventListener("click",saveStrength);
document.getElementById("cycleEdit").addEventListener("click",openStrengthCycleForm);
document.getElementById("cycleCancel").addEventListener("click",closeStrengthCycleForm);
document.getElementById("cycleSave").addEventListener("click",saveStrengthCycle);
document.getElementById("cycleRemove").addEventListener("click",()=>{
  if(!STORE.strengthCycle) return;
  if(!confirm("Remove the current strength cycle? Your workout history will stay untouched.")) return;
  STORE.strengthCycle=null;
  persistStrengthCycle(null);
  saveStore(STORE);
  closeStrengthCycleForm();
  renderStrengthCycle();
  toast("Strength cycle removed");
});

document.getElementById("toggleCardio").addEventListener("click",()=>{ const f=document.getElementById("cardioForm"); const open=f.classList.toggle("open");
  document.getElementById("toggleCardio").textContent=open?"Close":"+ Add cardio"; if(open) document.getElementById("cDate").value=localDateString(); });
document.getElementById("cancelCardio").addEventListener("click",()=>{ document.getElementById("cardioForm").classList.remove("open"); document.getElementById("toggleCardio").textContent="+ Add cardio"; });
document.getElementById("saveCardio").addEventListener("click",saveCardioEntry);

document.getElementById("toggleFood").addEventListener("click",()=>{ const f=document.getElementById("foodForm"); const open=f.classList.toggle("open"); document.getElementById("toggleFood").textContent=open?"Close":"+ Add food"; });
document.getElementById("cancelFood").addEventListener("click",()=>{ document.getElementById("foodForm").classList.remove("open"); document.getElementById("toggleFood").textContent="+ Add food"; });
document.getElementById("saveFood").addEventListener("click",saveFoodEntry);

document.getElementById("calDate").addEventListener("change",e=>{ CAL_DAY=e.target.value; renderCalories(); });
document.getElementById("dayPrev").addEventListener("click",()=>{ CAL_DAY=addLocalDays(CAL_DAY,-1); renderCalories(); });
document.getElementById("dayNext").addEventListener("click",()=>{ CAL_DAY=addLocalDays(CAL_DAY,1); renderCalories(); });
document.getElementById("dayToday").addEventListener("click",()=>{ CAL_DAY=localDateString(); renderCalories(); });
document.getElementById("pActivity").addEventListener("change",e=>{ STORE.profile.activityMult=parseFloat(e.target.value); STORE.profile.bmr=calcBmr(STORE.profile); STORE.profile.maintenance=Math.round(STORE.profile.bmr*STORE.profile.activityMult); saveStore(STORE); renderCalories(); });
document.getElementById("proPerKg").addEventListener("change",e=>{ STORE.profile.protein_per_kg=parseFloat(e.target.value); saveStore(STORE); renderCalories(); });
document.getElementById("creatineTarget").addEventListener("change",e=>{
  const target=Number(e.target.value);
  if(!Number.isFinite(target)||target<1||target>20){ toast("Creatine target must be between 1 and 20 g"); renderCalories(); return; }
  STORE.profile.creatine_target_g=target;
  saveStore(STORE);
  renderCalories();
});
document.getElementById("creatineSave").addEventListener("click",saveCreatine);
document.getElementById("creatineDose").addEventListener("keydown",event=>{ if(event.key==="Enter") saveCreatine(); });
document.getElementById("wSave").addEventListener("click",saveWeight);
document.getElementById("wInput").addEventListener("keydown",e=>{ if(e.key==="Enter") saveWeight(); });
document.getElementById("weightRangeSeg").addEventListener("click",e=>{
  const button=e.target.closest("button[data-range]");
  if(!button) return;
  WEIGHT_RANGE=button.dataset.range;
  localStorage.setItem("strengthlog.weightRange",WEIGHT_RANGE);
  renderWeight();
});
document.getElementById("welcomeSave").addEventListener("click",saveWelcomeProfile);
["welcomeWeight","welcomeHeight","welcomeAge","welcomeTarget"].forEach(id=>{
  document.getElementById(id).addEventListener("keydown",e=>{ if(e.key==="Enter") saveWelcomeProfile(); });
});

let OURA_CONNECTED=false;
let OURA_RETURN_ERROR="";
const OURA_ERRORS={
  not_configured:"Oura credentials are missing from this deployment.",
  invalid_state:"The Oura login session expired. Please try connecting again.",
  access_denied:"Oura access was not approved.",
  missing_code:"Oura did not return an authorization code.",
  daily_scope_required:"Please approve Daily access when connecting Oura.",
  token_exchange_failed:"Oura rejected the client ID, secret, or redirect URI.",
  token_storage_failed:"Oura authorized successfully, but the token could not be saved. Check the server logs.",
};
async function ouraCall(action,data={}){
  const response=await fetch("/api/oura",{method:"POST",headers:{"Content-Type":"application/json","Authorization":"Bearer "+(await accessToken())},
    body:JSON.stringify({action,...data})});
  const result=await response.json().catch(()=>({ok:false,error:"Invalid response from Oura sync."}));
  if(!result.ok) throw new Error(result.error||"Oura sync failed.");
  return result;
}
function latestOuraSync(){
  const values=(STORE.ouraDaily||[]).map(row=>row.syncedAt).filter(Boolean).sort();
  return values.length?values[values.length-1]:null;
}
function setOuraUi({configured=true,connected=false,message=""}={}){
  const toggle=document.getElementById("ouraToggle");
  const status=document.getElementById("ouraStatus");
  const actions=document.getElementById("ouraActions");
  OURA_CONNECTED=connected;
  toggle.checked=connected;
  toggle.disabled=!configured||!ID_TOKEN;
  actions.style.display=connected?"flex":"none";
  if(message) status.textContent=message;
  else if(!configured) status.textContent="Oura API credentials still need to be configured.";
  else if(connected){
    const last=latestOuraSync();
    status.textContent=last?`Connected · last synced ${new Date(last).toLocaleString()}`:"Connected · ready to sync";
  } else status.textContent="Off · use Oura Total Burn instead of calorie estimates";
}
async function renderOuraStatus(){
  if(!ID_TOKEN){ setOuraUi({configured:false,message:"Sign in to connect Oura."}); return; }
  setOuraUi({configured:true,connected:OURA_CONNECTED,message:"Checking connection…"});
  try{
    const result=await ouraCall("status");
    if(!result.connected&&result.lastOAuthResult&&OURA_ERRORS[result.lastOAuthResult]){
      OURA_RETURN_ERROR=OURA_ERRORS[result.lastOAuthResult];
    }
    setOuraUi({configured:result.configured,connected:result.connected,
      message:!result.connected&&OURA_RETURN_ERROR?OURA_RETURN_ERROR:""});
    if(document.getElementById("view-calories").classList.contains("on")) renderCalories();
  }catch(e){ setOuraUi({configured:true,connected:false,message:e.message}); }
}
let ouraSyncPending=false;
let lastOuraAttempt=0;
async function maybeAutoSyncOura(){
  if(!ID_TOKEN||ouraSyncPending||!ouraSyncDue(latestOuraSync())||Date.now()-lastOuraAttempt<60000) return;
  lastOuraAttempt=Date.now();
  try{
    const status=await ouraCall("status");
    if(!status.configured||!status.connected) return;
    OURA_CONNECTED=true;
    const last=latestOuraSync();
    if(ouraSyncDue(last)) await syncOuraData(false);
    else if(document.getElementById("view-calories").classList.contains("on")) renderCalories();
  }catch(e){}
}
async function syncOuraData(showMessage=true){
  if(!ID_TOKEN||ouraSyncPending) return;
  ouraSyncPending=true;
  lastOuraAttempt=Date.now();
  if(showMessage) setOuraUi({configured:true,connected:true,message:"Syncing daily calorie burn…"});
  try{
    const result=await ouraCall("sync",{startDate:addLocalDays(localDateString(),-ouraLookbackDays(latestOuraSync())),endDate:localDateString()});
    if(!result.daily.length){
      const detail=result.receivedDays
        ?`Oura returned ${result.receivedDays} day${result.receivedDays===1?'':'s'}, but none included total calories.`
        :"Oura returned no Daily Activity data. Reconnect and make sure Daily access is approved.";
      throw new Error(detail);
    }
    if(!FIRST_PULL_DONE) throw new Error("Load your account data before syncing Oura again.");
    const byDate=new Map((STORE.ouraDaily||[]).map(row=>[row.date,row]));
    result.daily.forEach(row=>byDate.set(row.date,row));
    const retentionStart=addLocalDays(localDateString(),-90);
    STORE.ouraDaily=[...byDate.values()].filter(row=>row.date>=retentionStart).sort((a,b)=>a.date<b.date?-1:1);
    try{ localStorage.setItem(LS_KEY,JSON.stringify(STORE)); }catch(e){ toast("Storage unavailable"); }
    if(document.getElementById("view-calories").classList.contains("on")) renderCalories();
    setOuraUi({configured:true,connected:true,message:`Connected · ${result.daily.length} day${result.daily.length===1?'':'s'} synced`});
  }catch(e){ setOuraUi({configured:true,connected:true,message:e.message}); }
  finally{ ouraSyncPending=false; }
}
async function handleOuraReturn(){
  const params=new URLSearchParams(location.search);
  const result=params.get("oura");
  const errorCode=params.get("message")||"";
  if(!result) return;
  params.delete("oura"); params.delete("message");
  history.replaceState({},"",location.pathname+(params.toString()?"?"+params.toString():"")+location.hash);
  document.getElementById("acctBtn").click();
  if(result==="connected"){
    OURA_RETURN_ERROR="";
    setOuraUi({configured:true,connected:true,message:"Oura connected · importing daily burn…"});
    await syncOuraData(false);
  }else{
    OURA_RETURN_ERROR=OURA_ERRORS[errorCode]||"Oura could not be connected. Please try again.";
    setOuraUi({configured:true,connected:false,message:OURA_RETURN_ERROR});
  }
}

let WITHINGS_CONNECTED=false;
async function withingsCall(action,data={}){
  const response=await fetch("/api/withings",{method:"POST",headers:{"Content-Type":"application/json","Authorization":"Bearer "+(await accessToken())},
    body:JSON.stringify({action,...data})});
  const result=await response.json().catch(()=>({ok:false,error:"Invalid response from Withings sync."}));
  if(!result.ok) throw new Error(result.error||"Withings sync failed.");
  return result;
}
function setWithingsUi({configured=true,connected=false,message=""}={}){
  const toggle=document.getElementById("withingsToggle");
  const status=document.getElementById("withingsStatus");
  const actions=document.getElementById("withingsActions");
  WITHINGS_CONNECTED=connected;
  toggle.checked=connected;
  toggle.disabled=!configured||!ID_TOKEN;
  actions.style.display=connected?"flex":"none";
  if(message) status.textContent=message;
  else if(!configured) status.textContent="Withings API credentials still need to be configured.";
  else if(connected) status.textContent=STORE.withingsLastSync?`Connected · last synced ${new Date(STORE.withingsLastSync).toLocaleString()}`:"Connected · ready to sync";
  else status.textContent="Off · import scale measurements automatically";
}
function mergeWithingsWeights(incoming){
  STORE.weights=STORE.weights||[];
  if(STORE.withingsBaseWeight==null&&STORE.profile?.weight_kg) STORE.withingsBaseWeight=STORE.profile.weight_kg;
  const byDate=new Map(STORE.weights.map(row=>[row.date,row]));
  incoming.slice().sort((a,b)=>String(a.measuredAt).localeCompare(String(b.measuredAt))).forEach(row=>byDate.set(row.date,row));
  STORE.weights=[...byDate.values()].sort((a,b)=>a.date.localeCompare(b.date));
  const latest=STORE.weights[STORE.weights.length-1];
  if(latest&&STORE.profile){
    STORE.profile.weight_kg=latest.kg;
    if(STORE.profile.height_cm&&STORE.profile.age){
      STORE.profile.bmr=calcBmr(STORE.profile);
      STORE.profile.maintenance=Math.round(STORE.profile.bmr*Number(STORE.profile.activityMult||1.2));
    }
  }
  STORE.withingsLastSync=new Date().toISOString();
  saveStore(STORE);
  if(document.getElementById("syncModal").style.display==="flex") fillAccountProfileForm();
}
async function renderWithingsStatus(){
  if(!ID_TOKEN){ setWithingsUi({configured:false,message:"Sign in to connect Withings."}); return; }
  setWithingsUi({configured:true,connected:WITHINGS_CONNECTED,message:"Checking connection…"});
  try{
    const result=await withingsCall("status");
    setWithingsUi({configured:result.configured,connected:result.connected,
      message:result.connected&&(!result.webhookConfigured||!result.webhookSubscribed)?"Connected · refreshes when the app opens; webhook setup is incomplete":""});
  }catch(e){ setWithingsUi({configured:true,connected:false,message:e.message}); }
}
async function syncWithingsData(showMessage=true){
  if(!ID_TOKEN) return;
  if(showMessage) setWithingsUi({configured:true,connected:true,message:"Syncing weight history…"});
  try{
    const result=await withingsCall("sync");
    mergeWithingsWeights(result.weights||[]);
    setWithingsUi({configured:true,connected:true,message:`Connected · ${result.weights.length} measurement${result.weights.length===1?'':'s'} synced`});
    renderWeight();
    if(document.getElementById("view-calories").classList.contains("on")) renderCalories();
  }catch(e){ setWithingsUi({configured:true,connected:true,message:e.message}); }
}
async function maybeAutoSyncWithings(force=false){
  if(!ID_TOKEN) return;
  try{
    const status=await withingsCall("status");
    if(!status.configured||!status.connected) return;
    WITHINGS_CONNECTED=true;
    const last=STORE.withingsLastSync;
    if(force||!last||Date.now()-new Date(last).getTime()>30*60*1000) await syncWithingsData(false);
  }catch(e){}
}
async function handleWithingsReturn(){
  const params=new URLSearchParams(location.search);
  const result=params.get("withings");
  const error=params.get("message")||"";
  if(!result) return;
  params.delete("withings"); params.delete("message");
  history.replaceState({},"",location.pathname+(params.toString()?"?"+params.toString():"")+location.hash);
  document.getElementById("acctBtn").click();
  if(result==="connected"){
    setWithingsUi({configured:true,connected:true,message:"Withings connected · importing weight history…"});
    await syncWithingsData(false);
  }else{
    const errors={not_configured:"Withings credentials are missing from this deployment.",invalid_state:"The Withings login session expired. Please try again.",
      access_denied:"Withings access was not approved.",missing_code:"Withings did not return an authorization code.",connection_failed:"Withings could not complete authorization. Check the credentials and redirect URI."};
    setWithingsUi({configured:true,connected:false,message:errors[error]||"Withings could not be connected. Please try again."});
  }
}
async function readerCall(body){
  const response=await fetch("/api/frame-weights",{method:"POST",
    headers:{"Content-Type":"application/json",Authorization:`Bearer ${await accessToken()}`},
    body:JSON.stringify(body)});
  const result=await response.json();
  if(!response.ok) throw new Error(result.error||"Reader key request failed.");
  return result;
}
async function loadReaderKeys(){
  const list=document.getElementById("readerList");
  list.replaceChildren();
  try{
    const result=await readerCall({action:"list"});
    for(const key of result.keys.filter(k=>!k.revoked_at)){
      const row=document.createElement("div");
      row.textContent=key.scopes.join(", ")+" · "+key.created_at.slice(0,10)+" ";
      const button=document.createElement("button");
      button.className="ghost";
      button.textContent="Revoke";
      button.addEventListener("click",async()=>{
        button.disabled=true;
        try{ await readerCall({action:"revoke",id:key.id}); await loadReaderKeys(); }
        catch(error){ document.getElementById("readerMessage").textContent=error.message; button.disabled=false; }
      });
      row.append(button);
      list.append(row);
    }
  }catch(error){ document.getElementById("readerMessage").textContent=error.message; }
}
document.getElementById("readerCreate").addEventListener("click",async event=>{
  const button=event.currentTarget;
  button.disabled=true;
  try{
    const scopes=[];
    if(document.getElementById("readerWeights").checked) scopes.push("weights");
    if(document.getElementById("readerOura").checked) scopes.push("oura_activity");
    const result=await readerCall({action:"create",scopes});
    const field=document.getElementById("readerKey");
    field.value=result.key;
    field.type="text";
    field.hidden=false;
    document.getElementById("readerMessage").textContent="Copy this key to Home Assistant secrets.yaml. It is shown only once.";
    await loadReaderKeys();
  }catch(error){ document.getElementById("readerMessage").textContent=error.message; }
  finally{ button.disabled=false; }
});

async function stravaCall(action){
  const token=await accessToken();
  if(!token) return {configured:false};
  const response=await fetch("/api/strava",{
    method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${token}`},
    body:JSON.stringify({action}),
  });
  const result=await response.json().catch(()=>({}));
  if(!response.ok||!result.ok) throw new Error(result.error||"Strava is unavailable.");
  return result;
}
let stravaRequest=0;
function clearStravaActivities(){
  stravaRequest++;
  document.getElementById("stravaActivities").replaceChildren();
  document.getElementById("stravaCardio").hidden=true;
}
async function renderStravaStatus(){
  const status=document.getElementById("stravaStatus");
  const connect=document.getElementById("stravaConnect");
  const disconnect=document.getElementById("stravaDisconnect");
  connect.hidden=disconnect.hidden=true;
  status.textContent="Checking connection...";
  try{
    const result=await stravaCall("status");
    connect.hidden=!result.configured||result.connected;
    disconnect.hidden=!result.connected;
    status.textContent=result.connected?"Connected":result.configured?"Not connected":"Strava sync is unavailable.";
  }catch(error){ status.textContent=error.message; }
}
async function refreshStrava(){
  clearStravaActivities();
  const request=stravaRequest;
  const panel=document.getElementById("stravaCardio");
  const status=document.getElementById("stravaActivityStatus");
  try{
    const connection=await stravaCall("status");
    if(request!==stravaRequest||!connection.connected) return;
    panel.hidden=false;
    status.textContent="Loading Strava activities...";
    const result=await stravaCall("sync");
    if(request!==stravaRequest) return;
    const list=document.getElementById("stravaActivities");
    for(const row of result.activities){
      const item=document.createElement("li");
      item.textContent=`${row.activity==="Cycle"?"Ride":"Run"} · ${fmt(row.distance_km)} km · ${fmt(row.duration_min)} min`;
      const date=document.createElement("time");
      date.dateTime=row.date;
      date.textContent=row.date;
      item.append(date);
      const link=document.createElement("a");
      link.href=`https://www.strava.com/activities/${row.importId.slice("strava:".length)}`;
      link.textContent="View on Strava";
      item.append(link);
      list.append(item);
    }
    status.textContent=result.activities.length?"":"No recent runs or rides.";
  }catch(error){
    if(request!==stravaRequest) return;
    panel.hidden=false;
    status.textContent=error.message;
  }
}
document.getElementById("stravaRefresh").addEventListener("click",refreshStrava);
for(const [id,action] of [["stravaConnect","connect"],["stravaDisconnect","disconnect"]]){
  document.getElementById(id).addEventListener("click",async event=>{
    const button=event.currentTarget;
    button.disabled=true;
    try{
      const result=await stravaCall(action);
      if(action==="connect"&&result.url) location.assign(result.url);
      if(action==="disconnect"){ clearStravaActivities(); await renderStravaStatus(); }
    }catch(error){ document.getElementById("stravaStatus").textContent=error.message; }
    finally{ button.disabled=false; }
  });
}

async function handleIntegrationReturns(){
  const url=new URL(location.href);
  const strava=url.searchParams.get("strava");
  if(strava){
    url.searchParams.delete("strava");
    history.replaceState(null,"",url);
    toast(strava==="connected"?"Strava connected":"Strava connection failed");
  }
  await handleOuraReturn();
  await handleWithingsReturn();
  maybeAutoSyncWithings(false);
}

// account modal
const syncModal=document.getElementById("syncModal");
document.getElementById("acctBtn").addEventListener("click",()=>{
  const el=document.getElementById("syncStatus");
  el.style.color="var(--muted)";
  el.textContent=CURRENT_USER?("Signed in as "+(CURRENT_USER.email||CURRENT_USER.name)):"Not signed in";
  fillAccountProfileForm();
  renderAiUsageStatus();
  renderAiKeyStatus();
  renderOuraStatus();
  renderWithingsStatus();
  renderStravaStatus();
  document.getElementById("readerKey").value="";
  document.getElementById("readerKey").hidden=true;
  loadReaderKeys();
  syncModal.style.display="flex";
});
document.getElementById("acctProfileSave").addEventListener("click",saveAccountProfile);
document.getElementById("syncClose").addEventListener("click",()=>{ syncModal.style.display="none"; });
syncModal.addEventListener("click",e=>{ if(e.target===syncModal) syncModal.style.display="none"; });
document.getElementById("syncPush").addEventListener("click",pushNow);
document.getElementById("aiKeySave").addEventListener("click",async()=>{
  const btn=document.getElementById("aiKeySave");
  const msg=document.getElementById("aiKeyMsg");
  const key=document.getElementById("aiKeyInput").value.trim();
  const model=document.getElementById("aiModelInput").value.trim();
  if(!key){ msg.style.color="var(--muted)"; msg.textContent="Paste your OpenRouter key first."; return; }
  btn.disabled=true; msg.style.color="var(--muted)"; msg.textContent="Verifying key…";
  try{
    const result=await aiKeyCall("save",{key,model});
    document.getElementById("aiKeyInput").value="";
    setAiKeyUi({hasKey:true, model:result.model});
    msg.style.color="var(--green)"; msg.textContent="Saved. Your AI now runs on your OpenRouter key.";
  }catch(e){ msg.style.color="var(--red)"; msg.textContent=e.message; }
  finally{ btn.disabled=false; }
});
document.getElementById("aiKeyRemove").addEventListener("click",async()=>{
  if(!confirm("Remove your OpenRouter key and go back to the app's AI?")) return;
  const msg=document.getElementById("aiKeyMsg");
  try{
    const result=await aiKeyCall("delete");
    setAiKeyUi({hasKey:false, model:result.model});
    msg.style.color="var(--muted)"; msg.textContent="Removed. Requests use the app's AI again.";
  }catch(e){ msg.style.color="var(--red)"; msg.textContent=e.message; }
});
document.getElementById("ouraSyncNow").addEventListener("click",()=>syncOuraData(true));
document.getElementById("ouraToggle").addEventListener("change",async e=>{
  const toggle=e.currentTarget;
  toggle.disabled=true;
  if(toggle.checked){
    OURA_RETURN_ERROR="";
    try{
      const result=await ouraCall("connect");
      location.assign(result.url);
    }catch(err){ setOuraUi({configured:true,connected:false,message:err.message}); }
    return;
  }
  if(!confirm("Turn off Oura sync and remove synced Oura calorie data from Strength Log?")){
    setOuraUi({configured:true,connected:true}); return;
  }
  try{
    await ouraCall("disconnect");
    STORE.ouraDaily=[];
    saveStore(STORE);
    await pushNow();
    setOuraUi({configured:true,connected:false,message:"Oura sync is off."});
    if(document.getElementById("view-calories").classList.contains("on")) renderCalories();
  }catch(err){ setOuraUi({configured:true,connected:true,message:err.message}); }
});
document.getElementById("withingsSyncNow").addEventListener("click",()=>syncWithingsData(true));
document.getElementById("withingsToggle").addEventListener("change",async e=>{
  const toggle=e.currentTarget;
  toggle.disabled=true;
  if(toggle.checked){
    try{
      const result=await withingsCall("connect");
      location.assign(result.url);
    }catch(err){ setWithingsUi({configured:true,connected:false,message:err.message}); }
    return;
  }
  if(!confirm("Turn off Withings sync and remove imported Withings measurements from Strength Log?")){
    setWithingsUi({configured:true,connected:true}); return;
  }
  try{
    await withingsCall("disconnect");
    STORE.weights=(STORE.weights||[]).filter(row=>row.source!=="withings");
    STORE.withingsLastSync=null;
    const remaining=STORE.weights.slice().sort((a,b)=>a.date.localeCompare(b.date));
    const restored=remaining.length?remaining[remaining.length-1].kg:STORE.withingsBaseWeight;
    if(restored&&STORE.profile){
      STORE.profile.weight_kg=restored;
      STORE.profile.bmr=calcBmr(STORE.profile);
      STORE.profile.maintenance=Math.round(STORE.profile.bmr*Number(STORE.profile.activityMult||1.2));
    }
    STORE.withingsBaseWeight=null;
    saveStore(STORE);
    await pushNow();
    setWithingsUi({configured:true,connected:false,message:"Withings sync is off."});
    renderWeight();
  }catch(err){ setWithingsUi({configured:true,connected:true,message:err.message}); }
});

/* ---- floating coach chat ---- */
let QA_IMAGE=null, QA_MEDIA=null, CHAT_HISTORY=[], CHAT_CONTEXT=[];
let ONBOARDING_ACTIVE=false;
const coachOverlay=document.getElementById("coachOverlay");
function openCoach(){
  renderCoachIdentity();
  coachOverlay.style.display="flex";
  if(!CHAT_HISTORY.length){
    addBubble("coach", ONBOARDING_ACTIVE ? onboardingPrompt() : `Hey, ${selectedCoach().label} here. Tell me what you ate or trained, snap a food photo, or ask me anything about your progress.`);
  }
  setTimeout(()=>document.getElementById("chatText").focus(),50);
}
function onboardingPrompt(){
  return `Hey there, ${selectedCoach().label} here. Looks like you're new here.\n\nTell me a little bit about yourself so I can set up your calories tab:\n- current weight\n- height\n- age\n- how active your days usually are\n- target weight\n\nYou can write it casually, like "I'm 82 kg, 180 cm, 32, mostly desk work, and I want to get to 78 kg."\n\nYou can also edit this later in Personal info by clicking your name at the top.`;
}
function startOnboardingChat(){
  ONBOARDING_ACTIVE=true;
  renderCoachIdentity();
  coachOverlay.style.display="flex";
  document.getElementById("chatText").placeholder="Tell me your weight, height, age, activity, and target…";
  if(!CHAT_HISTORY.includes("onboarding-started")){
    CHAT_HISTORY.push("onboarding-started");
    addBubble("coach", onboardingPrompt());
  }
  setTimeout(()=>document.getElementById("chatText").focus(),50);
}
function closeCoach(){
  if(ONBOARDING_ACTIVE && profileIncomplete() && !CHAT_HISTORY.includes("onboarding-reminder")){
    CHAT_HISTORY.push("onboarding-reminder");
    addBubble("coach","It will be a better experience if the app knows a little bit about you. You can add or edit this later in the Personal info section by clicking your name at the top.");
  }
  coachOverlay.style.display="none";
}
document.getElementById("coachFab").addEventListener("click",openCoach);
document.getElementById("coachClose").addEventListener("click",closeCoach);
coachOverlay.addEventListener("click",e=>{ if(e.target===coachOverlay) closeCoach(); });

document.getElementById("chatPhotoBtn").addEventListener("click",()=>document.getElementById("chatPhoto").click());
function compressImage(file, maxDim, quality){
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onerror=()=>reject(new Error("read failed"));
    reader.onload=()=>{
      const img=new Image();
      img.onerror=()=>reject(new Error("decode failed"));
      img.onload=()=>{
        let {width,height}=img;
        if(width>height && width>maxDim){ height=Math.round(height*maxDim/width); width=maxDim; }
        else if(height>=width && height>maxDim){ width=Math.round(width*maxDim/height); height=maxDim; }
        const canvas=document.createElement("canvas");
        canvas.width=width; canvas.height=height;
        const ctx=canvas.getContext("2d");
        ctx.drawImage(img,0,0,width,height);
        const dataUrl=canvas.toDataURL("image/jpeg", quality);
        resolve({ dataUrl, base64:dataUrl.split(",")[1], media:"image/jpeg" });
      };
      img.src=reader.result;
    };
    reader.readAsDataURL(file);
  });
}
document.getElementById("chatPhoto").addEventListener("change",async e=>{
  const f=e.target.files[0]; if(!f) return;
  const nameEl=document.getElementById("chatPhotoName");
  nameEl.textContent="Processing…";
  document.getElementById("chatPreviewWrap").style.display="flex";
  try{
    const {dataUrl, base64, media}=await compressImage(f, 1024, 0.8);
    QA_IMAGE=base64; QA_MEDIA=media;
    document.getElementById("chatPreview").src=dataUrl;
    const kb=Math.round(base64.length*0.75/1024);
    nameEl.textContent=`${f.name} (${kb} KB)`;
  }catch(err){
    // fall back to raw if canvas fails for some reason
    const reader=new FileReader();
    reader.onload=()=>{ QA_IMAGE=reader.result.split(",")[1]; QA_MEDIA=f.type||"image/jpeg";
      document.getElementById("chatPreview").src=reader.result; nameEl.textContent=f.name; };
    reader.readAsDataURL(f);
  }
});
document.getElementById("chatPhotoClear").addEventListener("click",()=>{
  QA_IMAGE=null; QA_MEDIA=null; document.getElementById("chatPhoto").value="";
  document.getElementById("chatPhotoName").textContent="";
  document.getElementById("chatPreviewWrap").style.display="none";
});

function addBubble(who, text, imgSrc){
  const thread=document.getElementById("chatThread");
  const wrap=document.createElement("div");
  const mine = who==="me";
  wrap.style.cssText=`display:flex; ${mine?'justify-content:flex-end':'justify-content:flex-start'}; gap:8px; align-items:flex-start`;
  if(!mine){
    const avatar=document.createElement("div");
    avatar.className="coachAvatar small";
    setAvatar(avatar, selectedCoach());
    wrap.appendChild(avatar);
  }
  const b=document.createElement("div");
  b.style.cssText=`max-width:80%; padding:10px 13px; border-radius:14px; font-size:14px; line-height:1.5; `
    +(mine?`background:var(--amber); color:#1a1205; border-bottom-right-radius:4px;`
          :`background:var(--panel2); color:var(--ink); border:1px solid var(--line); border-bottom-left-radius:4px;`);
  if(imgSrc){ const im=document.createElement("img"); im.src=imgSrc; im.style.cssText="max-width:160px; border-radius:8px; display:block; margin-bottom:6px"; b.appendChild(im); }
  if(text){
    const t=document.createElement("div");
    t.className="chatText";
    if(mine) t.textContent=text;
    else t.innerHTML=renderCoachText(text);
    b.appendChild(t);
  }
  wrap.appendChild(b); thread.appendChild(wrap);
  thread.scrollTop=thread.scrollHeight;
  return b;
}
function escapeHtml(value){
  return String(value).replace(/[&<>"']/g,ch=>({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[ch]));
}
function inlineCoachText(value){
  return escapeHtml(value).replace(/\*\*(.+?)\*\*/g,"<strong>$1</strong>");
}
function renderCoachText(text){
  const lines=String(text).replace(/\r\n/g,"\n").split("\n");
  let html="", list=null;
  const closeList=()=>{ if(list){ html+=`</${list}>`; list=null; } };
  lines.forEach(raw=>{
    const line=raw.trim();
    if(!line){ closeList(); return; }
    const bullet=line.match(/^[-*]\s+(.+)/);
    const numbered=line.match(/^\d+[.)]\s+(.+)/);
    if(bullet||numbered){
      const type=bullet?"ul":"ol";
      if(list!==type){ closeList(); html+=`<${type}>`; list=type; }
      html+=`<li>${inlineCoachText((bullet||numbered)[1])}</li>`;
      return;
    }
    closeList();
    html+=`<p>${inlineCoachText(line)}</p>`;
  });
  closeList();
  return html;
}
function addTyping(){
  const thread=document.getElementById("chatThread");
  const wrap=document.createElement("div"); wrap.id="typingBubble"; wrap.style.cssText="display:flex; justify-content:flex-start";
  wrap.innerHTML=`<div class="typingDots" role="status" aria-label="Coach is typing"><span aria-hidden="true"></span><span aria-hidden="true"></span><span aria-hidden="true"></span></div>`;
  thread.appendChild(wrap); thread.scrollTop=thread.scrollHeight;
}
function removeTyping(){ const t=document.getElementById("typingBubble"); if(t) t.remove(); }

function dayContext(){
  // build a compact snapshot of today's numbers for the coach
  try{
    const p=profile(); const today=localDateString();
    // Oura API data must not be submitted to third-party AI services.
    const t=dayTotals(today,{includeOura:false});
    const proTarget=Math.round((p.weight_kg||0)*(p.protein_per_kg||2));
    const proEaten=Math.round(t.protein||0);
    const crTarget=creatineTarget(p);
    const crTaken=creatineForDay(today);
    const foods=(t.foods||[]).map(f=>f.name).join(", ")||"nothing yet";
    const trainedToday=entries().filter(e=>e.date===today).map(e=>e.kind==="cardio"?(e.activity||"cardio"):(e.type||"strength")).join(", ")||"no workout logged";
    return `Maintenance ${Math.round(t.maint)} kcal, workout burn ${Math.round(t.workout)} kcal, total out ${Math.round(t.out)} kcal. `
      +`Eaten ${Math.round(t.intake)} kcal so far (${t.net<0?Math.abs(Math.round(t.net))+' kcal under maintenance':Math.round(t.net)+' kcal over'}). `
      +`Protein ${proEaten}g of ${proTarget}g target (${Math.max(0,proTarget-proEaten)}g to go). `
      +`Creatine ${fmt(crTaken)}g of ${fmt(crTarget)}g target (${fmt(Math.max(0,crTarget-crTaken))}g to go). `
      +`Today's food: ${foods}. Training today: ${trainedToday}. Goal: getting leaner while keeping muscle.`;
  }catch(e){ return ""; }
}

function historyContext(){
  // Compact, coach-useful summary of the full history (not raw sets) to keep tokens low.
  try{
    const all=entries();
    const strength=all.filter(e=>e.kind==="strength");
    const cardio=all.filter(e=>e.kind==="cardio");
    const cycleBit=strengthCycleCoachContext(strength);
    if(!all.length) return `${cycleBit} No training history yet.`;
    const firstDate=all[0].date, lastDate=all[all.length-1].date;

    // PR / progression for the main compound lifts (by e1RM)
    const keyLifts=["Bench Press","Squat","Deadlift","Incline Dumbbell Press","Seated Dumbbell Shoulder Press"];
    const liftBits=[];
    keyLifts.forEach(name=>{
      const s=exerciseSeries(name,"e1rm");
      if(s.length>=1){
        const start=Math.round(s[0].value*10)/10, recent=Math.round(s[s.length-1].value*10)/10;
        const best=Math.round(Math.max(...s.map(x=>x.value))*10)/10;
        const delta=Math.round((recent-start)*10)/10;
        liftBits.push(`${name}: e1RM ${start}→${recent}kg (${delta>=0?'+':''}${delta}, best ${best}, ${s.length} sessions)`);
      }
    });

    // Give the coach the most recent prior sets for recently used exercises so
    // feedback on a newly logged workout can be specific rather than generic.
    const recentExerciseBits=[];
    const seenExercises=new Set();
    for(let i=strength.length-1;i>=0&&recentExerciseBits.length<16;i--){
      const session=strength[i];
      for(const exercise of session.exercises||[]){
        if(recentExerciseBits.length>=16) break;
        const name=String(exercise.name||"").trim();
        const key=name.toLowerCase();
        if(!name||seenExercises.has(key)) continue;
        const sets=(exercise.sets||[]).filter(set=>set?.reps!==null&&set?.reps!==undefined&&set?.weight!==null&&set?.weight!==undefined&&Number.isFinite(Number(set.reps))&&Number.isFinite(Number(set.weight))).slice(0,6);
        if(!sets.length) continue;
        seenExercises.add(key);
        const setSummary=sets.map(set=>`${Number(set.reps)}×${Number(set.weight)===0?"BW":Number(set.weight)+"kg"}`).join(", ");
        const estimate=!isAssisted(name)&&sets.some(set=>Number(set.weight)>0)?sessionMetric(exercise,"e1rm"):null;
        recentExerciseBits.push(`${name} (${session.date}): ${setSummary}${estimate!==null?`; e1RM ${estimate.toFixed(1)}kg`:""}`);
      }
    }

    // training frequency + split balance
    const types={Push:0,Pull:0,Legs:0,Other:0};
    strength.forEach(s=>{ types[s.type]=(types[s.type]||0)+1; });
    const weeks=Math.max(1,(new Date(lastDate)-new Date(firstDate))/(86400000*7));
    const perWeek=(strength.length/weeks).toFixed(1);

    // weight trend
    const w=(STORE.weights||[]).slice().sort((a,b)=>a.date<b.date?-1:1);
    let weightBit="No weight logged.";
    if(w.length>=1){
      const latest=w[w.length-1].kg;
      if(w.length>=3){
        const avg=w.map((p,i)=>rollingAvg(w,i,7));
        const lastAvg=avg[avg.length-1];
        const rate=weeklyWeightRate(w,avg);
        weightBit=rate===null?`Weight ${latest}kg, 7-day avg ${lastAvg.toFixed(1)}kg; not enough recent calendar coverage for a weekly trend.`:
          `Weight ${latest}kg, 7-day avg ${lastAvg.toFixed(1)}kg, trend ${rate.toFixed(2)}kg/week.`;
      } else { weightBit=`Weight ${latest}kg (${w.length} weigh-in${w.length>1?'s':''} so far).`; }
    }

    // cardio recap
    let cardioBit="No cardio logged.";
    if(cardio.length){
      const last=cardio[cardio.length-1];
      const totDist=cardio.reduce((a,c)=>a+(c.distance_km||0),0).toFixed(1);
      cardioBit=`${cardio.length} cardio sessions, ${totDist}km total. Last: ${last.activity} ${last.distance_km||''}km${last.pace_min_km?' @ '+Math.floor(last.pace_min_km)+':'+String(Math.round((last.pace_min_km%1)*60)).padStart(2,'0')+'/km':''}.`;
    }

    return `${cycleBit} [History ${firstDate}–${lastDate}] ${strength.length} strength sessions (~${perWeek}/week; Push ${types.Push}/Pull ${types.Pull}/Legs ${types.Legs}). `
      +`Main lifts — ${liftBits.join("; ")||"none with weights yet"}. `
      +`Recent exercise baselines — ${recentExerciseBits.join("; ")||"none yet"}. `
      +`${weightBit} ${cardioBit}`;
  }catch(e){ return ""; }
}

async function chatSend(){
  const input=document.getElementById("chatText");
  const text=input.value.trim();
  if(!text && !QA_IMAGE){ return; }
  // user bubble (with image if present)
  const imgSrc = QA_IMAGE ? ("data:"+QA_MEDIA+";base64,"+QA_IMAGE) : null;
  addBubble("me", text, imgSrc);
  input.value="";
  const sentImage=QA_IMAGE, sentMedia=QA_MEDIA;
  document.getElementById("chatPhotoClear").click();
  addTyping();
  try{
    const res=await fetch("/api/parse",{method:"POST",headers:{"Content-Type":"application/json","Authorization":"Bearer "+(await accessToken())},
      body:JSON.stringify({text, image:sentImage, mediaType:sentMedia, context:dayContext(), history:historyContext(), conversation:CHAT_CONTEXT.slice(-10), onboarding:ONBOARDING_ACTIVE, coachId:selectedCoach().id, localDate:localDateString()})});
    const j=await res.json();
    removeTyping();
    if(j.usage) recordAiUsage(j.usage);
    if(!j.ok){ addBubble("coach", j.error||"Hmm, I couldn't process that — try rephrasing?"); return; }
    const out=j.result||{};
    CHAT_CONTEXT.push({role:"user",text:text||"[Shared a photo]"});
    if(out.reply && out.reply.trim()) addBubble("coach", out.reply.trim());
    if(out.reply && out.reply.trim()) CHAT_CONTEXT.push({role:"coach",text:out.reply.trim()});
    if(out.log) CHAT_CONTEXT.push({role:"coach",text:`Proposed ${out.log.kind||"entry"} log: ${JSON.stringify(out.log).slice(0,900)}`});
    if(CHAT_CONTEXT.length>12) CHAT_CONTEXT=CHAT_CONTEXT.slice(-12);
    if(out.log) showLogCard(out.log);
    if(!out.log && (!out.reply||!out.reply.trim())) addBubble("coach","I wasn't sure what you meant there — want to try again?");
  }catch(e){ removeTyping(); addBubble("coach","I couldn't reach the server just now. Check your connection and try again."); }
}
document.getElementById("chatSend").addEventListener("click",chatSend);
document.getElementById("chatText").addEventListener("keydown",e=>{ if(e.key==="Enter") chatSend(); });

// An inline, editable confirmation card placed in the chat thread
function showFoodFavoritePrompt(loggedFoods){
  const candidates=(loggedFoods||[]).filter(food=>food&&food.name&&Number(food.kcal)>0&&!findFavoriteForFood(food));
  if(!candidates.length) return;
  const thread=document.getElementById("chatThread");
  const wrap=document.createElement("div");
  wrap.style.cssText="display:flex; justify-content:flex-start";
  const box=document.createElement("div");
  box.style.cssText="max-width:90%; background:var(--panel2); border:1px solid var(--line); border-radius:14px; border-bottom-left-radius:4px; padding:12px 13px; font-size:13px";
  const names=candidates.slice(0,3).map(f=>escapeHtml(f.name)).join(", ");
  const more=candidates.length>3?` + ${candidates.length-3} more`:"";
  box.innerHTML=`<div style="font-weight:650; margin-bottom:6px">Save to favorite foods?</div>
    <div style="color:var(--muted); margin-bottom:10px">Want me to save ${names}${more} so you can log ${candidates.length===1?"it":"them"} again quickly?</div>
    <div style="display:flex; gap:8px; justify-content:flex-end; flex-wrap:wrap"><button class="ghost" data-fav-choice="no">No thanks</button><button class="primary" data-fav-choice="yes">Save favorite${candidates.length===1?"":"s"}</button></div>`;
  wrap.appendChild(box); thread.appendChild(wrap); thread.scrollTop=thread.scrollHeight;
  box.querySelector('[data-fav-choice="no"]').onclick=()=>{
    box.innerHTML=`<span style="color:var(--muted); font-weight:650">No problem — not saved to favorites.</span>`;
    thread.scrollTop=thread.scrollHeight;
  };
  box.querySelector('[data-fav-choice="yes"]').onclick=()=>{
    const added=candidates.reduce((count,food)=>count+(addFoodFavoriteFromEntry(food)?1:0),0);
    saveStore(STORE);
    if(document.getElementById("view-calories").classList.contains("on")) renderCalories();
    box.innerHTML=`<span style="color:var(--green); font-weight:650">✓ Saved ${added} favorite${added===1?"":"s"}</span>`;
    thread.scrollTop=thread.scrollHeight;
  };
}
function showLogCard(r){
  const thread=document.getElementById("chatThread");
  const today=localDateString();
  const wrap=document.createElement("div"); wrap.style.cssText="display:flex; justify-content:flex-start";
  const box=document.createElement("div");
  box.style.cssText="max-width:90%; background:var(--panel2); border:1px solid var(--line); border-radius:14px; border-bottom-left-radius:4px; padding:12px 13px; font-size:13px";
  wrap.appendChild(box); thread.appendChild(wrap);

  function done(msg){
    saveStore(STORE);
    box.innerHTML=`<span style="color:var(--green); font-weight:650">✓ ${msg}</span>`;
    buildStrip(); buildSelect(); renderStrength(); rebuildDatalist();
    if(document.getElementById("view-cardio").classList.contains("on")) buildCardio();
    if(document.getElementById("view-calories").classList.contains("on")) renderCalories();
    thread.scrollTop=thread.scrollHeight;
  }

  if(r.kind==="weight"){
    const kg=Number(r.kg);
    const date=/^\d{4}-\d{2}-\d{2}$/.test(r.date||"") ? r.date : today;
    box.innerHTML=`<div style="font-weight:650; margin-bottom:8px">Weigh-in</div>
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:8px">
        <label style="font-size:11px;color:var(--muted)">Weight kg<input data-w="kg" type="number" min="20" max="400" step="0.1" value="${Number.isFinite(kg)?kg:''}" style="width:100%;margin-top:4px;background:var(--bg);border:1px solid var(--line);border-radius:6px;color:var(--ink);padding:7px"></label>
        <label style="font-size:11px;color:var(--muted)">Date<input data-w="date" type="date" value="${date}" style="width:100%;margin-top:4px;background:var(--bg);border:1px solid var(--line);border-radius:6px;color:var(--ink);padding:7px"></label>
      </div>
      <div style="display:flex; gap:8px; justify-content:flex-end; margin-top:6px"><button class="ghost" data-x="c">Skip</button><button class="primary" data-x="ok">Log weight</button></div>`;
    box.querySelector('[data-x="ok"]').onclick=()=>{
      const weight=parseFloat(box.querySelector('[data-w="kg"]').value);
      const weighDate=box.querySelector('[data-w="date"]').value;
      if(!Number.isFinite(weight)||weight<20||weight>400){ toast("Check the weight"); return; }
      if(!/^\d{4}-\d{2}-\d{2}$/.test(weighDate)){ toast("Check the date"); return; }
      STORE.weights=STORE.weights||[];
      const existing=STORE.weights.find(w=>w.date===weighDate);
      if(existing){
        existing.kg=weight;
        delete existing.source; delete existing.measuredAt; delete existing.externalId;
      }else STORE.weights.push({date:weighDate,kg:weight});
      done(`Logged ${weight.toFixed(1)} kg for ${fmtDate(weighDate)}`);
      renderWeight();
    };
  } else if(r.kind==="profile"){
    const activityOptions={sedentary:1.2,light:1.375,moderate:1.55,very:1.725};
    const activityLabel={sedentary:"Sedentary (desk)",light:"Lightly active",moderate:"Moderately active",very:"Very active"};
    const activity=(r.activity_level||"sedentary").toLowerCase();
    box.innerHTML=`<div style="font-weight:650; margin-bottom:8px">Profile setup</div>
      <div style="display:grid; grid-template-columns:repeat(2, minmax(0,1fr)); gap:8px; margin-bottom:8px">
        <label style="font-size:11px;color:var(--muted)">Weight kg<input data-p="weight" type="number" value="${r.weight_kg||''}" style="width:100%;margin-top:4px;background:var(--bg);border:1px solid var(--line);border-radius:6px;color:var(--ink);padding:7px"></label>
        <label style="font-size:11px;color:var(--muted)">Height cm<input data-p="height" type="number" value="${r.height_cm||''}" style="width:100%;margin-top:4px;background:var(--bg);border:1px solid var(--line);border-radius:6px;color:var(--ink);padding:7px"></label>
        <label style="font-size:11px;color:var(--muted)">Age<input data-p="age" type="number" value="${r.age||''}" style="width:100%;margin-top:4px;background:var(--bg);border:1px solid var(--line);border-radius:6px;color:var(--ink);padding:7px"></label>
        <label style="font-size:11px;color:var(--muted)">Target kg<input data-p="target" type="number" value="${r.target_weight_kg||''}" style="width:100%;margin-top:4px;background:var(--bg);border:1px solid var(--line);border-radius:6px;color:var(--ink);padding:7px"></label>
      </div>
      <div style="color:var(--muted); font-size:12px; margin-bottom:8px">Activity: <b style="color:var(--ink)">${activityLabel[activity]||activityLabel.sedentary}</b></div>
      <div style="display:flex; gap:8px; justify-content:flex-end; margin-top:6px"><button class="ghost" data-x="c">Skip</button><button class="primary" data-x="ok">Set up profile</button></div>`;
    box.querySelector('[data-x="ok"]').onclick=()=>{
      const weight=parseFloat(box.querySelector('[data-p="weight"]').value);
      const height=parseFloat(box.querySelector('[data-p="height"]').value);
      const age=parseInt(box.querySelector('[data-p="age"]').value,10);
      const targetWeight=parseFloat(box.querySelector('[data-p="target"]').value);
      if(!weight||!height||!age||!targetWeight){ toast("Check the profile numbers"); return; }
      applyWelcomeProfile({weight,height,age,activityMult:activityOptions[activity]||1.2,targetWeight});
      ONBOARDING_ACTIVE=false;
      done("Profile set up. Your calories tab is ready.");
    };
  } else if(r.kind==="food" && r.items && r.items.length){
    const foodDate=validCalendarDate(r.date)?r.date:today;
    const rows=r.items.map((it,i)=>`<div style="display:flex; gap:6px; align-items:center; margin-bottom:6px">
      <input data-f="name" data-i="${i}" value="${(it.name||'').replace(/"/g,'&quot;')}" style="flex:1; min-width:80px; background:var(--bg); border:1px solid var(--line); border-radius:6px; color:var(--ink); padding:6px 8px; font-size:13px">
      <input data-f="kcal" data-i="${i}" type="number" value="${it.kcal||0}" style="width:62px; background:var(--bg); border:1px solid var(--line); border-radius:6px; color:var(--ink); padding:6px; font-size:13px">kcal
      <input data-f="p" data-i="${i}" type="number" value="${it.p||0}" style="width:48px; background:var(--bg); border:1px solid var(--line); border-radius:6px; color:var(--ink); padding:6px; font-size:13px">P</div>`).join("");
    box.innerHTML=`<div style="font-weight:650; margin-bottom:8px">🍽 Food</div>
      <label style="display:block;font-size:11px;color:var(--muted);margin-bottom:8px">Date<input data-f="date" type="date" value="${foodDate}" style="display:block;width:100%;margin-top:4px;background:var(--bg);border:1px solid var(--line);border-radius:6px;color:var(--ink);padding:7px"></label>${rows}
      <div style="display:flex; gap:8px; justify-content:flex-end; margin-top:6px"><button class="ghost" data-x="c">Skip</button><button class="primary" data-x="ok">Add</button></div>`;
    box.querySelector('[data-x="ok"]').onclick=()=>{
      const logDate=box.querySelector('[data-f="date"]').value;
      if(!validCalendarDate(logDate)){ toast("Check the food date"); return; }
      const items=r.items.map((it,i)=>({name:box.querySelector(`[data-f="name"][data-i="${i}"]`).value,
        kcal:parseFloat(box.querySelector(`[data-f="kcal"][data-i="${i}"]`).value)||0,
        p:parseFloat(box.querySelector(`[data-f="p"][data-i="${i}"]`).value)||0, c:it.c||0, fat:it.fat||0}));
      STORE.food=STORE.food||[];
      const loggedItems=items.map(it=>({_id:"f"+Date.now()+Math.random().toString(36).slice(2,6), date:logDate, ...it}));
      loggedItems.forEach(it=>{ STORE.food.push(it); persistFoodAdd(it); });
      CAL_DAY=logDate;
      done("Added "+items.length+" item"+(items.length>1?"s":"")+" for "+fmtDate(logDate));
      showFoodFavoritePrompt(loggedItems);
    };
  } else if(r.kind==="creatine"){
    const creatineDate=validCalendarDate(r.date)?r.date:today;
    const grams=Number(r.grams);
    box.innerHTML=`<div style="font-weight:650; margin-bottom:8px">Creatine</div>
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:8px">
        <label style="font-size:11px;color:var(--muted)">Amount g<input data-cr="grams" type="number" min="0" max="20" step="0.5" value="${Number.isFinite(grams)?grams:''}" style="width:100%;margin-top:4px;background:var(--bg);border:1px solid var(--line);border-radius:6px;color:var(--ink);padding:7px"></label>
        <label style="font-size:11px;color:var(--muted)">Date<input data-cr="date" type="date" value="${creatineDate}" style="width:100%;margin-top:4px;background:var(--bg);border:1px solid var(--line);border-radius:6px;color:var(--ink);padding:7px"></label>
      </div>
      <div style="display:flex; gap:8px; justify-content:flex-end; margin-top:6px"><button class="ghost" data-x="c">Skip</button><button class="primary" data-x="ok">Log creatine</button></div>`;
    box.querySelector('[data-x="ok"]').onclick=()=>{
      const amount=Number(box.querySelector('[data-cr="grams"]').value);
      const logDate=box.querySelector('[data-cr="date"]').value;
      if(!Number.isFinite(amount)||amount<0||amount>20){ toast("Creatine must be between 0 and 20 g"); return; }
      if(!validCalendarDate(logDate)){ toast("Check the creatine date"); return; }
      setCreatineForDay(logDate,amount);
      CAL_DAY=logDate;
      done(amount>0?`Logged ${fmt(amount)} g creatine for ${fmtDate(logDate)}`:`Cleared creatine for ${fmtDate(logDate)}`);
    };
  } else if(r.kind==="strength" && r.exercises && r.exercises.length){
    const summary=r.exercises.map(ex=>`${ex.name} — ${ex.sets.map(s=>`${s.reps}×${s.weight===0?'BW':s.weight}`).join(", ")}`).join("<br>");
    box.innerHTML=`<div style="font-weight:650; margin-bottom:8px">🏋 ${r.type||'Strength'} session → today</div>
      <div style="color:var(--muted); line-height:1.6">${summary}</div>
      <div style="display:flex; gap:8px; justify-content:flex-end; margin-top:8px"><button class="ghost" data-x="c">Skip</button><button class="primary" data-x="ok">Add session</button></div>`;
    box.querySelector('[data-x="ok"]').onclick=()=>{
      const coachStrength={kind:"strength", date:today, type:r.type||"Other",
        exercises:r.exercises.map(ex=>({name:ex.name, muscle:(MUSCLE[ex.name]||"Other"), sets:ex.sets}))};
      STORE.entries.push(coachStrength); persistNewEntry(coachStrength);
      done((r.type||"Strength")+" session added");
    };
  } else if(r.kind==="cardio"){
    const pc = (r.distance_km&&r.duration_min)? (r.duration_min/r.distance_km):null;
    const desc=`${r.activity||'Cardio'}${r.distance_km?' · '+r.distance_km+'km':''}${r.duration_min?' · '+r.duration_min+'min':''}${r.calories?' · '+r.calories+'kcal':''}`;
    box.innerHTML=`<div style="font-weight:650; margin-bottom:8px">🏃 Cardio → today</div>
      <div style="color:var(--muted)">${desc}</div>
      <div style="display:flex; gap:8px; justify-content:flex-end; margin-top:8px"><button class="ghost" data-x="c">Skip</button><button class="primary" data-x="ok">Add</button></div>`;
    box.querySelector('[data-x="ok"]').onclick=()=>{
      const e={kind:"cardio", date:today, activity:r.activity||"Run"};
      if(r.distance_km) e.distance_km=r.distance_km; if(r.duration_min) e.duration_min=r.duration_min;
      if(pc) e.pace_min_km=pc; if(r.calories) e.calories=r.calories;
      STORE.entries.push(e); persistNewEntry(e); done((r.activity||"Cardio")+" added");
    };
  } else { box.innerHTML=`<span style="color:var(--muted)">Nothing to log there.</span>`; }

  const skip=box.querySelector('[data-x="c"]'); if(skip) skip.onclick=()=>{ box.innerHTML=`<span style="color:var(--faint)">Skipped.</span>`; };
  thread.scrollTop=thread.scrollHeight;
}

document.getElementById("importBtn").addEventListener("click",()=>{
  const box=document.getElementById("importBox");
  box.style.display = box.style.display==="none" ? "block" : "none";
});
function setImportGuide(open){
  const guide=document.getElementById("importGuide");
  const toggle=document.getElementById("importGuideToggle");
  guide.style.display=open?"block":"none";
  toggle.textContent=open?"Hide guide":"Show me how";
  toggle.setAttribute("aria-expanded",String(open));
}
document.getElementById("importGuideToggle").addEventListener("click",e=>{
  setImportGuide(e.currentTarget.getAttribute("aria-expanded")!=="true");
});
document.getElementById("importCancel").addEventListener("click",()=>{
  document.getElementById("importBox").style.display="none";
  document.getElementById("importText").value="";
  document.getElementById("workoutCsvFile").value="";
  setImportGuide(false);
});
document.getElementById("workoutCsvConfirm").addEventListener("click",async ()=>{
  const input=document.getElementById("workoutCsvFile");
  const file=input.files&&input.files[0];
  if(!file){ setSyncStatus("Choose a workout CSV first.","err"); return; }
  let result;
  try{ result=parseWorkoutCsv(await file.text()); }
  catch(e){ setSyncStatus(e.message||"Could not read that workout CSV.","err"); return; }
  STORE.entries=STORE.entries||[];
  const knownIds=new Set(STORE.entries.map(entry=>entry.importId).filter(Boolean));
  const additions=result.entries.filter(entry=>!knownIds.has(entry.importId));
  STORE.entries.push(...additions);
  STORE.seedImported=true;
  saveStore(STORE);
  input.value="";
  document.getElementById("importBox").style.display="none";
  buildStrip(); buildSelect(); renderStrength(); rebuildDatalist();
  if(document.getElementById("view-cardio").classList.contains("on")) buildCardio();
  if(document.getElementById("view-calories").classList.contains("on")) renderCalories();
  const duplicates=result.entries.length-additions.length;
  const details=[`${additions.length} workout${additions.length===1?'':'s'} imported`];
  if(duplicates) details.push(`${duplicates} already present`);
  if(result.skippedRows) details.push(`${result.skippedRows} unsupported row${result.skippedRows===1?'':'s'} skipped`);
  setSyncStatus(details.join(" · ")+". Saving to your account…","wait");
  await persistNewEntries(additions);
  await pushNow();
  setSyncStatus(details.join(" · ")+" ✓","ok");
});
function workoutFingerprint(entry){
  const value=JSON.stringify({date:entry.date,type:entry.type,name:entry.name,exercises:entry.exercises});
  let hash=2166136261;
  for(let i=0;i<value.length;i++){ hash^=value.charCodeAt(i); hash=Math.imul(hash,16777619); }
  return `ai-workout:${(hash>>>0).toString(36)}`;
}
document.getElementById("workoutAiConfirm").addEventListener("click",async ()=>{
  const input=document.getElementById("workoutCsvFile");
  const file=input.files&&input.files[0];
  if(!file){ setSyncStatus("Choose a workout export first.","err"); return; }
  if(file.size>250000){ setSyncStatus("AI import supports files up to 250 KB.","err"); return; }
  const extension=(file.name.split(".").pop()||"").toLowerCase();
  if(!["csv","tsv","json","txt"].includes(extension)){ setSyncStatus("AI import currently supports CSV, TSV, JSON, and TXT files.","err"); return; }
  setSyncStatus("AI is reading and converting the workout file…","wait");
  let response;
  try{
    response=await fetch("/api/import-workouts",{method:"POST",headers:{"Content-Type":"application/json","Authorization":"Bearer "+(await accessToken())},
      body:JSON.stringify({fileName:file.name,fileText:await file.text()})});
  }catch(e){ setSyncStatus("Could not reach the AI importer.","err"); return; }
  const result=await response.json().catch(()=>({ok:false,error:"Invalid response from the AI importer."}));
  if(result.usage) recordAiUsage(result.usage);
  if(!result.ok){ setSyncStatus(result.error||"The AI could not import this file.","err"); return; }
  STORE.entries=STORE.entries||[];
  result.entries.forEach(entry=>{ entry.importId=workoutFingerprint(entry); });
  const knownIds=new Set(STORE.entries.map(entry=>entry.importId).filter(Boolean));
  const additions=result.entries.filter(entry=>!knownIds.has(entry.importId));
  STORE.entries.push(...additions);
  STORE.seedImported=true;
  saveStore(STORE);
  input.value="";
  document.getElementById("importBox").style.display="none";
  buildStrip(); buildSelect(); renderStrength(); rebuildDatalist();
  if(document.getElementById("view-cardio").classList.contains("on")) buildCardio();
  if(document.getElementById("view-calories").classList.contains("on")) renderCalories();
  const duplicates=result.entries.length-additions.length;
  const details=[`${additions.length} workout${additions.length===1?'':'s'} imported by AI`];
  if(duplicates) details.push(`${duplicates} already present`);
  if(result.warnings&&result.warnings.length) details.push(result.warnings[0]);
  setSyncStatus(details.join(" · ")+". Saving…","wait");
  await persistNewEntries(additions);
  await pushNow();
  setSyncStatus(details.join(" · ")+" ✓","ok");
});
document.getElementById("importConfirm").addEventListener("click",async ()=>{
  const raw=document.getElementById("importText").value.trim();
  if(!raw){ setSyncStatus("Paste your JSON first.","err"); return; }
  let parsed;
  try{ parsed=JSON.parse(raw); }catch(e){ setSyncStatus("That isn't valid JSON — check you copied the whole cell.","err"); return; }
  if(!parsed.entries && !parsed.weights && !parsed.food && !parsed.foodFavorites && !parsed.creatine && !parsed.aiUsage){ setSyncStatus("JSON loaded but has no entries/weights/food/favorites/creatine/aiUsage — is this the right data?","err"); return; }
  // load into STORE and persist + push to the sheet
  applyPayload(parsed);
  STORE.seedImported=true;
  FIRST_PULL_DONE=true;
  try{ localStorage.setItem(LS_KEY, JSON.stringify(STORE)); }catch(e){}
  document.getElementById("importBox").style.display="none";
  document.getElementById("importText").value="";
  setSyncStatus("Imported — writing to Supabase (this can take a moment)…","wait");
  try{
    await pushNow();                          // profile + weights
    const s=await backfillToSupabase(parsed); // entries, food, favorites, creatine, cycle
    setSyncStatus(`Backfilled ✓ ${s.entries} workouts/cardio · ${s.food} foods · ${s.creatine} creatine days`,"ok");
  }catch(e){ setSyncStatus("Backfill error: "+(e.message||e),"err"); }
  // refresh all views
  buildStrip(); buildSelect(); renderStrength(); rebuildDatalist();
  if(document.getElementById("view-cardio").classList.contains("on")) buildCardio();
  if(document.getElementById("view-calories").classList.contains("on")) renderCalories();
});
document.getElementById("signOutBtn").addEventListener("click",async ()=>{
  syncModal.style.display="none";
  try{ google.accounts.id.disableAutoSelect(); }catch(e){}
  try{ await supaSignOut(); }catch(e){}
  requireSignIn();
});
document.addEventListener("visibilitychange",()=>{
  if(document.visibilityState==="visible") renewAppSession();
});

rebuildDatalist();
renderCoachIdentity();
buildStrip();
buildSelect();
renderStrength();

// Restore the signed, HttpOnly seven-day session. Migrate an existing valid
// sessionStorage Google token once so current users do not have to sign in again.
(async function initAuth(){
  sessionStorage.removeItem("idtoken");   // clear any stale token from the old session scheme
  if(await restoreAppSession()) return;   // resume a persisted Supabase session if present
  initGoogle();
})();
