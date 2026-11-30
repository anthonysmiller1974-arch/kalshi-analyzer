/* Rolling four-contract comparison display. Coinbase candles are visual-only; all scoring uses Kalshi records. */
(()=>{"use strict";
const STORE="kalshi_primary_model_v1",DISPLAY="kalshi_display_coinbase_1m_v1",TARGETS="kalshi_contract_target_cache_v1";
const $=id=>document.getElementById(id),money=x=>Number.isFinite(x)?"$"+x.toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2}):"—";
const pct=(a,b)=>b?(100*a/b).toFixed(1)+"%":"—",fmtTime=t=>new Date(t).toLocaleTimeString([],{hour:"numeric",minute:"2-digit"});
let candles=[],busy=false,selected=null,lastTargetFetch=0;
try{const x=JSON.parse(localStorage.getItem(DISPLAY)||"[]");if(Array.isArray(x))candles=x}catch(e){}
const style=document.createElement("style");
style.textContent="#kp-four-window{background:#17263c;border:1px solid #34465e;border-radius:14px;padding:13px;margin:10px 0;color:#eef4ff;font:15px system-ui}#kp-four-window h2{font-size:16px;margin:0 0 9px}#kp-four-window .muted{color:#afc0d3;font-size:12px;line-height:1.45}#kp-four-window .grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin:9px 0}#kp-four-window .three{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:7px}#kp-four-window .tile{background:#102037;border:1px solid #34465e;border-radius:10px;padding:9px 7px;min-width:0}#kp-four-window .value{font-size:clamp(17px,4.8vw,23px);font-weight:750;overflow-wrap:anywhere}#kp-four-window .label{font-size:11px;color:#afc0d3}#kp-four-window .good{color:#63dfaf}#kp-four-window .bad{color:#ff9c9c}#kp-four-window .strip{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:7px;margin:10px 0}#kp-four-window .block{background:#102037;border:1px solid #34465e;border-radius:9px;padding:8px 3px;text-align:center;min-width:0;cursor:pointer}#kp-four-window .arrow{font-size:25px;font-weight:800}#kp-four-window .up .arrow{color:#63dfaf}#kp-four-window .down .arrow{color:#ff9c9c}#kp-four-window .flat .arrow{color:#ffd17c}#kp-four-window .block .muted{font-size:10px}#kp-four-window .detail{background:#102037;border:1px solid #34465e;border-radius:9px;padding:10px;margin-top:9px}#kp-four-window table{width:100%;border-collapse:collapse;font-size:11px;min-width:560px}#kp-four-window th,#kp-four-window td{text-align:left;padding:7px 4px;border-bottom:1px solid #34465e}#kp-four-window .scroll{overflow-x:auto}#kp-four-window .tag{display:inline-block;border-radius:6px;padding:3px 5px;font-size:10px;font-weight:700;white-space:nowrap}#kp-four-window .correct{background:#174b3b;color:#9af0ce}#kp-four-window .wrong{background:#542d35;color:#ffc0c0}#kp-four-window .other{background:#30455d;color:#d8e5f4}#kp-four-window .sep{height:1px;background:#34465e;margin:14px 0}";
document.head.appendChild(style);
function readState(){try{const s=JSON.parse(localStorage.getItem(STORE)||"{}"),targets=JSON.parse(localStorage.getItem(TARGETS)||"{}"),contracts=Array.isArray(s.contracts)?s.contracts:[];for(const c of contracts)if(targets[c.ticker]!=null)c.target=targets[c.ticker];return{records:Array.isArray(s.records)?s.records:[],contracts}}catch(e){return{records:[],contracts:[]}}}
function writeTargets(contracts){try{const targets=JSON.parse(localStorage.getItem(TARGETS)||"{}");for(const c of contracts)if(c.ticker&&Number.isFinite(c.target))targets[c.ticker]=c.target;localStorage.setItem(TARGETS,JSON.stringify(targets))}catch(e){}}
function mount(){
 if($("kp-four-window"))return true;
 const app=$("kalshi-primary-app"),scores=$("kp-scores");if(!app||!scores)return false;
 const anchor=scores.closest(".card");if(!anchor)return false;
 const box=document.createElement("section");box.className="card";box.id="kp-four-window";
 box.innerHTML='<div class="row" style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap"><h2>Last hour · previous four windows</h2><span class="pill">4 × 15 minutes</span></div><div class="muted">UP/DOWN arrows and dollar totals use Coinbase candles as a visual reference only. They do not feed Kalshi forecasts, scoring, or calibration.</div><div class="grid"><div class="tile"><div class="label">Total UP movement · last 4</div><div class="value good" id="e4-up">—</div></div><div class="tile"><div class="label">Total DOWN movement · last 4</div><div class="value bad" id="e4-down">—</div></div></div><div class="strip" id="e4-strip"></div><div class="muted" id="e4-strip-status">Loading the previous four completed intervals…</div><div class="detail muted" id="e4-detail">Tap an interval to see opening, closing, high and low prices, its matching Kalshi target and settlement, and its T-10/T-7/T-5 records.</div><div class="sep"></div><h2>Checkpoint accuracy · previous four settled contracts</h2><div class="three"><div class="tile"><div class="label">T-10 success rate</div><div class="value" id="e4-p10">—</div><div class="muted" id="e4-n10">Awaiting results</div></div><div class="tile"><div class="label">T-7 success rate</div><div class="value" id="e4-p7">—</div><div class="muted" id="e4-n7">Awaiting results</div></div><div class="tile"><div class="label">T-5 success rate</div><div class="value" id="e4-p5">—</div><div class="muted" id="e4-n5">Awaiting results</div></div></div><div class="scroll" style="margin-top:10px"><table><thead><tr><th>Contract</th><th>Target</th><th>Kalshi result</th><th>T-10</th><th>T-7</th><th>T-5</th></tr></thead><tbody id="e4-rows"><tr><td colspan="6">Waiting for settled contracts.</td></tr></tbody></table></div><div class="muted" style="margin-top:8px">Correct/incorrect comes only from the saved Kalshi checkpoint forecast and official YES/NO settlement. Neutral, monitoring missed, no historical quote, pending and no-record cases are labeled separately and excluded from directional accuracy.</div><div class="muted" id="e4-status" style="margin-top:6px">Coinbase display history is separate from Kalshi scoring.</div>';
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
 selected=from;const el=$("e4-detail"),p=period(from);if(!p){el.textContent="Coinbase candles are unavailable for this interval. Kalshi checkpoint scoring remains independent.";return}
 const c=s.contracts.find(x=>Math.abs(x.end-p.end)<60000),target=Number(c?.target);
 const lines=["Coinbase visual reference · "+fmtTime(p.from)+"–"+fmtTime(p.end),"Open "+money(p.open)+" · Close "+money(p.close)+" · Change "+(p.diff>0?"+":p.diff<0?"−":"")+money(Math.abs(p.diff)),"High "+money(p.high)+" · Low "+money(p.low)+" · Direction "+p.direction,c?"Kalshi contract "+c.ticker+" · target "+money(target)+" · official settlement "+(c.result||"pending"):"No matching Kalshi contract record found"];
 if(c)for(const cp of [10,7,5]){const x=cpResult(c,cp,s);lines.push("T-"+cp+": "+x.label+(x.r&&Number.isFinite(x.r.probability)?" · "+(100*x.r.probability).toFixed(1)+"%":""))}
 el.replaceChildren(...lines.map((line,i)=>{const d=document.createElement("div");d.textContent=line;d.style.marginBottom="6px";if(i===0)d.style.fontWeight="700";return d}));
}
function render(s=readState()){
 if(!mount())return;
 const strip=$("e4-strip");strip.replaceChildren();const q=900000,last=Math.floor(Date.now()/q)*q;let up=0,down=0,upSum=0,downSum=0,flat=0,ready=0;
 for(let i=3;i>=0;i--){const from=last-(i+1)*q,p=period(from),b=document.createElement("div");b.className="block";const a=document.createElement("div");a.className="arrow";const t=document.createElement("div");t.className="muted";t.textContent=fmtTime(from);const d=document.createElement("div");d.className="muted";
  if(p){ready++;if(p.diff>0){up++;upSum+=p.diff;b.classList.add("up");a.textContent="↑"}else if(p.diff<0){down++;downSum+=Math.abs(p.diff);b.classList.add("down");a.textContent="↓"}else{flat++;b.classList.add("flat");a.textContent="→"}d.textContent=(p.diff>0?"+":p.diff<0?"−":"")+money(Math.abs(p.diff))}
  else{a.textContent="?";d.textContent="No candles"}
  b.append(a,t,d);b.tabIndex=0;b.addEventListener("click",()=>showDetail(from,s));b.addEventListener("keydown",e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();showDetail(from,s)}});strip.append(b);
 }
 $("e4-up").textContent=ready?"+"+money(upSum):"—";$("e4-down").textContent=ready?"−"+money(downSum):"—";$("e4-strip-status").textContent=ready+" of 4 complete Coinbase intervals · "+up+" UP · "+down+" DOWN · "+flat+" flat";
 const recent=s.contracts.filter(c=>c.result==="YES"||c.result==="NO").sort((a,b)=>b.end-a.end).slice(0,4);
 for(const cp of [10,7,5]){const a=recent.map(c=>cpResult(c,cp,s)),sc=a.filter(x=>x.kind==="correct"||x.kind==="wrong"),wins=a.filter(x=>x.kind==="correct").length;$("e4-p"+cp).textContent=sc.length?pct(wins,sc.length):"—";$("e4-n"+cp).textContent=wins+" correct / "+sc.length+" scored · "+recent.length+" contracts"}
 const status=x=>'<span class="tag '+(x.kind==="correct"?"correct":x.kind==="wrong"?"wrong":"other")+'">'+x.label+"</span>";
 $("e4-rows").innerHTML=recent.length?recent.map(c=>"<tr><td>"+c.ticker+"</td><td>"+money(c.target==null?NaN:Number(c.target))+"</td><td>"+c.result+"</td><td>"+status(cpResult(c,10,s))+"</td><td>"+status(cpResult(c,7,s))+"</td><td>"+status(cpResult(c,5,s))+"</td></tr>").join(""):'<tr><td colspan="6">No officially settled contracts are available yet.</td></tr>';
 if(selected!==null)showDetail(selected,s);
}
function cycle(){try{const x=JSON.parse(localStorage.getItem(DISPLAY)||"[]");if(Array.isArray(x))candles=x}catch(e){}render(readState())}
if(!mount()){const mo=new MutationObserver(()=>{if(mount()){mo.disconnect();cycle();setInterval(cycle,4000)}});mo.observe(document.documentElement,{childList:true,subtree:true});}
else{cycle();setInterval(cycle,4000)}
})();