import * as S from '@netcatty/plugin-sdk/semantic';
import { CodeBlock, Spacer, StatusBanner } from './ui/semanticKit';
import {acquireSchemaBusy,type SchemaBusyCallback} from './schemaBusy';
import {SqlPreview} from './SqlPreview';
import React,{useMemo,useEffect,useRef,useState,useSyncExternalStore} from 'react';
import type {PluginKeyValueStore} from '@netcatty/plugin-sdk';
import {createQueryLibraryStorage,QueryLibraryStorageError,type StoredQueryLibrary} from './queryLibraryStorage';
import type {SavedQuery,SavedQueryInput} from './queryLibrary';
export type PersistentQueryStore=ReturnType<typeof createQueryLibraryStorage>;
type State={library:StoredQueryLibrary|null;busy:boolean;notice:string;pendingSave:SavedQueryInput|null;pendingDelete:string|null};
export function persistentQueryController(store:PersistentQueryStore,id:string,isCurrent:()=>boolean,onLoad:(entry:SavedQuery)=>void,onBusyChange?:SchemaBusyCallback){
 let state:State={library:null,busy:false,notice:'',pendingSave:null,pendingDelete:null},disposed=false;const listeners=new Set<()=>void>();
 const current=()=>!disposed&&isCurrent(),emit=(patch:Partial<State>)=>{if(!current())return;state={...state,...patch};listeners.forEach(fn=>fn());};
 async function run(work:()=>Promise<void>){if(!current()||state.busy)return;emit({busy:true,notice:''});let release=()=>{};try{release=acquireSchemaBusy(onBusyChange);if(current())await work();}catch(error){emit({pendingSave:null,pendingDelete:null,notice:error instanceof QueryLibraryStorageError?error.code:'failed'});}finally{emit({busy:false});release();}}
 async function save(input:SavedQueryInput){if(!state.library)return;const revision=state.library.revision;return run(async()=>{emit({pendingSave:null,pendingDelete:null});const library=await store.save(id,input,revision);emit({library,notice:'saved'});});}
 return {getSnapshot:()=>state,subscribe(fn:()=>void){listeners.add(fn);return()=>{listeners.delete(fn);};},
  load(){return run(async()=>{emit({pendingSave:null,pendingDelete:null});const library=await store.load(id);emit({library,notice:'loaded'});});},
  saveCurrent(input:SavedQueryInput){if(!current()||state.busy||!state.library)return Promise.resolve();const copy={name:input.name.trim(),sql:input.sql,parameters:input.parameters,time:input.time};if(state.library.saved.some(e=>e.name===copy.name)){emit({pendingSave:copy,pendingDelete:null,notice:''});return Promise.resolve();}return save(copy);},
  confirmSave(){if(!current()||state.busy||!state.pendingSave)return Promise.resolve();return save({...state.pendingSave});},
  requestDelete(entryId:string){if(!current()||state.busy||!state.library?.saved.some(e=>e.id===entryId))return;emit({pendingSave:null,pendingDelete:entryId,notice:''});},
  confirmDelete(){if(!current()||state.busy||!state.library||!state.pendingDelete)return Promise.resolve();const revision=state.library.revision,entryId=state.pendingDelete;return run(async()=>{emit({pendingDelete:null,pendingSave:null});const library=await store.remove(id,entryId,revision);emit({library,notice:'deleted'});});},
  use(entryId:string){if(!current()||state.busy)return;const entry=state.library?.saved.find(e=>e.id===entryId);if(entry){emit({pendingSave:null,pendingDelete:null});onLoad({...entry});}},
  cancel(){if(!current()||state.busy)return;emit({pendingSave:null,pendingDelete:null});},
  dispose(){disposed=true;state={...state,pendingSave:null,pendingDelete:null};listeners.clear();}
 };
}
export function PersistentQueryLibrary({storage,store,savedConnectionId,handleId,locale,currentQuery,onLoad,onBusyChange,isCurrent}:{storage:PluginKeyValueStore;store?:PersistentQueryStore;savedConnectionId:string;handleId:string;locale?:string;currentQuery?:{sql:string;parameters:string};onLoad:(entry:SavedQuery)=>void;onBusyChange?:SchemaBusyCallback;isCurrent:()=>boolean}){
 const callbacks=useRef({onLoad,onBusyChange,isCurrent});callbacks.current={onLoad,onBusyChange,isCurrent};
 const controller=useMemo(()=>persistentQueryController(store??createQueryLibraryStorage(storage),savedConnectionId,()=>callbacks.current.isCurrent(),e=>callbacks.current.onLoad(e),(b,owner)=>callbacks.current.onBusyChange?.(b,owner)),[storage,store,savedConnectionId,handleId]);
 useEffect(()=>()=>controller.dispose(),[controller]);const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot);const [name,setName]=useState(''),[page,setPage]=useState(0);const pages=Math.max(1,Math.ceil((state.library?.saved.length??0)/6)),currentPage=Math.min(page,pages-1);
 const zh=locale?.toLowerCase().startsWith('zh'),tr=(en:string,cn:string)=>zh?cn:en;
 const messages:Record<string,string>={loaded:tr('Saved SQL loaded; nothing executed.','已读取保存的 SQL，未执行。'),saved:tr('SQL saved for this connection.','SQL 已保存到此连接。'),deleted:tr('Saved SQL permanently deleted.','已永久删除此保存的 SQL。'),stale:tr('Library changed. Reload it before saving or deleting.','SQL 库已变化，请重新读取后保存或删除。'),budget:tr('SQL library size or count limit reached.','SQL 库大小或数量达到限制。'),invalid:tr('Saved library is invalid; it was not overwritten.','保存的 SQL 库无效，未覆盖。'),version:tr('Unsupported saved library version.','不支持此 SQL 库版本。'),input:tr('Check the name, SQL and parameter JSON.','请检查名称、SQL 和参数 JSON。'),missing:tr('This saved entry no longer exists. Reload the library.','此条目已不存在，请重新读取。'),storage:tr('Local storage failed. Check permissions and reload before retrying.','本地存储失败，请检查权限并重新读取后再试。'),failed:tr('Operation failed. No automatic retry was made.','操作失败，未自动重试。')};
 return (
  <S.Stack direction="col" gap={10}>
   <S.Text variant="h3" size="md" weight="semibold">{tr('Saved SQL for this connection','此连接的已存 SQL')}</S.Text>
   <StatusBanner
    tone="warning"
    message={tr('SQL and parameters are stored unencrypted in this plugin. Do not save passwords. Loading never runs SQL.','SQL 和参数以未加密形式保存于此插件。请勿保存密码，载入不会执行 SQL。')}
   />
   <S.Collapsible title={tr('Limits and storage scope','限制与存储范围')}>
    <S.Stack direction="col" gap={4}>
     <S.Text variant="caption" tone="muted" size="xs">
      {tr('30 entries and 96 KiB per library; at most 8 libraries, including historical empty records. Connection removal is blocked while saved SQL remains. Empty revision records are retained, not automatically cleared.','每库最多 30 项、96 KiB；最多 8 个库，包括历史空记录。存在已存 SQL 时禁止删除连接。空修订记录保留，不会自动清除。')}
     </S.Text>
     <S.Text variant="caption" tone="muted" size="xs">
      {tr('History and results are not saved. Loading replaces editor text only.','不保存历史或结果。载入仅替换编辑器文本。')}
     </S.Text>
    </S.Stack>
   </S.Collapsible>
   <S.Stack direction="row" align="center" gap={6} wrap>
    <S.Button variant="secondary" size="xs" disabled={state.busy} onClick={()=>void controller.load()}>
     {tr('Read saved SQL','读取已存 SQL')}
    </S.Button>
    <S.Input
     size="xs"
     placeholder={tr('Persistent SQL name','持久化 SQL 名称')}
     value={name}
     disabled={state.busy}
     layout={{flex:1,minWidth:140}}
     onChange={value=>setName(value.slice(0,128))}
    />
    <S.Button variant="primary" size="xs" disabled={state.busy||!state.library||!name.trim()||!currentQuery} onClick={()=>{if(currentQuery)void controller.saveCurrent({name,...currentQuery,time:Date.now()});}}>
     {tr('Save SQL to this connection','保存 SQL 到此连接')}
    </S.Button>
   </S.Stack>
   <S.Stack direction="col" gap={4}>
    {state.library?.saved.slice(currentPage*6,currentPage*6+6).map(entry=>(
     <S.Stack key={entry.id} direction="row" align="center" gap={6} layout={{px:8,py:6,surface:'subtle',border:'all',radius:'md'}}>
      <S.Text variant="body" size="sm" weight="semibold" truncate layout={{flex:1}}>{entry.name}</S.Text>
      <Spacer />
      <S.Button variant="secondary" size="xs" disabled={state.busy} onClick={()=>controller.use(entry.id)}>
       {tr('Load into editor','载入编辑器')}
      </S.Button>
      <S.Button variant="secondary" size="xs" disabled={state.busy} onClick={()=>controller.requestDelete(entry.id)}>
       {tr('Delete saved SQL…','删除已存 SQL…')}
      </S.Button>
     </S.Stack>
    ))}
   </S.Stack>
   <S.Stack direction="row" align="center" gap={6}>
    <S.Button variant="secondary" size="xs" disabled={state.busy||currentPage===0} onClick={()=>setPage(currentPage-1)}>
     {tr('Previous','上一页')}
    </S.Button>
    <S.Text variant="caption" tone="muted" size="xs">{`${currentPage+1} / ${pages}`}</S.Text>
    <S.Button variant="secondary" size="xs" disabled={state.busy||currentPage+1>=pages} onClick={()=>setPage(currentPage+1)}>
     {tr('Next','下一页')}
    </S.Button>
   </S.Stack>
   {state.pendingSave && (
    <S.Card padding={10} tone="warning">
     <S.Stack direction="col" gap={8}>
      <StatusBanner
       tone="warning"
       message={`${tr('Replace saved SQL with this exact name? The prior saved text will be permanently replaced.','替换同名保存的 SQL？原先保存的文本将永久被替换。')} ${state.pendingSave.name}`}
      />
      <S.ScrollArea axis="y" layout={{maxHeight:160}}>
       <S.Stack direction="col" gap={6}>
        <SqlPreview sql={state.pendingSave.sql} label={tr('SQL to replace','待替换 SQL')} segmentBudget={24}/>
        <CodeBlock code={state.pendingSave.parameters} maxHeight={80}/>
       </S.Stack>
      </S.ScrollArea>
      <S.Stack direction="row" align="center" gap={6}>
       <S.Button variant="primary" size="xs" disabled={state.busy} onClick={()=>void controller.confirmSave()}>
        {tr('Confirm replace saved SQL','确认替换已存 SQL')}
       </S.Button>
       <S.Button variant="secondary" size="xs" disabled={state.busy} onClick={()=>controller.cancel()}>
        {tr('Cancel','取消')}
       </S.Button>
      </S.Stack>
     </S.Stack>
    </S.Card>
   )}
   {state.pendingDelete && (
    <S.Card padding={10} tone="danger">
     <S.Stack direction="col" gap={8}>
      <StatusBanner
       tone="danger"
       message={`${tr('Permanently delete this saved SQL? It cannot be recovered from this library.','永久删除此保存的 SQL？无法从此库恢复。')} ${state.library?.saved.find(e=>e.id===state.pendingDelete)?.name ?? ''}`}
      />
      <S.Stack direction="row" align="center" gap={6}>
       <S.Button variant="destructive" size="xs" disabled={state.busy} onClick={()=>void controller.confirmDelete()}>
        {tr('Confirm permanent deletion','确认永久删除')}
       </S.Button>
       <S.Button variant="secondary" size="xs" disabled={state.busy} onClick={()=>controller.cancel()}>
        {tr('Cancel','取消')}
       </S.Button>
      </S.Stack>
     </S.Stack>
    </S.Card>
   )}
   {messages[state.notice] ? <S.Text variant="caption" tone="muted" size="xs">{messages[state.notice]}</S.Text> : null}
  </S.Stack>
 );
}
