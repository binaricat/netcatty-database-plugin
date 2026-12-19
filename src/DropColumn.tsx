import * as S from '@netcatty/plugin-sdk/semantic';
import { FormField, StatusBanner } from './ui/semanticKit';
import {acquireSchemaBusy,type SchemaBusyCallback} from './schemaBusy';
import React,{useEffect,useMemo,useRef,useSyncExternalStore} from 'react';
import type {DatabaseSchemaResult} from './databaseTypes';import {DropColumnError,type DropColumnDraft,type DropColumnReview} from './sqliteDropColumn';import {SqlPreview} from './SqlPreview';import {serialPreview} from './schemaPreviewQueue';
export interface DropColumnUiClient {cancelDropColumnReview?(request:{handleId:string;token:string}):Promise<null>;previewDropColumn(request:{handleId:string;draft:DropColumnDraft}):Promise<DropColumnReview>;applyDropColumn(request:{handleId:string;review:DropColumnReview}):Promise<{schema:DatabaseSchemaResult;sql:string;changes:0}>}
type State={draft:DropColumnDraft;review:DropColumnReview|null;busy:'idle'|'preview'|'apply';done:boolean;notice:string};
export function dropColumnController(database:DropColumnUiClient,handleId:string,schema:DatabaseSchemaResult,onApplied:(schema:DatabaseSchemaResult)=>void,onBusyChange?:SchemaBusyCallback){
 const tables=structuredClone(schema.tables.filter(t=>t.kind==='table'&&t.columns.length>1&&t.columns.some(c=>!c.primaryKey)));const first=tables[0];let state:State={draft:{table:first?.name??'',column:first?.columns.find(c=>!c.primaryKey)?.name??''},review:null,busy:'idle',done:false,notice:''},disposed=false,epoch=0;const listeners=new Set<()=>void>();const emit=(patch:Partial<State>)=>{if(!disposed){state={...state,...patch};listeners.forEach(fn=>fn());}};
 const acquireBusy=()=>acquireSchemaBusy(onBusyChange);
 const cleanup=async(token:string)=>{try{await database.cancelDropColumnReview?.({handleId,token});}catch{/* Adapter lifetime cleanup remains the final safety net. */}};
 const discard=()=>{const review=state.review;if(review){void serialPreview(database,handleId,()=>cleanup(review.token));}};
 return {tables,getSnapshot:()=>state,subscribe(fn:()=>void){listeners.add(fn);return()=>{listeners.delete(fn);};},
 edit(patch:Partial<DropColumnDraft>){if(disposed||state.busy!=='idle'||state.done)return;const table=tables.find(t=>t.name===(patch.table??state.draft.table));if(!table)return;const column=patch.column??(patch.table!==undefined?table.columns.find(c=>!c.primaryKey)?.name:state.draft.column);if(!column||!table.columns.some(c=>c.name===column&&!c.primaryKey))return;discard();epoch++;emit({draft:{table:table.name,column},review:null,notice:''});},
 cancel(){if(disposed||state.busy==='apply')return false;discard();epoch++;emit({review:null,busy:'idle',notice:''});return true;},
 async preview(){if(disposed||state.busy!=='idle'||state.done||!state.draft.table||!state.draft.column)return;discard();const op=++epoch,draft={...state.draft};emit({busy:'preview',review:null,notice:''});let release=()=>{};try{release=acquireBusy();const review=await serialPreview(database,handleId,async()=>{if(disposed||op!==epoch)return null;const result=await database.previewDropColumn({handleId,draft});if(disposed||op!==epoch){if(result.token)await cleanup(result.token);return null;}return result;});if(disposed||op!==epoch)return;if(!review||review.handleId!==handleId||JSON.stringify(review.draft)!==JSON.stringify(draft)||typeof review.token!=='string'||!review.token||typeof review.sql!=='string'||!review.sql||review.sql.length>8192||review.warning!=='permanently-deletes-column-values'||!Number.isSafeInteger(review.affectedRows)||review.affectedRows<0){if(review&&typeof review.token==='string'&&review.token)await cleanup(review.token);throw new DropColumnError('review');}emit({review:structuredClone(review),notice:'review'});}catch(error){if(op===epoch)emit({notice:error instanceof DropColumnError?error.code:'failed'});}finally{if(op===epoch)emit({busy:'idle'});release();}},
 async confirm(){if(disposed||state.busy!=='idle'||state.done||!state.review)return;const op=++epoch,review=structuredClone(state.review);emit({busy:'apply',review:null,notice:''});let release=()=>{};try{release=acquireBusy();const result=await database.applyDropColumn({handleId,review});if(disposed||op!==epoch)return;emit({done:true,notice:'done'});try{onApplied(result.schema);}catch{emit({notice:'refresh'});}}catch(error){if(op===epoch)emit({notice:error instanceof DropColumnError?error.code:'failed'});}finally{if(op===epoch)emit({busy:'idle'});release();}},
 dispose(){if(state.busy!=='apply'){discard();}disposed=true;epoch++;state={...state,review:null};listeners.clear();}
 };
}
export function DropColumn({database,handleId,schema,locale='en',onApplied,onClose,onBusyChange}:{database:DropColumnUiClient;handleId:string;schema:DatabaseSchemaResult;locale?:string;onApplied:(schema:DatabaseSchemaResult)=>void;onClose:()=>void;onBusyChange?:SchemaBusyCallback}){
 const refs=useRef({onApplied,onBusyChange});refs.current={onApplied,onBusyChange};const controller=useMemo(()=>dropColumnController(database,handleId,schema,s=>refs.current.onApplied(s),(v,owner)=>refs.current.onBusyChange?.(v,owner)),[database,handleId]);useEffect(()=>()=>controller.dispose(),[controller]);const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot),locked=state.busy!=='idle',zh=locale.toLowerCase().startsWith('zh'),tr=(en:string,cn:string)=>zh?cn:en;
 const notices:Record<string,string>={done:tr('Column removed. Schema refreshed; no additional user query executed.','列已删除，结构已刷新，未执行其他用户查询。'),refresh:tr('Column removed, but view refresh failed. Inspect the database; do not repeat.','列已删除，但界面刷新失败。请检查数据库，不要重复执行。'),dependency:tr('Dependencies or unsupported constraints prevent this conservative removal. Nothing committed.','依赖或不支持的约束阻止了保守删除，未提交修改。'),table:tr('The table structure is not supported or authoritative metadata is incomplete.','该表结构不受支持，或权威元数据不完整。'),column:tr('Choose an existing non-primary-key column; the table must retain a column.','请选择现有非主键列，表必须保留至少一列。'),stale:tr('Schema or data changed. Reload and obtain a new review.','结构或数据已变化，请重新加载并审阅。'),review:tr('Review the exact SQL and irreversible loss before confirming. Invalid or consumed reviews require a new preview.','确认前请核对精确 SQL 及不可恢复损失；无效或已使用的审阅需重新预览。'),budget:tr('The operation exceeds bounded workspace limits.','操作超出工作区预算。'),protection:tr('Database protection failed. Check the connection before retrying.','数据库保护失败，重试前请检查连接。'),transaction:tr('The transaction could not be completed safely. Inspect the database before retrying.','事务无法安全完成，重试前请检查数据库。'),failed:tr('Could not confirm the outcome. Inspect the database before retrying.','无法确认结果，重试前请检查数据库。')};notices.draft=notices.column;notices.identifier=notices.column;
 const selected=controller.tables.find(t=>t.name===state.draft.table);
 return (
  <S.Stack direction="col" gap={10}>
   <S.Stack direction="col" gap={2}>
    <S.Text variant="h2" size="md" weight="semibold">{tr('Remove column','删除列')}</S.Text>
    <S.Text variant="caption" tone="muted" size="xs">{tr('Permanently removes one column and every value stored in it. Primary keys cannot be selected.','永久删除一列及其中保存的全部值，主键不可选。')}</S.Text>
   </S.Stack>
   {!state.done ? (
    <S.Stack direction="col" gap={10}>
     <S.Stack direction="row" align="end" gap={8} wrap>
      <FormField label={tr('Table','表')} flex={1}>
       <S.Select size="sm" value={state.draft.table} disabled={locked||!controller.tables.length} options={controller.tables.map(t=>({value:t.name,label:t.name}))} onChange={value=>controller.edit({table:value})}/>
      </FormField>
      <FormField label={tr('Column','列')} flex={1}>
       <S.Select
        size="sm"
        value={state.draft.column}
        disabled={locked||!selected}
        options={(selected?.columns??[]).map(c=>({value:c.name,label:`${c.name}${c.primaryKey?' · PK':''}`,disabled:c.primaryKey}))}
        onChange={value=>controller.edit({column:value})}
       />
      </FormField>
     </S.Stack>
     {!controller.tables.length ? (
      <S.Text variant="caption" tone="muted" size="sm">{tr('No removable columns in this schema.','当前结构没有可删除的列。')}</S.Text>
     ) : null}
     {state.review ? (
      <S.Card padding={10} tone="danger">
       <S.Stack direction="col" gap={8}>
        <StatusBanner
         tone="danger"
         message={tr(`Permanently delete column “${state.review.draft.column}” and its values in all ${state.review.affectedRows} rows? This cannot be undone here.`,`永久删除“${state.review.draft.column}”列及全部 ${state.review.affectedRows} 行中的该列值？此处无法撤销。`)}
        />
        <SqlPreview sql={state.review.sql} label={tr('Reviewed DROP COLUMN SQL','待确认的 DROP COLUMN SQL')}/>
       </S.Stack>
      </S.Card>
     ) : null}
    </S.Stack>
   ) : null}
   {notices[state.notice] ? <S.Text variant="caption" tone="muted" size="xs">{notices[state.notice]}</S.Text> : null}
   <S.Stack direction="row" align="center" justify="end" gap={6}>
    <S.Button variant="secondary" size="xs" disabled={state.busy==='apply'} onClick={()=>{if(controller.cancel())onClose();}}>
     {tr(state.done?'Close':'Cancel',state.done?'关闭':'取消')}
    </S.Button>
    {!state.done ? (
     <>
      <S.Button variant="secondary" size="xs" disabled={locked||!state.draft.column} onClick={()=>void controller.preview()}>
       {tr('Preview DROP COLUMN','预览 DROP COLUMN')}
      </S.Button>
      <S.Button variant="destructive" size="xs" disabled={locked||!state.review} onClick={()=>void controller.confirm()}>
       {tr('Confirm permanent column deletion','确认永久删除列')}
      </S.Button>
     </>
    ) : null}
   </S.Stack>
  </S.Stack>
 );
}
