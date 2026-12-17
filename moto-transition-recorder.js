#!/usr/bin/env node
// Kalshi 15-minute market recorder. Read-only. Node 20+ and npm package "ws".
'use strict';
const fs=require('node:fs'), path=require('node:path'), zlib=require('node:zlib');
const WebSocket=require('ws');
const http=require('node:http');
const BASE='https://kalshi-analyzer.anthonysmiller1974.workers.dev';
const OUT=path.join(process.env.HOME||'.','kalshi-full-market-recordings');
fs.mkdirSync(OUT,{recursive:true});
const sockets=new Map(); let current=null, next=null, lastDiscovery=0;
const sources=[]; // External exchanges intentionally excluded; Kalshi BRTI is the reference.
const openFiles=new Map();
const liveClients=new Set();
let liveMarketRow=null;
const liveBookRows=new Map();
let liveBRTIRow=null;
const livePort=Number(process.env.KALSHI_DASHBOARD_PORT ?? 8787);
const liveServer=http.createServer((req,res)=>{
 if(req.method==='GET' && (req.url==='/'||req.url==='/live')){
  const file=fs.createReadStream(path.join(__dirname,'kalshi-analyzer-dashboard.html'));
  file.once('error',()=>res.writeHead(404).end('Dashboard HTML unavailable'));
  file.once('open',()=>{
   res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
   file.pipe(res);
  });
  return;
 }
 if(req.method!=='GET'||req.url!=='/live/events'){
  res.writeHead(404).end();
  return;
 }
 // The dashboard is served on this same local origin.
 const origin=req.headers.origin;
 if(origin && origin!==`http://127.0.0.1:${livePort}` && origin!==`http://localhost:${livePort}`){
  res.writeHead(403).end();
  return;
 }
 res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store'});
 res.write(': connected\n\n');
 const marketTicker=liveMarketRow?.market_ticker;
 if(liveMarketRow) res.write(liveMessage(liveMarketRow));
 if(liveBRTIRow?.market_ticker===marketTicker && liveBRTIRow) res.write(liveMessage(liveBRTIRow));
 const book=liveBookRows.get(marketTicker);
 if(book){
  const msg={market_ticker:marketTicker};
  for(const side of ['yes','no']) msg[side+'_dollars_fp']=[...book[side]];
  res.write(liveMessage({...book.row,raw:JSON.stringify({msg})}));
 }
 liveClients.add(res);
 res.on('close',()=>liveClients.delete(res));
});
liveServer.on('error',err=>say('Local dashboard server error',err.message));
const liveMessage=row=>'data: '+JSON.stringify(row)+'\n\n';
function publishLive(row,line){
 const ticker=row.market_ticker;
 if(row.event_type==='market_selected'){
  liveMarketRow=row;
  for(const key of liveBookRows.keys()) if(key!==ticker && key!==next?.ticker) liveBookRows.delete(key);
 }
 if(row.event_type==='brti_value') liveBRTIRow=row;
 if(['socket_open','socket_close'].includes(row.event_type)) liveBookRows.delete(ticker);
 if(row.event_type==='orderbook_snapshot'){
  const {msg}=JSON.parse(row.raw);
  if(msg){
   const book={row,yes:new Map(),no:new Map()};
   for(const side of ['yes','no']){
    const dollars=msg[side+'_dollars_fp'] ?? msg[side+'_dollars'];
    for(const [p,q] of dollars ?? msg[side] ?? []){
     const price=Math.round(Number(p)*(dollars?10000:100))/10000;
     if(Number.isFinite(price)&&Number(q)>0) book[side].set(price,Number(q));
    }
   }
   liveBookRows.set(ticker,book);
  }
 }
 if(row.event_type==='orderbook_delta' && liveBookRows.has(ticker)){
  const {msg}=JSON.parse(row.raw);
  if(msg && (msg.side==='yes'||msg.side==='no')){
   const levels=liveBookRows.get(ticker)[msg.side];
   const price=Math.round(Number(msg.price_dollars ?? Number(msg.price)/100)*10000)/10000;
   const delta=Number(msg.delta_fp ?? msg.delta);
   if(Number.isFinite(price)&&Number.isFinite(delta)){
    const qty=(levels.get(price)??0)+delta;
    if(qty>0.000001) levels.set(price,qty);
    else levels.delete(price);
   }
  }
 }
 for(const res of liveClients){
  if(!res.write('data: '+line+'\n\n')){
   // Disconnect a slow browser so it can reconnect without stalling capture.
   res.destroy();
   liveClients.delete(res);
  }
 }
}
let stopping=false, closing=Promise.resolve(), lastSlot=null;
const completed=new Set();
// Files follow UTC market boundaries and use the scheduled close in the name.
const WINDOW_MS=15*60*1000;
const stamp=ms=>new Date(ms).toISOString().replace(/\.000Z$/,'Z').replace(/:/g,'-');
function finalize(rec){
 return new Promise(resolve=>{
  rec.gzip.once('error',err=>{say('Gzip error',err.message);resolve();});
  rec.stream.once('error',err=>{say('File error',err.message);resolve();});
  rec.stream.once('finish',()=>{try{fs.renameSync(rec.part,rec.final);completed.add(rec.slot);say('Completed',path.basename(rec.final),rec.count,'events');}catch(e){say('Finalize error',e.message);}resolve();});
  rec.gzip.end();
 });
}

