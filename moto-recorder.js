#!/usr/bin/env node
// Moto G unattended recorder, v0.3 (continuous archive + transition excerpts). Read-only. Node 20+ and npm package "ws".
'use strict';
const fs=require('node:fs'), path=require('node:path'), zlib=require('node:zlib');
const WebSocket=require('ws');
const BASE='https://kalshi-analyzer.anthonysmiller1974.workers.dev';
const OUT=path.join(process.env.HOME||'.','kalshi-recordings');
fs.mkdirSync(OUT,{recursive:true});
const sockets=new Map(); let current=null, next=null, lastDiscovery=0;
const sources=[
 {id:'coinbase',url:'wss://ws-feed.exchange.coinbase.com',sub:{type:'subscribe',product_ids:['BTC-USD'],channels:['ticker']}},
 {id:'kraken',url:'wss://ws.kraken.com/v2',sub:{method:'subscribe',params:{channel:'ticker',symbol:['BTC/USD'],event_trigger:'trades'}}}
];
const openFiles=new Map();
let stopping=false, closing=Promise.resolve(), lastSlot=null;
const completed=new Set();
const EXCERPTS=path.join(OUT,'excerpts');fs.mkdirSync(EXCERPTS,{recursive:true});
const stamp=ms=>new Date(ms).toISOString().replace(/[:.]/g,'-');
function finalize(rec){
 return new Promise(resolve=>{
  rec.gzip.once('error',err=>{say('Gzip error',err.message);resolve();});
  rec.stream.once('error',err=>{say('File error',err.message);resolve();});
  rec.stream.once('finish',()=>{try{fs.renameSync(rec.part,rec.final);completed.add(rec.slot);say('Completed',path.basename(rec.final),rec.count,'events');}catch(e){say('Finalize error',e.message);}resolve();});
  rec.gzip.end();
 });
}
function excerptFor(boundary){
 const a=path.join(OUT,'BTC-'+stamp(boundary-900000)+'.jsonl.gz');
 const b=path.join(OUT,'BTC-'+stamp(boundary)+'.jsonl.gz');
 if(!fs.existsSync(a)||!fs.existsSync(b))return;
 const dest=path.join(EXCERPTS,'OPEN-'+stamp(boundary)+'.jsonl.gz');
 if(fs.existsSync(dest))return;
 const part=dest+'.part';
 const output=fs.createWriteStream(part,{flags:'wx'});
 const zip=zlib.createGzip({level:1});zip.pipe(output);
 let pending=2, count=0, failed=false;
 function finish(){if(--pending===0){zip.end();}}
 for(const file of [a,b]){
  const readline=require('node:readline');
  const input=fs.createReadStream(file), gunzip=zlib.createGunzip();
  const lines=readline.createInterface({input:input.pipe(gunzip),crlfDelay:Infinity});
  lines.on('line',line=>{
   try{const x=JSON.parse(line);const t=x.received_epoch_ms;
    if(t>=boundary-60000&&t<boundary+60000){zip.write(line+'\n');count++;}
   }catch(e){failed=true;}
  });
  lines.on('close',finish);
  lines.on('error',e=>{failed=true;say('Excerpt read error',e.message);finish();});
  gunzip.on('error',e=>{failed=true;say('Excerpt gzip error',e.message);});
 }
 output.on('finish',()=>{if(failed){say('Excerpt incomplete',dest);return;}try{fs.renameSync(part,dest);say('Excerpt ready',path.basename(dest),count,'events');}catch(e){say('Excerpt rename error',e.message);}});
 output.on('error',e=>say('Excerpt output error',e.message));
}

const stats=new Map();
function stat(id){if(!stats.has(id))stats.set(id,{messages:0,prices:0,opens:0,closes:0,lastMessage:null,lastPrice:null,lastError:null});return stats.get(id);}
const iso=()=>new Date().toISOString();
const say=(...v)=>console.log(iso(),...v);
function windowStart(ms){return Math.floor(ms/900000)*900000;}
function write(event){
 if(stopping)return;
 const ms=Date.now(),slot=windowStart(ms);
 if(lastSlot!==null&&slot!==lastSlot){
  for(const [key,rec] of openFiles){if(key!==slot){openFiles.delete(key);closing=closing.then(()=>finalize(rec)).then(()=>excerptFor(slot-900000));}}
 }
 lastSlot=slot;
 let rec=openFiles.get(slot);
 if(!rec){
  let suffix=0,final,part;
  do{const extra=suffix?'_restart'+suffix:'';final=path.join(OUT,'BTC-'+stamp(slot)+extra+'.jsonl.gz');part=final+'.part';suffix++;}while(fs.existsSync(final)||fs.existsSync(part));
  const stream=fs.createWriteStream(part,{flags:'wx'});
  const gzip=zlib.createGzip({level:1});gzip.pipe(stream);
  stream.on('error',err=>say('Recording file error',err.message));
  gzip.on('error',err=>say('Recording gzip error',err.message));
  rec={gzip,stream,slot,final,part,count:0};openFiles.set(slot,rec);
  say('Recording',path.basename(final));
 }
 rec.gzip.write(JSON.stringify({received_at:iso(),received_epoch_ms:ms,received_mono_ms:Number(process.hrtime.bigint()/1000000n),...event})+'\n');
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
  if(current?.ticker!==active.ticker){current=active;write({event_type:'market_selected',market_ticker:active.ticker,market_metadata:active});say('Active',active.ticker);}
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
for(const src of sources)connect(src.id,src.url,src.sub);
discover();const discoveryTimer=setInterval(discover,10000);
const heartbeatTimer=setInterval(()=>{
 const feeds=Array.from(stats,([id,m])=>({id,connected:sockets.get(id)?.ws.readyState===WebSocket.OPEN,messages:m.messages,prices:m.prices,opens:m.opens,closes:m.closes,lastMessage:m.lastMessage,lastPrice:m.lastPrice,lastError:m.lastError}));
 say('Heartbeat; sockets',sockets.size,'recordings',openFiles.size,JSON.stringify(feeds));
 write({event_type:'feed_health',feeds});
},60000);
async function shutdown(){
 if(stopping)return;
 stopping=true;say('Stopping cleanly');
 clearInterval(discoveryTimer);clearInterval(heartbeatTimer);
 for(const state of sockets.values()){state.ws.removeAllListeners();state.ws.terminate();}
 sockets.clear();
 for(const rec of openFiles.values())closing=closing.then(()=>finalize(rec));
 openFiles.clear();
 await closing;
 say('All recording streams closed');process.exit(0);
}
process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
process.on('uncaughtException',err=>{say('Fatal:',err.stack);shutdown();});
