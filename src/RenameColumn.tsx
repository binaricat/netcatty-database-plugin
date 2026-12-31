import * as S from '@netcatty/plugin-sdk/semantic';
import { FormField, Spacer } from './ui/semanticKit';
import {acquireSchemaBusy,type SchemaBusyCallback} from './schemaBusy';
import {serialPreview} from './schemaPreviewQueue';
import React,{useEffect,useMemo,useRef,useSyncExternalStore} from 'react';
import type {WorkbenchContext} from './databaseClient';
import type {DatabaseSchemaResult,RenameColumnReview} from './databaseTypes';
import type {RenameColumnDraft} from './schemaRenameColumn';
import {RenameColumnError} from './schemaRenameColumn';
import {SqlPreview} from './SqlPreview';
type State={draft:RenameColumnDraft;review:RenameColumnReview|null;busy:'idle'|'preview'|'apply';done:boolean;notice:string;};
// Serial per adapter/connection, including unmount/reopen. A stale in-flight
// preview may finish, but can never overwrite a newer RENAME preview issued here.
export function renameColumnErrorText(code:string,zh:boolean):string {
 const messages:Record<string,[string,string]>={
 identifier:['Use a nonblank name of at most 128 characters, without NUL or sqlite_ prefix.','名称须非空且不超过 128 字符，不含空字符或 sqlite_ 前缀。'],
 exists:['The new column name already exists. Choose another name.','新列名已存在，请使用其他名称。'],
 unchanged:['Choose a different column name.','请输入不同的列名。'],
 column:['Select an existing column from this table.','请选择此表的已有列。'],
 dependency:['This column is not eligible for this conservative rename: primary keys, indexed tables or dependencies are not supported, or dependency validation failed.','此列不符合保守重命名条件：不支持主键、带索引或依赖的表，或依赖验证未通过。'],
 definition:['This table definition is outside the supported plain scalar subset.','此表定义不属于受支持的普通标量表范围。'],
 table:['Select a supported regular table; virtual, shadow and special layouts are not supported.','请选择受支持的普通表；不支持虚拟、影子或特殊结构。'],
 schema:['Schema metadata is incomplete. Refresh the connection schema.','结构元数据不完整，请刷新连接结构。'],
 budget:['The schema or database exceeds the workspace limits.','结构或数据库超过工作区限制。'],
 stale:['The schema changed. Refresh and prepare a new preview.','结构已变化，请刷新后重新预览。'],
 review:['The review is missing, changed or consumed. Prepare a new preview.','审阅缺失、已变化或已使用，请重新预览。'],
 draft:['Select a table and source column, and enter a new name.','请选择表与原列，并输入新列名。'],
 };
 return messages[code]?.[zh?1:0]??(zh?'操作失败，请检查连接后重新预览。':'Operation failed. Check the connection and prepare a new preview.');
}
export function renameColumnController(database:Pick<WorkbenchContext['database'],'previewRenameColumn'|'applyRenameColumn'>,handleId:string,schema:DatabaseSchemaResult,onApplied:(schema:DatabaseSchemaResult)=>void,onApplying?:SchemaBusyCallback){
 let state:State={draft:{table:schema.tables.find(t=>t.kind==='table')?.name??'',from:schema.tables.find(t=>t.kind==='table')?.columns.find(c=>!c.primaryKey)?.name??'',to:''},review:null,busy:'idle',done:false,notice:''};let epoch=0,disposed=false;const listeners=new Set<()=>void>();
 const emit=(patch:Partial<State>)=>{if(disposed)return;state={...state,...patch};listeners.forEach(fn=>fn());};
 return {getSnapshot:()=>state,subscribe(fn:()=>void){listeners.add(fn);return()=>{listeners.delete(fn);};},
 edit(patch:Partial<RenameColumnDraft>){if(patch.table!==undefined){const table=schema.tables.find(t=>t.kind==='table'&&t.name===patch.table);if(!table)return;patch={...patch,from:table.columns.find(c=>!c.primaryKey)?.name??''};}if(disposed||state.busy==='apply'||state.done)return;epoch++;emit({draft:{...state.draft,...patch},review:null,notice:''});},
 cancel(){if(state.busy==='apply')return false;epoch++;emit({review:null,notice:'cancelled'});return true;},
 async preview(){if(disposed||state.busy!=='idle'||state.done)return;const op=++epoch,draft={...state.draft};emit({busy:'preview',review:null,notice:''});try{
 const review=await serialPreview(database,handleId,async()=>{if(disposed||op!==epoch)return null;return database.previewRenameColumn({handleId,draft});});if(disposed||op!==epoch)return;
 if(!review||review.handleId!==handleId||JSON.stringify(review.draft)!==JSON.stringify(draft))throw new RenameColumnError('review');emit({review:{...review,draft:{...review.draft}},notice:'review-ready'});
 }catch(e){if(!disposed&&op===epoch)emit({notice:e instanceof RenameColumnError?e.code:'failed'});}finally{emit({busy:'idle'});}},
 async confirm(){if(disposed||state.busy!=='idle'||!state.review||state.done)return;const review=state.review,op=++epoch;let releaseBusy=()=>{};emit({review:null,busy:'apply',notice:''});try{releaseBusy=acquireSchemaBusy(onApplying);
 const result=await database.applyRenameColumn({handleId,review});if(disposed||op!==epoch)return;emit({done:true,notice:'done'});try{onApplied(result.schema);}catch{emit({notice:'refresh'});}
 }catch(e){if(!disposed&&op===epoch)emit({notice:e instanceof RenameColumnError?e.code:'failed'});}finally{if(op===epoch)emit({busy:'idle'});releaseBusy();}},
 dispose(){disposed=true;epoch++;state={...state,review:null};listeners.clear();},
 };
}
export function RenameColumn({context,handleId,schema,onApplied,onClose,onBusyChange}:{context:WorkbenchContext;handleId:string;schema:DatabaseSchemaResult;onApplied:(schema:DatabaseSchemaResult)=>void;onClose:()=>void;onBusyChange?:SchemaBusyCallback}){
 const callback=useRef(onApplied);callback.current=onApplied;const busyCallback=useRef(onBusyChange);busyCallback.current=onBusyChange;
 const controller=useMemo(()=>renameColumnController(context.database,handleId,schema,s=>callback.current(s),(busy,owner)=>busyCallback.current?.(busy,owner)),[context.database,handleId]);
 const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot);useEffect(()=>()=>controller.dispose(),[controller]);
 const zh=Boolean(context.environment?.locale?.toLowerCase().startsWith('zh')),tr=(en:string,cn:string)=>zh?cn:en,locked=state.busy==='apply'||state.done;
 const notices:Record<string,string>={cancelled:tr('Preview cancelled; no ALTER submitted.','预览已取消，未提交 ALTER。'),'review-ready':tr('Review the exact SQL before confirming. Dependencies are checked during apply.','请审阅完整 SQL 后再确认；提交时会验证依赖。'),done:tr('Column renamed. Schema refreshed and prior query results invalidated.','列已重命名，结构已刷新，旧查询结果已失效。'),refresh:tr('Column renamed, but refresh failed. Reopen the schema browser.','列已重命名，但刷新失败。请重新打开结构浏览器。')};
 const columns=schema.tables.find(t=>t.name===state.draft.table)?.columns??[];
 const statusText=state.notice?(notices[state.notice]??renameColumnErrorText(state.notice,zh)):'';
 return (
  <S.Stack direction="col" gap={10}>
   <S.Stack direction="row" align="start" gap={8}>
    <S.Stack direction="col" gap={2} layout={{flex:1,minWidth:0}}>
     <S.Text variant="h2" size="md" weight="semibold">{tr('Rename column','重命名列')}</S.Text>
     <S.Text variant="caption" tone="muted" size="xs">{tr('Disposable SQLite only. If referenced objects would change, confirmation refuses or rolls back the rename.','仅临时 SQLite。若引用对象会受影响，确认时会拒绝或回滚重命名。')}</S.Text>
    </S.Stack>
    <Spacer />
    <S.Button variant="secondary" size="xs" disabled={state.busy==='apply'} onClick={()=>{if(controller.cancel())onClose();}}>
     {tr(state.done?'Close':'Cancel',state.done?'关闭':'取消')}
    </S.Button>
   </S.Stack>
   {!state.done ? (
    <S.Stack direction="col" gap={10}>
     <S.Stack direction="row" align="end" gap={8} wrap>
      <FormField label={tr('Table','表')} flex={1}>
       <S.Select size="sm" disabled={locked} value={state.draft.table} options={schema.tables.filter(t=>t.kind==='table').map(t=>({value:t.name,label:t.name}))} onChange={value=>controller.edit({table:value})}/>
      </FormField>
      <FormField label={tr('Existing column','原列')} flex={1}>
       <S.Select
        size="sm"
        disabled={locked}
        value={state.draft.from}
        options={columns.map(c=>({value:c.name,label:`${c.name}${c.primaryKey?tr(' (primary key, read only)','（主键，只读）'):''}`,disabled:c.primaryKey}))}
        onChange={value=>controller.edit({from:value})}
       />
      </FormField>
      <FormField label={tr('New name','新名称')} flex={1}>
       <S.Input size="sm" disabled={locked} value={state.draft.to} onChange={value=>controller.edit({to:value.slice(0,128)})}/>
      </FormField>
     </S.Stack>
     {state.review ? <SqlPreview label={tr('Reviewed RENAME COLUMN SQL','待确认的 RENAME COLUMN SQL')} sql={state.review.sql}/> : null}
     <S.Stack direction="row" align="center" gap={6}>
      <S.Button variant="secondary" size="xs" disabled={locked||state.busy!=='idle'||!state.draft.table||!state.draft.from||!state.draft.to.trim()} onClick={()=>void controller.preview()}>
       {tr('Preview RENAME COLUMN','预览 RENAME COLUMN')}
      </S.Button>
      <S.Button variant="primary" size="xs" disabled={locked||state.busy!=='idle'||!state.review} onClick={()=>void controller.confirm()}>
       {tr('Confirm rename column','确认重命名列')}
      </S.Button>
     </S.Stack>
    </S.Stack>
   ) : null}
   {statusText ? <S.Text variant="caption" tone="muted" size="xs">{statusText}</S.Text> : null}
  </S.Stack>
 );
}