const stats=new Map();
function stat(id){if(!stats.has(id))stats.set(id,{messages:0,prices:0,opens:0,closes:0,lastMessage:null,lastPrice:null,lastError:null});return stats.get(id);}
const iso=()=>new Date().toISOString();
const say=(...v)=>console.log(iso(),...v);
function windowStart(ms){return Math.floor(ms/WINDOW_MS)*WINDOW_MS;}
function write(event){
 if(stopping)return;
 const ms=Date.now(),slot=windowStart(ms);
 if(lastSlot!==null&&slot!==lastSlot){
  for(const [key,rec] of openFiles){if(key!==slot){openFiles.delete(key);closing=closing.then(()=>finalize(rec));}}
 }
 lastSlot=slot;
 let rec=openFiles.get(slot);
 if(!rec){
  let suffix=0,final,part;
  do{const extra=suffix?'_restart'+suffix:'';final=path.join(OUT,'KXBTC15M_'+stamp(slot+WINDOW_MS)+'_close'+extra+'.jsonl.gz');part=final+'.part';suffix++;}while(fs.existsSync(final)||fs.existsSync(part));
  const stream=fs.createWriteStream(part,{flags:'wx'});
  const gzip=zlib.createGzip({level:1});gzip.pipe(stream);
  stream.on('error',err=>say('Recording file error',err.message));
  gzip.on('error',err=>say('Recording gzip error',err.message));
  rec={gzip,stream,slot,final,part,count:0};openFiles.set(slot,rec);
  say('Recording',path.basename(final));
 }
 const row={received_at:iso(),received_epoch_ms:ms,received_mono_ms:Number(process.hrtime.bigint()/1000000n),...event};
 const line=JSON.stringify(row);
 rec.gzip.write(line+'\n');
 publishLive(row,line);
 rec.count++;
}
function connect(id,url,subscription,marketTicker){
 if(stopping||sockets.has(id))return;
 const ws=new WebSocket(url,{handshakeTimeout:15000});
 const state={ws,id,marketTicker,started:Date.now(),opened:null,lastMessage:null};sockets.set(id,state);
 const metric=stat(id);
 const record=(type,extra={})=>write({event_type:type,source:id,market_ticker:marketTicker||current?.ticker||null,...extra});
 ws.on('open',()=>{state.opened=Date.now();metric.opens++;record('socket_open',{connection:id});say('Connected',id);ws.send(JSON.stringify(subscription));});
 ws.on('message',buffer=>{
  const raw=buffer.toString();let msg;
  state.lastMessage=Date.now();metric.lastMessage=iso();metric.messages++;
  try{msg=JSON.parse(raw)}catch{record('parse_error',{raw:raw.slice(0,500)});return;}
  if(marketTicker){record(msg.type||'unclassified',{connection:id,raw});return;}
  let price=null,source_timestamp=null;
  if(id==='coinbase'&&msg.type==='ticker'&&msg.product_id==='BTC-USD'){price=Number(msg.price);source_timestamp=msg.time||null;}
  if(id==='kraken'&&msg.channel==='ticker'&&Array.isArray(msg.data)){const tick=msg.data.find(v=>v.symbol==='BTC/USD');if(tick){price=Number(tick.last);source_timestamp=tick.timestamp||null;}}
  if(Number.isFinite(price)&&price>0){metric.prices++;metric.lastPrice=iso();record('external_price',{price_usd:price,source_timestamp,raw});}
  else if(msg.error||msg.type==='error'){metric.lastError=raw.slice(0,500);record('external_protocol_error',{raw:raw.slice(0,1000)});say('Feed protocol error',id,raw.slice(0,200));}
  else if(metric.messages<=3){record('external_unrecognized',{raw:raw.slice(0,1000)});say('Feed message',id,raw.slice(0,180));}
 });
 ws.on('error',err=>{metric.lastError=String(err.message);record('socket_error',{error:String(err.message),connection:id});say('Socket error',id,err.message);});
 ws.on('unexpected-response',(_req,res)=>{metric.lastError='HTTP '+res.statusCode;record('socket_http_error',{connection:id,status:res.statusCode});say('WebSocket HTTP',id,res.statusCode);});
 ws.on('close',(code,reason)=>{
  if(sockets.get(id)===state)sockets.delete(id);
  metric.closes++;
  const detail={connection:id,code,reason:reason.toString(),connected_ms:state.opened?Date.now()-state.opened:null,ms_since_last_message:state.lastMessage?Date.now()-state.lastMessage:null};
  record('socket_close',detail);
  say('Disconnected',id,'code',code,'duration_ms',detail.connected_ms,'last_message_ms',detail.ms_since_last_message);
  if(stopping)return;
  if(id.startsWith('kalshi:')){const active=[current?.ticker,next?.ticker].includes(marketTicker);if(active)setTimeout(()=>kalshiConnect(marketTicker),1500);}
  else setTimeout(()=>connect(id,url,subscription),1500);
 });
}
function kalshiConnect(ticker){
 if(!ticker)return;
 const id='kalshi:'+ticker;
 connect(id,BASE.replace(/^http/,'ws')+'/ws/kalshi?ticker='+encodeURIComponent(ticker),
  {id:1,cmd:'subscribe',params:{channels:['orderbook_delta','ticker','trade'],market_tickers:[ticker]}},ticker);
}
async function discover(){
 if(stopping)return;
 const now=Date.now();
 if(now-lastDiscovery<10000)return;lastDiscovery=now;
 try{
  const res=await fetch(BASE+'/markets?series_ticker=KXBTC15M&limit=1000',{signal:AbortSignal.timeout(15000)});
  if(!res.ok)throw Error('HTTP '+res.status);
  const body=await res.json();
  const all=(body.markets||[]).filter(m=>m.ticker?.startsWith('KXBTC15M-')&&Number.isFinite(Date.parse(m.close_time))).sort((a,b)=>Date.parse(a.close_time)-Date.parse(b.close_time));
  const active=all.find(m=>Date.parse(m.close_time)>now&&(!m.open_time||Date.parse(m.open_time)<=now)&&(!m.status||['open','active'].includes(String(m.status).toLowerCase())));
  if(!active)throw Error('No active contract returned');
  if(current?.ticker!==active.ticker){current=active;write({event_type:'market_selected',market_ticker:active.ticker,market_metadata:active,target_fields:{floor_strike_dollars:active.floor_strike_dollars??null,floor_strike:active.floor_strike??null,strike_price:active.strike_price??null},target_verification:'pending'});say('Active',active.ticker);}
  kalshiConnect(active.ticker);
  const close=Date.parse(active.close_time);
  const upcoming=all.find(m=>Date.parse(m.close_time)===close+900000);
  if(upcoming&&close-now<=300000){
   if(next?.ticker!==upcoming.ticker){next=upcoming;write({event_type:'early_probe_selected',market_ticker:upcoming.ticker,market_metadata:upcoming});say('Early probe',upcoming.ticker);}
   kalshiConnect(upcoming.ticker);
  }
  for(const [id,state] of sockets){
   if(!id.startsWith('kalshi:'))continue;
   if([current?.ticker,next?.ticker].includes(state.marketTicker))continue;
   if(now-Date.parse(all.find(m=>m.ticker===state.marketTicker)?.close_time||0)>120000){state.ws.close(1000,'Market completed');}
  }
  if(next?.ticker===current.ticker)next=null;
 }catch(err){write({event_type:'discovery_error',error:String(err.message)});say('Discovery error:',err.message);}
}
// Authenticated BRTI is fetched from the EXISTING Worker; no private key on the phone.
// Retain original source timestamps and the receipt timestamp for latency analysis.
const brtiSeen=new Map();
let brtiBusy=false,brtiSuccess=0,brtiError='',brtiSamples=0;
async function pollBRTI(){
 if(stopping||brtiBusy)return;
 brtiBusy=true;
 try{
  const requested=Date.now();
  const res=await fetch(BASE+'/brti/current',{signal:AbortSignal.timeout(12000)});
  if(!res.ok)throw Error('BRTI HTTP '+res.status);
  const body=await res.json();
  if(body.ok!==true||!Array.isArray(body.records))throw Error('BRTI response invalid');
  const received=Date.now();
  for(const entry of body.records){
   const sourceMs=Number(entry.time),price=Number(entry.value);
   if(!Number.isFinite(sourceMs)||!Number.isFinite(price)||price<=0)continue;
   if(brtiSeen.get(sourceMs)===price)continue;
   brtiSeen.set(sourceMs,price);brtiSamples++;
   // Record on receipt, not at source time: preserve late arrival without rewriting files.
   write({event_type:'brti_value',source:'kalshi_brti',market_ticker:current?.ticker||null,
    benchmark:'BRTI',price_usd:price,source_epoch_ms:sourceMs,
    source_at:new Date(sourceMs).toISOString(),received_epoch_ms:received,
    delivery_lag_ms:received-sourceMs});
  }
  brtiSuccess=received;brtiError='';
  for(const t of brtiSeen.keys())if(t<received-600000)brtiSeen.delete(t);
 }catch(err){brtiError=String(err.message||err);write({event_type:'brti_error',error:brtiError});}
 finally{brtiBusy=false;}
}

