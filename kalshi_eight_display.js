/* Rolling eight-contract display. Coinbase candles are visual-only; all scoring uses Kalshi records. */
(()=>{"use strict";
const STORE="kalshi_primary_model_v1",DISPLAY="kalshi_display_coinbase_1m_v1",TARGETS="kalshi_contract_target_cache_v1";
const API=(window.KALSHI_PROXY_URL||"https://api.elections.kalshi.com/trade-api/v2").replace(/\/$/,"");
const $=id=>document.getElementById(id),money=x=>Number.isFinite(x)?"$"+x.toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2}):"—";
const pct=(a,b)=>b?(100*a/b).toFixed(1)+"%":"—",fmtTime=t=>new Date(t).toLocaleTimeString([],{hour:"numeric",minute:"2-digit"});
let candles=[],busy=false,selected=null,lastTargetFetch=0;
try{const x=JSON.parse(localStorage.getItem(DISPLAY)||"[]");if(Array.isArray(x))candles=x}catch(e){}
const style=document.createElement("style");
style.textContent="#kp-eight-window{background:#17263c;border:1px solid #34465e;border-radius:14px;padding:13px;margin:10px 0;color:#eef4ff;font:15px system-ui}#kp-eight-window h2{font-size:16px;margin:0 0 9px}#kp-eight-window .muted{color:#afc0d3;font-size:12px;line-height:1.45}#kp-eight-window .grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin:9px 0}#kp-eight-window .three{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:7px}#kp-eight-window .tile{background:#102037;border:1px solid #34465e;border-radius:10px;padding:9px 7px;min-width:0}#kp-eight-window .value{font-size:clamp(17px,4.8vw,23px);font-weight:750;overflow-wrap:anywhere}#kp-eight-window .label{font-size:11px;color:#afc0d3}#kp-eight-window .good{color:#63dfaf}#kp-eight-window .bad{color:#ff9c9c}#kp-eight-window .strip{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:7px;margin:10px 0}#kp-eight-window .block{background:#102037;border:1px solid #34465e;border-radius:9px;padding:8px 3px;text-align:center;min-width:0;cursor:pointer}#kp-eight-window .arrow{font-size:25px;font-weight:800}#kp-eight-window .up .arrow{color:#63dfaf}#kp-eight-window .down .arrow{color:#ff9c9c}#kp-eight-window .flat .arrow{color:#ffd17c}#kp-eight-window .block .muted{font-size:10px}#kp-eight-window .detail{background:#102037;border:1px solid #34465e;border-radius:9px;padding:10px;margin-top:9px}#kp-eight-window table{width:100%;border-collapse:collapse;font-size:11px;min-width:560px}#kp-eight-window th,#kp-eight-window td{text-align:left;padding:7px 4px;border-bottom:1px solid #34465e}#kp-eight-window .scroll{overflow-x:auto}#kp-eight-window .tag{display:inline-block;border-radius:6px;padding:3px 5px;font-size:10px;font-weight:700;white-space:nowrap}#kp-eight-window .correct{background:#174b3b;color:#9af0ce}#kp-eight-window .wrong{background:#542d35;color:#ffc0c0}#kp-eight-window .other{background:#30455d;color:#d8e5f4}#kp-eight-window .sep{height:1px;background:#34465e;margin:14px 0}";
document.head.appendChild(style);
function readState(){try{const s=JSON.parse(localStorage.getItem(STORE)||"{}"),targets=JSON.parse(localStorage.getItem(TARGETS)||"{}"),contracts=Array.isArray(s.contracts)?s.contracts:[];for(const c of contracts)if(targets[c.ticker]!=null)c.target=targets[c.ticker];return{records:Array.isArray(s.records)?s.records:[],contracts}}catch(e){return{records:[],contracts:[]}}}
function writeTargets(contracts){try{const targets=JSON.parse(localStorage.getItem(TARGETS)||"{}");for(const c of contracts)if(c.ticker&&Number.isFinite(c.target))targets[c.ticker]=c.target;localStorage.setItem(TARGETS,JSON.stringify(targets))}catch(e){}}
function mount(){
 if($("kp-eight-window"))return true;
 const app=$("kalshi-primary-app"),scores=$("kp-scores");if(!app||!scores)return false;
 const anchor=scores.closest(".card");if(!anchor)return false;
 const box=document.createElement("section");box.className="card";box.id="kp-eight-window";
 box.innerHTML='<div class="row" style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap"><h2>Last two hours · previous eight windows</h2><span class="pill">8 × 15 minutes</span></div><div class="muted">UP/DOWN arrows and dollar totals use Coinbase candles as a visual reference only. They do not feed Kalshi forecasts, scoring, or calibration.</div><div class="grid"><div class="tile"><div class="label">Total UP movement · last 8</div><div class="value good" id="e8-up">—</div></div><div class="tile"><div class="label">Total DOWN movement · last 8</div><div class="value bad" id="e8-down">—</div></div></div><div class="strip" id="e8-strip"></div><div class="muted" id="e8-strip-status">Loading the previous eight completed intervals…</div><div class="detail muted" id="e8-detail">Tap an interval to see opening, closing, high and low prices, its matching Kalshi target and settlement, and its T-10/T-7/T-5 records.</div><div class="sep"></div><h2>Checkpoint accuracy · previous eight settled contracts</h2><div class="three"><div class="tile"><div class="label">T-10 success rate</div><div class="value" id="e8-p10">—</div><div class="muted" id="e8-n10">Awaiting results</div></div><div class="tile"><div class="label">T-7 success rate</div><div class="value" id="e8-p7">—</div><div class="muted" id="e8-n7">Awaiting results</div></div><div class="tile"><div class="label">T-5 success rate</div><div class="value" id="e8-p5">—</div><div class="muted" id="e8-n5">Awaiting results</div></div></div><div class="scroll" style="margin-top:10px"><table><thead><tr><th>Contract</th><th>Target</th><th>Kalshi result</th><th>T-10</th><th>T-7</th><th>T-5</th></tr></thead><tbody id="e8-rows"><tr><td colspan="6">Waiting for settled contracts.</td></tr></tbody></table></div><div class="muted" style="margin-top:8px">Correct/incorrect comes only from the saved Kalshi checkpoint forecast and official YES/NO settlement. Neutral, monitoring missed, no historical quote, pending and no-record cases are labeled separately and excluded from directional accuracy.</div><div class="muted" id="e8-status" style="margin-top:6px">Coinbase display history is separate from Kalshi scoring.</div>';
 anchor.insertAdjacentElement("afterend",box);return true;
}
function period(from){const map=new Map(candles.map(x=>[x.t,x])),a=Array.from({length:15},(_,i)=>map.get(from+i*60000));if(a.some(x=>!x))return null;const open=a[0].open,close=a[14].close,diff=close-open;return{from,end:from+900000,open,close,diff,high:Math.max(...a.map(x=>x.high)),low:Math.min(...a.map(x=>x.low)),direction:diff>0?"UP":diff<0?"DOWN":"FLAT"}}
function cpResult(c,cp,s){
 const r=s.records.find(x=>x.ticker===c.ticker&&x.checkpoint===cp);
 if(!r)return{label:"NO RECORD",kind:"other",r:null};
 if(r.side==="NEUTRAL")return{label:"NEUTRAL",kind:"other",r};
 if(r.side===null){
  if(r.missingReason==="NO_USABLE_KALSHI_QUOTE_CANDLE")return{label:"NO HISTORICAL QUOTE",kind:"other",r};
  if(r.missingReason==="HISTORICAL_CANDLE_REQUEST_FAILED")return{label:"HISTORICAL DATA FAILED",kind:"other",r};
  if(String(r.quality||"").startsWith("missed:"))return{label:"LIVE CHECKPOINT MISSED",kind:"other",r};
  return{label:"NO FORECAST",kind:"other",r};
 }
 if(!r.outcome)return{label:(r.side||"—")+" · PENDING",kind:"other",r};
 const correct=r.side===(r.outcome==="YES"?"UP":"DOWN");
 return{label:r.side+" · "+(correct?"CORRECT":"WRONG"),kind:correct?"correct":"wrong",r};
}
function showDetail(from,s){
 selected=from;const el=$("e8-detail"),p=period(from);if(!p){el.textContent="Coinbase candles are unavailable for this interval. Kalshi checkpoint scoring remains independent.";return}
 const c=s.contracts.find(x=>Math.abs(x.end-p.end)<60000),target=Number(c?.target);
 const lines=["Coinbase visual reference · "+fmtTime(p.from)+"–"+fmtTime(p.end),"Open "+money(p.open)+" · Close "+money(p.close)+" · Change "+(p.diff>0?"+":p.diff<0?"−":"")+money(Math.abs(p.diff)),"High "+money(p.high)+" · Low "+money(p.low)+" · Direction "+p.direction,c?"Kalshi contract "+c.ticker+" · target "+money(target)+" · official settlement "+(c.result||"pending"):"No matching Kalshi contract record found"];
 if(c)for(const cp of [10,7,5]){const x=cpResult(c,cp,s);lines.push("T-"+cp+": "+x.label+(x.r&&Number.isFinite(x.r.probability)?" · "+(100*x.r.probability).toFixed(1)+"%":""))}
 el.replaceChildren(...lines.map((line,i)=>{const d=document.createElement("div");d.textContent=line;d.style.marginBottom="6px";if(i===0)d.style.fontWeight="700";return d}));
}
function render(s=readState()){
 if(!mount())return;
 const strip=$("e8-strip");strip.replaceChildren();const q=900000,last=Math.floor(Date.now()/q)*q;let up=0,down=0,upSum=0,downSum=0,flat=0,ready=0;
 for(let i=7;i>=0;i--){const from=last-(i+1)*q,p=period(from),b=document.createElement("div");b.className="block";const a=document.createElement("div");a.className="arrow";const t=document.createElement("div");t.className="muted";t.textContent=fmtTime(from);const d=document.createElement("div");d.className="muted";
  if(p){ready++;if(p.diff>0){up++;upSum+=p.diff;b.classList.add("up");a.textContent="↑"}else if(p.diff<0){down++;downSum+=Math.abs(p.diff);b.classList.add("down");a.textContent="↓"}else{flat++;b.classList.add("flat");a.textContent="→"}d.textContent=(p.diff>0?"+":p.diff<0?"−":"")+money(Math.abs(p.diff))}
  else{a.textContent="?";d.textContent="No candles"}
  b.append(a,t,d);b.tabIndex=0;b.addEventListener("click",()=>showDetail(from,s));b.addEventListener("keydown",e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();showDetail(from,s)}});strip.append(b);
 }
 $("e8-up").textContent=ready?"+"+money(upSum):"—";$("e8-down").textContent=ready?"−"+money(downSum):"—";$("e8-strip-status").textContent=ready+" of 8 complete Coinbase intervals · "+up+" UP · "+down+" DOWN · "+flat+" flat";
 const recent=s.contracts.filter(c=>c.result==="YES"||c.result==="NO").sort((a,b)=>b.end-a.end).slice(0,8);
 for(const cp of [10,7,5]){const a=recent.map(c=>cpResult(c,cp,s)),sc=a.filter(x=>x.kind==="correct"||x.kind==="wrong"),wins=a.filter(x=>x.kind==="correct").length;$("e8-p"+cp).textContent=sc.length?pct(wins,sc.length):"—";$("e8-n"+cp).textContent=wins+" correct / "+sc.length+" scored · "+recent.length+" contracts"}
 const status=x=>'<span class="tag '+(x.kind==="correct"?"correct":x.kind==="wrong"?"wrong":"other")+'">'+x.label+"</span>";
 $("e8-rows").innerHTML=recent.length?recent.map(c=>"<tr><td>"+c.ticker+"</td><td>"+money(c.target==null?NaN:Number(c.target))+"</td><td>"+c.result+"</td><td>"+status(cpResult(c,10,s))+"</td><td>"+status(cpResult(c,7,s))+"</td><td>"+status(cpResult(c,5,s))+"</td></tr>").join(""):'<tr><td colspan="6">No officially settled contracts are available yet.</td></tr>';
 if(selected!==null)showDetail(selected,s);
}
async function enrichTargets(s){
 const missing=s.contracts.filter(c=>(c.result==="YES"||c.result==="NO")&&(c.target==null||c.target===""||!Number.isFinite(Number(c.target)))).sort((a,b)=>b.end-a.end).slice(0,8);
 if(!missing.length||Date.now()-lastTargetFetch<300000)return;lastTargetFetch=Date.now();
 for(const c of missing){try{const response=await fetch(API+"/markets/"+encodeURIComponent(c.ticker),{cache:"no-store"});if(!response.ok)continue;const d=await response.json(),m=d.market||d,raw=m.floor_strike_dollars??m.floor_strike;const v=Number(raw);if(Number.isFinite(v))c.target=v}catch(e){}}
 writeTargets(s.contracts);render(readState());
}
async function refreshCandles(){
 if(busy)return;busy=true;
 try{const end=new Date(),start=new Date(Date.now()-3*3600000),url="https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60&start="+encodeURIComponent(start.toISOString())+"&end="+encodeURIComponent(end.toISOString());
  const r=await fetch(url,{cache:"no-store"});if(!r.ok)throw Error("Coinbase HTTP "+r.status);const data=await r.json();if(!Array.isArray(data))throw Error("Unexpected candle response");
  const cutoff=Math.floor(Date.now()/60000)*60000,rows=data.map(x=>({t:Number(x[0])*1000,low:Number(x[1]),high:Number(x[2]),open:Number(x[3]),close:Number(x[4])})).filter(x=>Number.isFinite(x.t)&&Number.isFinite(x.open)&&Number.isFinite(x.close)&&x.t<cutoff);
  candles=[...new Map([...candles,...rows].map(x=>[x.t,x])).values()].sort((a,b)=>a.t-b.t).filter(x=>x.t>Date.now()-4*3600000);try{localStorage.setItem(DISPLAY,JSON.stringify(candles))}catch(e){}
  $("e8-status").textContent="Coinbase display-only reference refreshed "+new Date().toLocaleTimeString()+".";
 }catch(e){$("e8-status").textContent="Coinbase visual reference unavailable: "+e.message}
 finally{busy=false;render()}
}
function cycle(){const s=readState();render(s);enrichTargets(s)}
if(!mount()){const mo=new MutationObserver(()=>{if(mount()){mo.disconnect();cycle();refreshCandles();setInterval(cycle,4000);setInterval(refreshCandles,60000)}});mo.observe(document.documentElement,{childList:true,subtree:true});}
else{cycle();refreshCandles();setInterval(cycle,4000);setInterval(refreshCandles,60000)}
})();