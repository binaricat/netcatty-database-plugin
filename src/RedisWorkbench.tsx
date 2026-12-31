import * as S from '@netcatty/plugin-sdk/semantic';
import { FormField, Spacer, StatusBanner } from './ui/semanticKit';
import {redisTranslator} from './redisI18n';
import React,{useEffect,useMemo,useState} from 'react';
import type {PluginContext} from '@netcatty/plugin-sdk';
import type {RedisHostSelection} from './redisEndpointPlan';
import type {RedisBinary} from './redisBrowser';
import {useRedisWorkbench,type RedisValuePage} from './useRedisWorkbench';
export function redisDisplay(value:RedisBinary):string {return value.utf8!==null?value.utf8.replaceAll('\0','\\0'):`hex:${value.hex}`;}
export function redisPageText(page:RedisValuePage|null,tr:(message:string)=>string=message=>message):string {
 if(!page)return '';if(page.kind==='none')return tr('Key no longer exists.');
 if(page.kind==='string')return page.value===null?tr('Key disappeared during read.'):redisDisplay(page.value);
 if(page.kind==='list'||page.kind==='set')return page.values.map((value,index)=>`${page.kind==='list'?page.offset+index:index}: ${redisDisplay(value)}`).join('\n');
 if(page.kind==='hash')return page.entries.map(item=>`${redisDisplay(item.field)} = ${redisDisplay(item.value)}`).join('\n');
 return page.entries.map(item=>`${redisDisplay(item.member)} · ${item.score}`).join('\n');
}
/** Display fragments only; never mutate or silently truncate the source value. */
export function redisTextParts(text:string){const parts:string[]=[];for(let start=0;start<text.length;){let end=Math.min(start+4000,text.length);if(end<text.length&&/[\uD800-\uDBFF]/.test(text[end-1]))end--;parts.push(text.slice(start,end));start=end;}return parts.length?parts:[''];}
export function RedisWorkbench({context,declaredEndpoints,selectedHost}:{context:PluginContext;declaredEndpoints:readonly string[];selectedHost?:RedisHostSelection}){
 const tr=redisTranslator(context.environment.locale);
 const vm=useRedisWorkbench(context,declaredEndpoints,selectedHost);
 const sshHostMode=Boolean(selectedHost&&selectedHost.metadata.protocol==='ssh'&&vm.hostStreamsEnabled);
 const [endpoint,setEndpoint]=useState(sshHostMode?'tcp://127.0.0.1:6379':''),[username,setUsername]=useState(''),[password,setPassword]=useState(''),[part,setPart]=useState(0),[infoPart,setInfoPart]=useState(0),[keyPage,setKeyPage]=useState(0),[valueRows,setValueRows]=useState(0);
 useEffect(()=>{setEndpoint(sshHostMode?'tcp://127.0.0.1:6379':'');setUsername('');setPassword('');},[JSON.stringify(declaredEndpoints),selectedHost,sshHostMode]);
 const rowCount=vm.page&&(vm.page.kind==='list'||vm.page.kind==='set')?vm.page.values.length:vm.page&&(vm.page.kind==='hash'||vm.page.kind==='zset')?vm.page.entries.length:1;
 const rowPage=Math.min(valueRows,Math.max(0,Math.ceil(rowCount/20)-1));
 const text=useMemo(()=>{const page=vm.page;if(!page)return '';const start=rowPage*20;if(page.kind==='list'||page.kind==='set')return redisPageText({...page,...(page.kind==='list'?{offset:page.offset+start}:{}),values:page.values.slice(start,start+20)});if(page.kind==='hash'||page.kind==='zset')return redisPageText({...page,entries:page.entries.slice(start,start+20)} as RedisValuePage);return redisPageText(page,tr);},[vm.page,rowPage]),parts=useMemo(()=>redisTextParts(text),[text]);const current=Math.min(part,parts.length-1);
 const keyPages=Math.max(1,Math.ceil((vm.scan?.keys.length??0)/20)),keyCurrent=Math.min(keyPage,keyPages-1);
 const infoText=vm.info?Object.entries(vm.info.fields).map(([key,value])=>`${key}: ${value}`).join('\n').replaceAll('\0','\\0'):tr("Request server info after connecting.");const infoParts=redisTextParts(infoText),infoCurrent=Math.min(infoPart,infoParts.length-1);
 const connected=vm.status==='connected';
 const more=vm.page&&(vm.page.kind==='list'?vm.page.nextOffset!==null:(vm.page.kind==='hash'||vm.page.kind==='set'||vm.page.kind==='zset')&&!vm.page.done);
 const connect=()=>{const authentication=password?{...(username?{username}:{}),password}:undefined;setPassword('');setUsername('');if(sshHostMode)void vm.controller.connectViaHost(endpoint,authentication);else void vm.controller.connect(endpoint,authentication);};
 const iconSrc=`asset:assets/icons/redis-${context.environment.theme==='dark'?'dark':'light'}.png`;
 if(!sshHostMode&&!declaredEndpoints.length){
  return (
   <S.Stack direction="col" gap={10}>
    <S.Stack direction="row" align="center" gap={8}>
     <S.Image src={iconSrc} width={32} height={32} alt=""/>
     <S.Text variant="h2" size="md" weight="semibold">Redis</S.Text>
     <S.Badge tone="muted" variant="soft" size="xs">{tr("Not connected")}</S.Badge>
    </S.Stack>
    {selectedHost && <S.Text variant="body" size="sm">{`${tr("Host context:")} ${selectedHost.metadata.label.slice(0,128)}`}</S.Text>}
    <S.Text variant="h3" size="sm" weight="semibold">{tr("Configure a Redis TLS endpoint")}</S.Text>
    <S.Text variant="body" size="sm">{tr("No Redis TLS endpoint is declared in this package. An authorized exact endpoint must be included before connecting.")}</S.Text>
    <S.Text variant="caption" tone="muted" size="xs">{tr("No database connection or discovery has been performed. A Netcatty host selection does not grant network permission or create a tunnel.")}</S.Text>
   </S.Stack>
  );
 }
 if(!sshHostMode&&!context.enabledFeatures.has('network.byte-streams')){
  return (
   <S.Stack direction="col" gap={10}>
    <S.Stack direction="row" align="center" gap={8}>
     <S.Image src={iconSrc} width={32} height={32} alt=""/>
     <S.Text variant="h2" size="md" weight="semibold">Redis</S.Text>
     <S.Badge tone="muted" variant="soft" size="xs">{tr("Not connected")}</S.Badge>
    </S.Stack>
    <StatusBanner tone="warning" message={tr("This host has not enabled the network.byte-streams feature required for Redis TLS. No connection was attempted.")}/>
   </S.Stack>
  );
 }
 return (
  <S.Stack direction="col" gap={10}>
   <S.Stack direction="row" align="center" gap={8} wrap>
    <S.Image src={iconSrc} width={32} height={32} alt=""/>
    <S.Text variant="h2" size="md" weight="semibold">Redis</S.Text>
    <S.Badge tone={connected?'success':'muted'} variant="soft" size="xs">
     {vm.status==='connected'?tr(vm.mode==='ssh-host'?"Connected · SSH stream / read only":"Connected · TLS / read only"):vm.status==='connecting'?tr("Connecting…"):vm.status==='closed'?tr("Connection closed"):tr("Not connected")}
    </S.Badge>
    <Spacer />
    <S.Button variant="secondary" size="xs" disabled={vm.status==='disconnected'} onClick={()=>vm.controller.disconnect()}>
     {vm.status==='connecting'?tr("Cancel connection"):tr("Disconnect")}
    </S.Button>
   </S.Stack>
   <S.Text variant="caption" tone="muted" size="xs">
    {tr(sshHostMode?"Connects through the selected Netcatty SSH host using bounded host byte streams. Netcatty asks you to confirm each destination; SSH credentials stay in Netcatty.":"Direct TLS database connection. A selected Netcatty host is context only, not a tunnel or database discovery.")}
   </S.Text>
   {selectedHost && <S.Text variant="body" size="sm">{`${tr("Host context:")} ${selectedHost.metadata.label.slice(0,128)}`}</S.Text>}
   <S.Stack direction="row" align="end" gap={8} wrap>
    {sshHostMode ? (
     <FormField label={tr("Destination on SSH host")} flex={1}>
      <S.Input size="sm" placeholder="tcp://127.0.0.1:6379" value={endpoint} disabled={connected||vm.busy} onChange={value=>setEndpoint(value.slice(0,512))}/>
     </FormField>
    ) : (
     <FormField label={tr("Declared TLS endpoint")} flex={1}>
      <S.Select
       size="sm"
       value={endpoint}
       disabled={connected||vm.busy}
       options={[{value:'',label:tr("Select endpoint")},...declaredEndpoints.slice(0,256).map(value=>({value,label:value}))]}
       onChange={value=>setEndpoint(value)}
      />
     </FormField>
    )}
    <FormField label={tr("ACL username (optional)")} width={160}>
     <S.Input size="sm" value={username} disabled={connected||vm.busy} onChange={value=>setUsername(value.slice(0,128))}/>
    </FormField>
    <FormField label={tr("Password (optional)")} width={160}>
     <S.Input size="sm" type="password" value={password} disabled={connected||vm.busy} onChange={value=>setPassword(value.slice(0,1024))}/>
    </FormField>
    <S.Button variant="primary" size="sm" disabled={connected||vm.busy||!endpoint.trim()||(!sshHostMode&&!declaredEndpoints.includes(endpoint))||Boolean(username&&!password)} onClick={connect}>
     {tr(sshHostMode?"Connect Redis via SSH":"Connect Redis")}
    </S.Button>
   </S.Stack>
   <S.Text variant="caption" tone="muted" size="xs">
    {tr("Credentials are used for this connection only and are not saved. No endpoint is contacted until Connect Redis is clicked.")}
   </S.Text>
   {vm.error ? (
    <StatusBanner
     tone="danger"
     message={vm.error==='page-limit'?tr("The server returned an oversized scan page. The last successful page and cursor are unchanged; no keys were silently skipped."):tr('Redis operation: {code}. No automatic retry.',{code:vm.error})}
    />
   ) : null}
   <S.Stack direction="row" align="center" gap={6} wrap>
    <S.Button variant="secondary" size="xs" disabled={!connected||vm.busy} onClick={()=>void vm.controller.serverInfo()}>
     {tr("Server info")}
    </S.Button>
    <S.Button variant="secondary" size="xs" disabled={!connected||vm.busy} onClick={()=>{setPart(0);setKeyPage(0);setValueRows(0);void vm.controller.scan();}}>
     {tr("Scan keys")}
    </S.Button>
    <S.Button variant="secondary" size="xs" disabled={!connected||vm.busy||!vm.scan||vm.scan.done} onClick={()=>{setPart(0);setKeyPage(0);setValueRows(0);void vm.controller.scan(true);}}>
     {tr("Next key page")}
    </S.Button>
    {vm.scan && (
     <S.Text variant="caption" tone="muted" size="xs">
      {tr('{count} keys · cursor {cursor}',{count:vm.scan.keys.length,cursor:vm.scan.nextCursor})}
     </S.Text>
    )}
   </S.Stack>
   <S.Collapsible title={tr("Server information")}>
    <S.Stack direction="col" gap={6}>
     <S.Textarea rows={5} readOnly value={infoParts[infoCurrent]}/>
     <S.Stack direction="row" align="center" gap={6}>
      <S.Button variant="secondary" size="xs" disabled={infoCurrent===0} onClick={()=>setInfoPart(infoCurrent-1)}>{tr("Previous fragment")}</S.Button>
      <S.Text variant="caption" tone="muted" size="xs">{tr('Fragment {page} / {pages}',{page:infoCurrent+1,pages:infoParts.length})}</S.Text>
      <S.Button variant="secondary" size="xs" disabled={infoCurrent+1===infoParts.length} onClick={()=>setInfoPart(infoCurrent+1)}>{tr("Next fragment")}</S.Button>
     </S.Stack>
    </S.Stack>
   </S.Collapsible>
   <S.Text variant="caption" tone="muted" size="xs">
    {tr("Key labels show the first 100 characters; selection retains exact bytes. SCAN is not a snapshot: keys may repeat or disappear. COUNT is a hint; oversized pages are rejected without advancing. Host streams expire after at most 120 seconds; reconnect explicitly.")}
   </S.Text>
   <S.Grid columns={2} gap={10}>
    <S.Card padding={8}>
     <S.Stack direction="col" gap={6}>
      <S.Text variant="body" size="sm" weight="semibold">{tr("Redis keys")}</S.Text>
      <S.Stack direction="col" gap={4}>
       {vm.scan?.keys.slice(keyCurrent*20,keyCurrent*20+20).map((key,index)=>(
        <S.Button key={`${vm.scan!.cursor}:${index}`} variant="secondary" size="xs" disabled={vm.busy||!connected} onClick={()=>{setPart(0);setValueRows(0);void vm.controller.select(key);}}>
         {redisDisplay(key).slice(0,100)||tr("(empty key)")}
        </S.Button>
       ))}
      </S.Stack>
      <S.Stack direction="row" align="center" gap={6}>
       <S.Button variant="secondary" size="xs" disabled={keyCurrent===0} onClick={()=>setKeyPage(keyCurrent-1)}>{tr("Previous keys")}</S.Button>
       <S.Text variant="caption" tone="muted" size="xs">{`${keyCurrent+1} / ${keyPages}`}</S.Text>
       <S.Button variant="secondary" size="xs" disabled={keyCurrent+1===keyPages} onClick={()=>setKeyPage(keyCurrent+1)}>{tr("More keys in this page")}</S.Button>
      </S.Stack>
     </S.Stack>
    </S.Card>
    <S.Card padding={8}>
     <S.Stack direction="col" gap={6}>
      <S.Stack direction="row" align="center" gap={6} wrap>
       <S.Text variant="body" size="sm" weight="semibold">
        {vm.page?`${vm.page.metadata.type} · TTL ${vm.page.metadata.ttl}s · PTTL ${vm.page.metadata.pttl}ms`:tr("Select a key")}
       </S.Text>
       <Spacer />
       <S.Button variant="secondary" size="xs" disabled={!connected||vm.busy||!more} onClick={()=>{setPart(0);setValueRows(0);void vm.controller.nextValue();}}>
        {tr("Next value page")}
       </S.Button>
      </S.Stack>
      <S.Stack direction="row" align="center" gap={6} wrap>
       <S.Button variant="secondary" size="xs" disabled={rowPage===0} onClick={()=>{setValueRows(rowPage-1);setPart(0);}}>{tr("Previous entries")}</S.Button>
       <S.Text variant="caption" tone="muted" size="xs">{tr('Entries {start}–{end} / {count}',{start:rowCount?rowPage*20+1:0,end:Math.min((rowPage+1)*20,rowCount),count:rowCount})}</S.Text>
       <S.Button variant="secondary" size="xs" disabled={(rowPage+1)*20>=rowCount} onClick={()=>{setValueRows(rowPage+1);setPart(0);}}>{tr("More entries in this page")}</S.Button>
      </S.Stack>
      <S.Text variant="caption" tone="muted" size="xs">
       Binary data uses hex; NUL is displayed as \0. Display fragments are not complete exports. TTL -1 means no expiry; -2 means missing.
      </S.Text>
      <S.Textarea rows={8} readOnly value={parts[current]}/>
      <S.Stack direction="row" align="center" gap={6}>
       <S.Button variant="secondary" size="xs" disabled={current===0} onClick={()=>setPart(current-1)}>{tr("Previous fragment")}</S.Button>
       <S.Text variant="caption" tone="muted" size="xs">{tr('Fragment {page} / {pages}',{page:current+1,pages:parts.length})}</S.Text>
       <S.Button variant="secondary" size="xs" disabled={current+1===parts.length} onClick={()=>setPart(current+1)}>{tr("Next fragment")}</S.Button>
      </S.Stack>
     </S.Stack>
    </S.Card>
   </S.Grid>
  </S.Stack>
 );
}