liveServer.listen(livePort,'127.0.0.1',()=>say('Local event stream',liveServer.address().port));
for(const src of sources)connect(src.id,src.url,src.sub);
discover();pollBRTI();const discoveryTimer=setInterval(discover,10000);
const brtiTimer=setInterval(pollBRTI,1000);
const heartbeatTimer=setInterval(()=>{
 const feeds=Array.from(stats,([id,m])=>({id,connected:sockets.get(id)?.ws.readyState===WebSocket.OPEN,messages:m.messages,prices:m.prices,opens:m.opens,closes:m.closes,lastMessage:m.lastMessage,lastPrice:m.lastPrice,lastError:m.lastError}));
 say('Heartbeat; sockets',sockets.size,'recordings',openFiles.size,'BRTI',brtiSamples,'last_success',brtiSuccess?new Date(brtiSuccess).toISOString():'never','BRTI_error',brtiError,JSON.stringify(feeds));
 write({event_type:'feed_health',feeds,brti_samples:brtiSamples,brti_last_success_epoch_ms:brtiSuccess,brti_error:brtiError});
},60000);
async function shutdown(){
 if(stopping)return;
 stopping=true;say('Stopping cleanly');
 for(const res of liveClients)res.end();
 liveServer.close();
 clearInterval(discoveryTimer);clearInterval(heartbeatTimer);clearInterval(brtiTimer);
 for(const state of sockets.values()){state.ws.removeAllListeners();state.ws.terminate();}
 sockets.clear();
 for(const rec of openFiles.values())closing=closing.then(()=>finalize(rec));
 openFiles.clear();
 await closing;
 say('All recording streams closed');process.exit(0);
}
process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
process.on('uncaughtException',err=>{say('Fatal:',err.stack);shutdown();});
