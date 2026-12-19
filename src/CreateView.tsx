import * as S from '@netcatty/plugin-sdk/semantic';
import { FormField } from './ui/semanticKit';
import {acquireSchemaBusy,type SchemaBusyCallback} from './schemaBusy';
import React,{useEffect,useMemo,useRef,useSyncExternalStore} from 'react';
import type {DatabaseSchemaResult} from './databaseTypes';import {CreateViewError,type CreateViewDraft,type CreateViewReview} from './sqliteCreateView';import {SqlPreview} from './SqlPreview';import {serialPreview} from './schemaPreviewQueue';
export interface CreateViewUiClient {previewCreateView(request:{handleId:string;draft:CreateViewDraft}):Promise<CreateViewReview>;applyCreateView(request:{handleId:string;review:CreateViewReview}):Promise<{schema:DatabaseSchemaResult;sql:string;changes:0}>;cancelCreateView?(request:{handleId:string;token:string}):Promise<null>}
type State={draft:CreateViewDraft;review:CreateViewReview|null;busy:'idle'|'preview'|'apply';done:boolean;notice:string};
export function createViewController(database:CreateViewUiClient,handleId:string,schema:DatabaseSchemaResult,onApplied:(schema:DatabaseSchemaResult)=>void,onBusyChange?:SchemaBusyCallback){
 const tables=structuredClone(schema.tables.filter(t=>t.kind==='table'&&t.columns.length>0&&t.columns.length<=64)),first=tables[0];let state:State={draft:{name:'',sourceTable:first?.name??'',columns:first?.columns.map(c=>c.name)??[]},review:null,busy:'idle',done:false,notice:''},disposed=false,epoch=0;const listeners=new Set<()=>void>();const emit=(patch:Partial<State>)=>{if(!disposed){state={...state,...patch};listeners.forEach(fn=>fn());}};
 const acquireBusy=()=>acquireSchemaBusy(onBusyChange);
 const cleanup=async(token:string)=>{try{await database.cancelCreateView?.({handleId,token});}catch{/* Adapter lifetime cleanup remains the final safety net. */}};const discard=()=>{const review=state.review;if(review)void serialPreview(database,handleId,()=>cleanup(review.token));};
 return {tables,getSnapshot:()=>state,subscribe(fn:()=>void){listeners.add(fn);return()=>{listeners.delete(fn);};},
 name(value:string){if(disposed||state.busy!=='idle'||state.done)return;discard();epoch++;emit({draft:{...state.draft,name:value.slice(0,128)},review:null,notice:''});},
 source(value:string){if(disposed||state.busy!=='idle'||state.done)return;const table=tables.find(t=>t.name===value);if(!table)return;discard();epoch++;emit({draft:{...state.draft,sourceTable:value,columns:table.columns.map(c=>c.name)},review:null,notice:''});},
 toggle(column:string){if(disposed||state.busy!=='idle'||state.done)return;const table=tables.find(t=>t.name===state.draft.sourceTable);if(!table?.columns.some(c=>c.name===column))return;const chosen=new Set(state.draft.columns);if(chosen.has(column))chosen.delete(column);else chosen.add(column);discard();epoch++;emit({draft:{...state.draft,columns:table.columns.filter(c=>chosen.has(c.name)).map(c=>c.name)},review:null,notice:''});},
 cancel(){if(disposed||state.busy==='apply')return false;discard();epoch++;emit({review:null,busy:'idle',notice:''});return true;},
 async preview(){if(disposed||state.busy!=='idle'||state.done)return;if(!state.draft.name.trim()||!state.draft.sourceTable||!state.draft.columns.length||state.draft.columns.length>32){emit({notice:'draft'});return;}discard();const op=++epoch,draft=structuredClone(state.draft);emit({busy:'preview',review:null,notice:''});let release=()=>{};try{release=acquireBusy();const review=await serialPreview(database,handleId,async()=>{if(disposed||op!==epoch)return null;const result=await database.previewCreateView({handleId,draft});if(disposed||op!==epoch){if(result.token)await cleanup(result.token);return null;}return result;});if(disposed||op!==epoch)return;if(!review||review.handleId!==handleId||JSON.stringify(review.draft)!==JSON.stringify(draft)||typeof review.token!=='string'||!review.token||typeof review.sql!=='string'||!review.sql||review.sql.length>8192){if(review&&typeof review.token==='string'&&review.token)await cleanup(review.token);throw new CreateViewError('review');}emit({review:structuredClone(review),notice:'ready'});}catch(error){if(op===epoch)emit({notice:error instanceof CreateViewError?error.code:'failed'});}finally{if(op===epoch)emit({busy:'idle'});release();}},
 async confirm(){if(disposed||state.busy!=='idle'||state.done||!state.review)return;const op=++epoch,review=structuredClone(state.review);emit({busy:'apply',review:null,notice:''});let release=()=>{};try{release=acquireBusy();const result=await database.applyCreateView({handleId,review});if(disposed||op!==epoch)return;emit({done:true,notice:'done'});try{onApplied(result.schema);}catch{emit({notice:'refresh'});}}catch(error){if(op===epoch)emit({notice:error instanceof CreateViewError?error.code:'failed'});}finally{if(op===epoch)emit({busy:'idle'});release();}},
 dispose(){if(state.busy!=='apply'){discard();}disposed=true;epoch++;state={...state,review:null};listeners.clear();}
 };
}
export function CreateView({database,handleId,schema,locale='en',onApplied,onClose,onBusyChange}:{database:CreateViewUiClient;handleId:string;schema:DatabaseSchemaResult;locale?:string;onApplied:(schema:DatabaseSchemaResult)=>void;onClose:()=>void;onBusyChange?:SchemaBusyCallback}){
 const refs=useRef({onApplied,onBusyChange});refs.current={onApplied,onBusyChange};const controller=useMemo(()=>createViewController(database,handleId,schema,s=>refs.current.onApplied(s),(v,owner)=>refs.current.onBusyChange?.(v,owner)),[database,handleId]);useEffect(()=>()=>controller.dispose(),[controller]);const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot),locked=state.busy!=='idle',zh=locale.toLowerCase().startsWith('zh'),tr=(en:string,cn:string)=>zh?cn:en;
 const notices:Record<string,string>={draft:tr('Enter a view name and choose 1–32 columns.','请输入视图名称并选择 1–32 列。'),identifier:tr('Use a valid object name, at most 128 characters; reserved SQLite names are not allowed.','名称须有效且不超过 128 字符，不允许 SQLite 保留名称。'),ready:tr('Review this projection. No view has been created.','请审阅此投影定义，尚未创建视图。'),done:tr('View created. Schema refreshed; no view data queried automatically.','视图已创建、结构已刷新，未自动查询视图数据。'),refresh:tr('View created, but view refresh failed. Inspect the schema; do not repeat.','视图已创建，但界面刷新失败。请检查结构，不要重复创建。'),table:tr('This source table is not supported or its metadata is incomplete.','源表不受支持或元数据不完整。'),column:tr('Choose existing named source columns.','请选择源表已有的命名列。'),exists:tr('An object with this name already exists. Choose another name.','同名对象已存在，请更换名称。'),dependency:tr('Unsupported dependencies prevent this conservative view creation.','不支持的依赖阻止了保守视图创建。'),budget:tr('The view exceeds workspace limits.','视图超出工作区预算。'),review:tr('The review is invalid, changed or consumed. Preview again.','审阅无效、已变化或已使用，请重新预览。'),stale:tr('The connection or schema changed. Reload and preview again.','连接或结构已变化，请重新加载并预览。'),protection:tr('Database protection failed. Check the connection before retrying.','数据库保护失败，重试前请检查连接。'),transaction:tr('The transaction could not complete safely. Inspect the schema before retrying.','事务无法安全完成，重试前请检查结构。'),failed:tr('Cannot confirm the result. Inspect the schema before retrying.','无法确认结果，重试前请检查结构。')};const source=controller.tables.find(t=>t.name===state.draft.sourceTable);
 return (
  <S.Stack direction="col" gap={10}>
   <S.Stack direction="col" gap={2}>
    <S.Text variant="h2" size="md" weight="semibold">{tr('Create view','创建视图')}</S.Text>
    <S.Text variant="caption" tone="muted" size="xs">{tr('Named columns from one ordinary table only. No expressions, filters or joins.','仅支持普通表的命名列投影，不支持表达式、过滤或连接。')}</S.Text>
   </S.Stack>
   {!state.done ? (
    <S.Stack direction="col" gap={10}>
     <S.Stack direction="row" align="end" gap={8} wrap>
      <FormField label={tr('View name','视图名称')} flex={1}>
       <S.Input size="sm" value={state.draft.name} disabled={locked} onChange={value=>controller.name(value)}/>
      </FormField>
      <FormField label={tr('Source table','源表')} flex={1}>
       <S.Select size="sm" value={state.draft.sourceTable} disabled={locked||!controller.tables.length} options={controller.tables.map(t=>({value:t.name,label:t.name}))} onChange={value=>controller.source(value)}/>
      </FormField>
     </S.Stack>
     <S.Stack direction="col" gap={6}>
      <S.Text variant="body" size="sm" weight="semibold">{`${tr('Projected columns','投影列')} · ${state.draft.columns.length} / 32`}</S.Text>
      <S.ScrollArea axis="y" layout={{maxHeight:220,p:8,surface:'subtle',border:'all',radius:'md'}}>
       <S.Stack direction="col" gap={6}>
        {source?.columns.map(c=>(
         <S.Checkbox
          key={c.name}
          label={`${c.name} (${c.type})`}
          checked={state.draft.columns.includes(c.name)}
          disabled={locked||(state.draft.columns.length>=32&&!state.draft.columns.includes(c.name))}
          onChange={()=>controller.toggle(c.name)}
         />
        ))}
       </S.Stack>
      </S.ScrollArea>
     </S.Stack>
     {state.draft.columns.length>32 ? (
      <S.Text variant="caption" tone="warning" size="xs">{tr('Select at most 32 columns; deselect columns before preview.','最多选择 32 列，请取消部分列后预览。')}</S.Text>
     ) : null}
     {!controller.tables.length ? (
      <S.Text variant="caption" tone="muted" size="sm">{tr('No ordinary source tables available.','没有可用的普通源表。')}</S.Text>
     ) : null}
     {state.review ? (
      <S.Card padding={10}>
       <SqlPreview sql={state.review.sql} label={tr('Reviewed CREATE VIEW SQL','待确认的 CREATE VIEW SQL')}/>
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
      <S.Button variant="secondary" size="xs" disabled={locked||!state.draft.name.trim()||!state.draft.columns.length||state.draft.columns.length>32} onClick={()=>void controller.preview()}>
       {tr('Preview CREATE VIEW','预览 CREATE VIEW')}
      </S.Button>
      <S.Button variant="primary" size="xs" disabled={locked||!state.review} onClick={()=>void controller.confirm()}>
       {tr('Confirm create view','确认创建视图')}
      </S.Button>
     </>
    ) : null}
   </S.Stack>
  </S.Stack>
 );
}
