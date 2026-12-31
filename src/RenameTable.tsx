import * as S from '@netcatty/plugin-sdk/semantic';
import { FormField, Spacer } from './ui/semanticKit';
import {acquireSchemaBusy,type SchemaBusyCallback} from './schemaBusy';
import React,{useMemo,useRef,useEffect,useSyncExternalStore} from 'react';
import type {DatabaseSchemaResult} from './databaseTypes';import {RenameTableError,type RenameTableDraft,type RenameTableReview} from './sqliteRenameTable';import {SqlPreview} from './SqlPreview';import {serialPreview} from './schemaPreviewQueue';
export interface RenameTableUiClient {previewRenameTable(request:{handleId:string;draft:RenameTableDraft}):Promise<RenameTableReview>;applyRenameTable(request:{handleId:string;review:RenameTableReview}):Promise<{schema:DatabaseSchemaResult;sql:string;changes:0}>}
type State={draft:RenameTableDraft;review:RenameTableReview|null;busy:'idle'|'preview'|'apply';notice:string;done:boolean};
export function renameTableController(database:RenameTableUiClient,handleId:string,schema:DatabaseSchemaResult,onApplied:(schema:DatabaseSchemaResult)=>void,onBusyChange?:SchemaBusyCallback){
 const tables=schema.tables.filter(t=>t.kind==='table');let state:State={draft:{from:tables[0]?.name??'',to:''},review:null,busy:'idle',notice:'',done:false},disposed=false,epoch=0;const listeners=new Set<()=>void>();
 const emit=(patch:Partial<State>)=>{if(disposed)return;state={...state,...patch};listeners.forEach(fn=>fn());};
 const acquireBusy=()=>acquireSchemaBusy(onBusyChange);
 return {getSnapshot:()=>state,subscribe(fn:()=>void){listeners.add(fn);return()=>{listeners.delete(fn);};},
  edit(patch:Partial<RenameTableDraft>){if(disposed||state.busy!=='idle'||state.done)return;if(patch.from!==undefined&&!tables.some(t=>t.name===patch.from))return;epoch++;emit({draft:{...state.draft,...patch},review:null,notice:''});},
  cancel(){if(disposed||state.busy==='apply')return false;epoch++;emit({review:null,busy:'idle',notice:'cancelled'});return true;},
  async preview(){if(disposed||state.busy!=='idle'||state.done||!state.draft.from||!state.draft.to.trim())return;const draft={...state.draft},operation=++epoch;emit({busy:'preview',review:null,notice:''});let release=()=>{};try{release=acquireBusy();const review=await serialPreview(database,handleId,async()=>{if(disposed||operation!==epoch)return null;return database.previewRenameTable({handleId,draft});});if(disposed||operation!==epoch)return;if(!review||review.handleId!==handleId||JSON.stringify(review.draft)!==JSON.stringify(draft)||!review.token||!review.sql)throw new RenameTableError('review');emit({review:structuredClone(review),notice:'review'});}catch(error){if(operation===epoch)emit({notice:error instanceof RenameTableError?error.code:'failed'});}finally{if(operation===epoch)emit({busy:'idle'});release();}},
  async confirm(){if(disposed||state.busy!=='idle'||state.done||!state.review)return;const review=structuredClone(state.review),operation=++epoch;emit({review:null,busy:'apply',notice:''});let release=()=>{};try{release=acquireBusy();const result=await database.applyRenameTable({handleId,review});if(disposed||operation!==epoch)return;emit({done:true,notice:'done'});try{onApplied(result.schema);}catch{emit({notice:'refresh'});}}catch(error){if(operation===epoch)emit({notice:error instanceof RenameTableError?error.code:'failed'});}finally{if(operation===epoch)emit({busy:'idle'});release();}},
  dispose(){if(state.busy!=='apply')disposed=true;epoch++;state={...state,review:null};listeners.clear();}
 };
}
export function RenameTable({database,handleId,schema,locale,onApplied,onClose,onBusyChange}:{database:RenameTableUiClient;handleId:string;schema:DatabaseSchemaResult;locale?:string;onApplied:(schema:DatabaseSchemaResult)=>void;onClose:()=>void;onBusyChange?:SchemaBusyCallback}){
 const callbacks=useRef({onApplied,onBusyChange});callbacks.current={onApplied,onBusyChange};
 // Successful schema publication must not recreate the controller and erase done.
 const controller=useMemo(()=>renameTableController(database,handleId,schema,s=>callbacks.current.onApplied(s),(b,owner)=>callbacks.current.onBusyChange?.(b,owner)),[database,handleId]);
 useEffect(()=>()=>controller.dispose(),[controller]);const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot);const zh=locale?.toLowerCase().startsWith('zh'),tr=(en:string,cn:string)=>zh?cn:en;
 const messages:Record<string,string>={done:tr('Table renamed. Existing object tabs must be refreshed.','表已重命名，已有对象标签页需刷新。'),refresh:tr('Table renamed, but the view did not refresh. Do not repeat the rename; close this panel and inspect manually.','表已重命名，但视图未刷新；勿重复操作，请关闭面板后手动检查。'),cancelled:tr('Preview cancelled; no rename submitted.','预览已取消，未提交重命名。'),identifier:tr('Use a nonempty, non-system table name of at most 128 characters.','请使用非空、非系统表名，最多 128 字符。'),draft:tr('Select a table and enter its new name.','请选择表并输入新名称。'),table:tr('This table is outside the supported ordinary-table subset.','此表不属于受支持的普通表范围。'),exists:tr('The new name conflicts with an existing object or differs only in letter case.','新名称与现有对象冲突，或仅大小写不同。'),dependency:tr('Conservative dependency checks refused this rename. Indexes, foreign keys, triggers, TEMP objects or dependent views may be unsupported.','保守依赖检查拒绝此重命名；索引、外键、触发器、TEMP 对象或依赖视图可能不受支持。'),budget:tr('The database or metadata exceeds workspace limits.','数据库或元数据超过工作区限制。'),stale:tr('The schema changed. Prepare a new preview.','结构已变化，请重新预览。'),review:tr('Review the exact SQL. Missing, changed or consumed reviews require a new preview.','请审阅精确 SQL；缺失、变化或已使用的审阅需重新预览。'),transaction:tr('Another transaction is active; it was not committed by this action.','已有事务正在进行，本操作没有提交该事务。'),protection:tr('SQLite protection failed; the session may be closed. Do not continue editing it.','SQLite 安全保护失败，会话可能已关闭，请勿继续编辑。'),failed:tr('Rename failed. Inspect the connection and prepare a new review.','重命名失败，请检查连接后重新预览。')};
 return (
  <S.Stack direction="col" gap={10}>
   <S.Stack direction="row" align="center" gap={8}>
    <S.Text variant="h2" size="md" weight="semibold">{tr('Rename table','重命名表')}</S.Text>
    <Spacer />
    <S.Button variant="secondary" size="xs" disabled={state.busy!=='idle'} onClick={()=>{if(controller.cancel())onClose();}}>
     {tr(state.done?'Close':'Cancel',state.done?'关闭':'取消')}
    </S.Button>
   </S.Stack>
   <S.Text variant="caption" tone="muted" size="xs">
    {tr('Ordinary SQLite tables only. No general dependency rewriting. Unsupported cases refuse or roll back; rows are not intentionally changed.','仅普通 SQLite 表，不提供通用依赖重写。不支持的情况会拒绝或回滚，不主动修改数据行。')}
   </S.Text>
   {!state.done && (
    <S.Stack direction="col" gap={10}>
     <S.Stack direction="row" align="end" gap={8} wrap>
      <FormField label={tr('Table','表')} flex={1}>
       <S.Select size="sm" disabled={state.busy!=='idle'} value={state.draft.from} options={schema.tables.filter(t=>t.kind==='table').map(t=>({value:t.name,label:t.name}))} onChange={value=>controller.edit({from:value})}/>
      </FormField>
      <FormField label={tr('New name','新名称')} flex={1}>
       <S.Input size="sm" value={state.draft.to} disabled={state.busy!=='idle'} onChange={value=>controller.edit({to:value.slice(0,128)})}/>
      </FormField>
     </S.Stack>
     {state.review && <SqlPreview label={tr('Reviewed table rename SQL','待确认的表重命名 SQL')} sql={state.review.sql} segmentBudget={24}/>}
     <S.Stack direction="row" align="center" gap={6}>
      <S.Button variant="secondary" size="xs" disabled={state.busy!=='idle'||!state.draft.to.trim()} onClick={()=>void controller.preview()}>
       {tr('Preview table rename','预览表重命名')}
      </S.Button>
      <S.Button variant="primary" size="xs" disabled={state.busy!=='idle'||!state.review} onClick={()=>void controller.confirm()}>
       {tr('Confirm table rename','确认表重命名')}
      </S.Button>
     </S.Stack>
    </S.Stack>
   )}
   {messages[state.notice] ? <S.Text variant="caption" tone="muted" size="xs">{messages[state.notice]}</S.Text> : null}
  </S.Stack>
 );
}
