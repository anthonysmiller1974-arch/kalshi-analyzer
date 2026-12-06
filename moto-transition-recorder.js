#!/usr/bin/env node
// Kalshi BTC15M transition recorder v0.4. READ ONLY.
// Run separately from moto-recorder.js; no orders, credentials, or external exchange feeds.
'use strict';
const fs=require('node:fs'),path=require('node:path'),zlib=require('node:zlib');
const WebSocket=require('ws');
const BASE='https://kalshi-analyzer.anthonysmiller1974.workers.dev';
const OUT=path.join(process.env.HOME||'.','kalshi-transition-recordings');
fs.mkdirSync(OUT,{recursive:true});
const SLOT=900000,EDGE=120000;
const stamp=ms=>new Date(ms).toISOString().replace(/[:.]/g,'-');
const log=(...x)=>console.log(new Date().toISOString(),...x);
let stopping=false,active=null,next=null,lastDiscovery=0,lastTarget=null;
const sockets=new Map(),files=new Map(),seenBRTI=new Map(),stats={brti:0,books:0,trades:0,closes:0};
let finalizing=Promise.resolve();
function slotOf(ms){return Math.floor(ms/SLOT)*SLOT;}
function capture(ms){const t=ms-slotOf(ms);return t<EDGE||t>=SLOT-EDGE;}
function makeFile(slot){
 const final=path.join(OUT,'BTC15M-'+stamp(slot)+'.jsonl.gz');
 const part=final+'.part';
 if(fs.existsSync(final)||fs.existsSync(part)){log('Existing recording; using restart suffix');return makeFileRestart(slot);}
 return newFile(slot,final,part);
}
function makeFileRestart(slot){let i=1,final,part;do{final=path.join(OUT,'BTC15M-'+stamp(slot)+'-restart'+i+'.jsonl.gz');part=final+'.part';i++;}while(fs.existsSync(final)||fs.existsSync(part));return newFile(slot,final,part);}
function newFile(slot,final,part){
 const stream=fs.createWriteStream(part,{flags:'wx'}),gzip=zlib.createGzip({level:1});gzip.pipe(stream);
 const r={slot,final,part,stream,gzip,count:0};files.set(slot,r);
 stream.on('error',e=>log('FILE ERROR',e.message));gzip.on('error',e=>log('GZIP ERROR',e.message));
 log('Recording',path.basename(final));return r;
}
function write(type,data={},ms=Date.now(),force=false){
 if(stopping||(!force&&!capture(ms)))return;
 const slot=slotOf(ms),r=files.get(slot)||makeFile(slot);
 const record={received_epoch_ms:ms,received_at:new Date(ms).toISOString(),event_type:type,...data};
 r.gzip.write(JSON.stringify(record)+'\n');r.count++;
}
function finalize(r){return new Promise(resolve=>{
 let done=false;const finish=()=>{if(done)return;done=true;resolve();};
 r.stream.once('finish',()=>{try{fs.renameSync(r.part,r.final);log('Completed',path.basename(r.final),r.count,'events');}catch(e){log('Finalize error',e.message);}finish();});
 r.stream.once('error',finish);r.gzip.once('error',finish);r.gzip.end();
});}
function tickFiles(){
 const now=Date.now(),slot=slotOf(now);
 // Open files at the beginning of the opening/closing capture periods, even without events.
 if(capture(now)&&!files.has(slot))makeFile(slot);
 for(const [s,r] of files)if(s<slot){files.delete(s);finalizing=finalizing.then(()=>finalize(r));}
}
function marketTarget(m){
 // Do not confuse strike metadata with the official BRTI opening average.
 const fields={floor_strike_dollars:m?.floor_strike_dollars??null,floor_strike:m?.floor_strike??null,
  strike_price:m?.strike_price??null,custom_strike:m?.custom_strike??null};
 return fields;
}
async function discover(){
 const now=Date.now();if(stopping||now-lastDiscovery<10000)return;lastDiscovery=now;
 try{
 const res=await fetch(BASE+'/markets?series_ticker=KXBTC15M&limit=1000',{signal:AbortSignal.timeout(12000)});
 if(!res.ok)throw Error('markets HTTP '+res.status);
 const json=await res.json();
 const markets=(json.markets||[]).filter(m=>m.ticker?.startsWith('KXBTC15M-')&&Number.isFinite(Date.parse(m.close_time))).sort((a,b)=>Date.parse(a.close_time)-Date.parse(b.close_time));
 const m=markets.find(m=>Date.parse(m.close_time)>now&&(!m.open_time||Date.parse(m.open_time)<=now)&&(!m.status||['open','active'].includes(String(m.status).toLowerCase())));
 if(!m)throw Error('No active market');
 if(active?.ticker!==m.ticker){active=m;write('market_selected',{ticker:m.ticker,metadata:m,target_fields:marketTarget(m),target_status:'unverified'},now,true);log('Market',m.ticker);}
 connectMarket(m.ticker);
 const boundary=Date.parse(m.close_time),up=markets.find(x=>Date.parse(x.close_time)===boundary+SLOT);
 if(up&&boundary-now<=300000){next=up;connectMarket(up.ticker);}else next=null;
 for(const [ticker,s] of sockets)if(ticker!==active?.ticker&&ticker!==next?.ticker&&now-s.created>120000){s.ws.close(1000,'Completed market');}
 }catch(e){write('discovery_error',{error:e.message},now,true);log('Discovery error',e.message);}
}
function connectMarket(ticker){
 if(stopping||!ticker||sockets.has(ticker))return;
 const url=BASE.replace(/^http/,'ws')+'/ws/kalshi?ticker='+encodeURIComponent(ticker);
 const ws=new WebSocket(url,{handshakeTimeout:15000});
 const state={ws,created:Date.now(),opened:null,lastMessage:null};sockets.set(ticker,state);
 ws.on('open',()=>{state.opened=Date.now();write('socket_open',{ticker},Date.now(),true);ws.send(JSON.stringify({id:1,cmd:'subscribe',params:{channels:['orderbook_delta','ticker','trade'],market_tickers:[ticker]}}));});
 ws.on('message',buffer=>{const now=Date.now();state.lastMessage=now;let msg;try{msg=JSON.parse(buffer.toString());}catch{return;}
 const type=msg.type||'kalshi_message';if(type==='orderbook_delta')stats.books++;if(type==='trade')stats.trades++;
 // Preserve raw Kalshi message, including original timestamps and sequence numbers.
 write('kalshi_'+type,{ticker,message:msg},now);
 });
 ws.on('error',e=>{write('socket_error',{ticker,error:e.message},Date.now(),true);log('WS error',ticker,e.message);});
 ws.on('close',(code,reason)=>{if(sockets.get(ticker)===state)sockets.delete(ticker);stats.closes++;
 write('socket_close',{ticker,code,reason:reason.toString(),connected_ms:state.opened?Date.now()-state.opened:null,last_message_age_ms:state.lastMessage?Date.now()-state.lastMessage:null},Date.now(),true);
 if(!stopping&&[active?.ticker,next?.ticker].includes(ticker))setTimeout(()=>connectMarket(ticker),1500);
 });
}
let brtiBusy=false,brtiLastSuccess=0,brtiLastError='';
async function pollBRTI(){
 if(stopping||brtiBusy)return;brtiBusy=true;
 try{
 const res=await fetch(BASE+'/brti/current',{signal:AbortSignal.timeout(12000)});
 if(!res.ok)throw Error('BRTI HTTP '+res.status);
 const data=await res.json();if(!data.ok||!Array.isArray(data.records))throw Error('Invalid BRTI response');
 const received=Date.now();let added=0;
 for(const rec of data.records){
 const time=Number(rec.time),value=Number(rec.value);
 if(!Number.isFinite(time)||!Number.isFinite(value)||value<=0)continue;
 // Keep the raw BRTI source timestamp; late arrivals remain explicitly visible.
 if(seenBRTI.get(time)===value)continue;seenBRTI.set(time,value);
 if(capture(time))write('brti_value',{benchmark:'BRTI',source_epoch_ms:time,price_usd:value,fetch_received_epoch_ms:received},time);
 added++;stats.brti++;
 }
 // BRTI values may arrive late; report fetch timing separately from source time.
 if(capture(received))write('brti_poll',{records_returned:data.records.length,new_values:added,first_time:data.first_time,last_time:data.last_time,latency_ms:Date.now()-received},received);
 brtiLastSuccess=Date.now();brtiLastError='';
 const cutoff=Date.now()-600000;for(const key of seenBRTI.keys())if(key<cutoff)seenBRTI.delete(key);
 }catch(e){brtiLastError=e.message;write('brti_error',{error:e.message},Date.now(),true);}
 finally{brtiBusy=false;}
}
tickFiles();discover();pollBRTI();
const timers=[setInterval(tickFiles,250),setInterval(discover,10000),setInterval(pollBRTI,1000),
 setInterval(()=>{log('Health',JSON.stringify({market:active?.ticker,brti_values:stats.brti,book_deltas:stats.books,trades:stats.trades,ws_closes:stats.closes,brti_last_success:brtiLastSuccess?new Date(brtiLastSuccess).toISOString():null,brti_error:brtiLastError}));
 write('health',{...stats,brti_last_success:brtiLastSuccess,brti_error:brtiLastError},Date.now(),true);
 },60000)];
async function stop(){if(stopping)return;stopping=true;timers.forEach(clearInterval);for(const s of sockets.values()){s.ws.removeAllListeners();s.ws.terminate();}sockets.clear();
 for(const r of files.values())finalizing=finalizing.then(()=>finalize(r));files.clear();await finalizing;log('Stopped cleanly');process.exit(0);}
process.on('SIGINT',stop);process.on('SIGTERM',stop);
