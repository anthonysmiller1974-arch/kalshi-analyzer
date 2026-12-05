#!/usr/bin/env node
// Moto G unattended recorder, v0.2 (feed diagnostics). Read-only. Node 20+ and npm package "ws".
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
const openFiles=new Map(); const retries=new Map();
const stats=new Map();
function stat(id){if(!stats.has(id))stats.set(id,{messages:0,prices:0,opens:0,closes:0,lastMessage:null,lastPrice:null,lastError:null});return stats.get(id);}
const iso=()=>new Date().toISOString();
const say=(...v)=>console.log(iso(),...v);
function windowStart(ms){return Math.floor(ms/900000)*900000;}
function segmentFor(ms){ // window ending at rollover; keep 5m before to 2m after
 const slot=windowStart(ms);
 return ms-slot<120000 ? slot : slot+900000;
}
function write(event){
 const ms=Date.now(), target=segmentFor(ms);
 let rec=openFiles.get(target);
 if(!rec){
  const name='kalshi-auto-'+new Date(target).toISOString().replace(/[:.]/g,'-')+'.jsonl.gz';
  const stream=fs.createWriteStream(path.join(OUT,name),{flags:'a'});
  const gzip=zlib.createGzip({level:1});
  gzip.pipe(stream);
  rec={gzip,stream,count:0};openFiles.set(target,rec);
  say('Recording',name);
 }
 rec.gzip.write(JSON.stringify({received_at:iso(),received_epoch_ms:ms,received_mono_ms:Number(process.hrtime.bigint()/1000000n),...event})+'\n');
 rec.count++;
 for(const [key,old] of openFiles)if(key!==target){old.gzip.end();openFiles.delete(key);say('Closed segment',new Date(key).toISOString(),old.count,'events');}
}
function connect(id,url,subscription,marketTicker){
 if(sockets.has(id))return;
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
discover();setInterval(discover,10000);
setInterval(()=>{
 const feeds=Array.from(stats,([id,m])=>({id,connected:sockets.get(id)?.ws.readyState===WebSocket.OPEN,messages:m.messages,prices:m.prices,opens:m.opens,closes:m.closes,lastMessage:m.lastMessage,lastPrice:m.lastPrice,lastError:m.lastError}));
 say('Heartbeat; sockets',sockets.size,'recordings',openFiles.size,JSON.stringify(feeds));
 write({event_type:'feed_health',feeds});
},60000);
function shutdown(){say('Stopping');for(const state of sockets.values())state.ws.terminate();for(const rec of openFiles.values())rec.gzip.end();setTimeout(()=>process.exit(0),1000);}
process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
process.on('uncaughtException',err=>{say('Fatal:',err.stack);process.exit(1);});
