import * as S from '@netcatty/plugin-sdk/semantic';
import { FormField, Spacer } from './ui/semanticKit';
import {acquireSchemaBusy,type SchemaBusyCallback} from './schemaBusy';
import {serialPreview} from './schemaPreviewQueue';
import {SqlPreview} from './SqlPreview';
import {createIndexTranslator,translateCreateIndexNotice} from './createIndexI18n';
import React,{useEffect,useMemo,useRef,useSyncExternalStore} from 'react';
import type {WorkbenchContext} from './databaseClient';
import type {DatabaseSchemaResult,DatabaseCreateIndexReview} from './databaseTypes';
import {CreateIndexError,type DatabaseCreateIndexDraft} from './schemaCreateIndex';
export type CreateIndexState={draft:DatabaseCreateIndexDraft;review:DatabaseCreateIndexReview|null;busy:'idle'|'preview'|'apply';notice:string|null;created:boolean;};
const initialDraft=(schema:DatabaseSchemaResult):DatabaseCreateIndexDraft=>{const table=schema.tables.find(table=>table.kind==='table'&&table.columns.length>0&&!/^sqlite_/i.test(table.name));return {name:'',table:table?.name??'',unique:false,columns:table?[{name:table.columns[0].name,direction:'ASC'}]:[]};};
const cloneDraft=(draft:DatabaseCreateIndexDraft):DatabaseCreateIndexDraft=>({name:draft.name,table:draft.table,unique:draft.unique,columns:draft.columns.map(column=>({...column}))});
/** Local explicit-review controller. A cancelled preview cannot apply; disposal
 * cannot undo an already submitted CREATE, so no cancellation claim is made then. */
export function createIndexController(database:Pick<WorkbenchContext['database'],'previewCreateIndex'|'applyCreateIndex'>,handleId:string,schema:DatabaseSchemaResult,onCreated:(schema:DatabaseSchemaResult)=>void,onApplying?:SchemaBusyCallback){
 let state:CreateIndexState={draft:initialDraft(schema),review:null,busy:'idle',notice:null,created:false};let revision=0,disposed=false,operation=0;
 const listeners=new Set<()=>void>();const emit=(patch:Partial<CreateIndexState>)=>{if(disposed)return;state={...state,...patch};for(const fn of listeners)fn();};
 const edit=(next:DatabaseCreateIndexDraft)=>{if(disposed||state.busy==='apply'||state.created)return;revision++;emit({draft:cloneDraft(next),review:null,notice:null});};
 return {getSnapshot:()=>state,subscribe(fn:()=>void){listeners.add(fn);return()=>{listeners.delete(fn);};},
  setName(name:string){edit({...state.draft,name:name.slice(0,128)});},
  setTable(tableName:string){const table=schema.tables.find(table=>table.name===tableName&&table.kind==='table'&&!/^sqlite_/i.test(table.name));if(!table||!table.columns.length)return;edit({...state.draft,table:table.name,columns:[{name:table.columns[0].name,direction:'ASC'}]});},
  setUnique(unique:boolean){edit({...state.draft,unique});},
  setColumn(index:number,patch:Partial<DatabaseCreateIndexDraft['columns'][number]>){if(!state.draft.columns[index])return;const draft=cloneDraft(state.draft);const next={...draft.columns[index],...patch};const table=schema.tables.find(table=>table.name===draft.table);if(!table?.columns.some(column=>column.name===next.name)||!['ASC','DESC'].includes(next.direction)||draft.columns.some((column,i)=>i!==index&&column.name===next.name))return;draft.columns[index]=next;edit(draft);},
  addColumn(){if(state.draft.columns.length>=32)return;const table=schema.tables.find(table=>table.name===state.draft.table);const next=table?.columns.find(column=>!state.draft.columns.some(selected=>selected.name===column.name));if(next)edit({...state.draft,columns:[...state.draft.columns,{name:next.name,direction:'ASC'}]});},
  removeColumn(index:number){if(state.draft.columns.length<=1||!state.draft.columns[index])return;edit({...state.draft,columns:state.draft.columns.filter((_,i)=>i!==index)});},
  cancelReview(){if(state.busy==='apply')return false;if(state.created)return true;revision++;operation++;emit({review:null,notice:'Preview cancelled. No CREATE was submitted.'});return true;},
  async preview(){if(disposed||state.busy!=='idle'||state.created)return;const rev=revision,op=++operation,draft=cloneDraft(state.draft);emit({busy:'preview',review:null,notice:null});
   try{const review=await serialPreview(database,handleId,async()=>{if(disposed||op!==operation||rev!==revision)return null;return database.previewCreateIndex({handleId,draft});});if(!disposed&&op===operation&&rev===revision){if(!review||review.handleId!==handleId||JSON.stringify(review.draft)!==JSON.stringify(draft))throw new CreateIndexError('review');emit({review:{...review,draft:cloneDraft(review.draft)},notice:'Review the exact CREATE INDEX statement before confirming.'});}}
   catch(error){if(!disposed&&op===operation&&rev===revision)emit({review:null,notice:error instanceof CreateIndexError?`Create index: ${error.code}.`:'Create index preview failed.'});}
   finally{if(!disposed)emit({busy:'idle'});}
  },
  async confirm(){if(disposed||state.busy!=='idle'||!state.review||state.created)return;const review=state.review,op=++operation;let releaseBusy=()=>{};emit({busy:'apply',review:null,notice:'Creating the reviewed index…'});
   try{releaseBusy=acquireSchemaBusy(onApplying);const result=await database.applyCreateIndex({handleId,review});if(!disposed&&op===operation){emit({created:true,notice:'Index created. Schema refreshed; no additional SQL was executed.'});try{onCreated(result.schema);}catch{emit({notice:'Index created, but workspace refresh failed. Reopen the schema browser.'});}}}
   catch(error){if(!disposed&&op===operation)emit({notice:error instanceof CreateIndexError?`Create index: ${error.code}. Preview again before retrying.`:'Create index failed. Preview again before retrying.'});}
   finally{if(!disposed&&op===operation)emit({busy:'idle'});releaseBusy();}
  },
  dispose(){disposed=true;revision++;operation++;state={...state,review:null};listeners.clear();},
 };
}
export function CreateIndex({context,handleId,schema,onCreated,onClose,onBusyChange}:{context:WorkbenchContext;handleId:string;schema:DatabaseSchemaResult;onCreated:(schema:DatabaseSchemaResult)=>void;onClose:()=>void;onBusyChange?:SchemaBusyCallback}){
 const callback=useRef(onCreated);callback.current=onCreated;const busyCallback=useRef(onBusyChange);busyCallback.current=onBusyChange;
 const initialSchema=useMemo(()=>schema,[context.database,handleId]);
 const controller=useMemo(()=>createIndexController(context.database,handleId,initialSchema,value=>callback.current(value),(busy,owner)=>busyCallback.current?.(busy,owner)),[context.database,handleId,initialSchema]);
 const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot);useEffect(()=>()=>controller.dispose(),[controller]);
 const locale=context.environment?.locale??'en',tr=createIndexTranslator(locale),locked=state.busy==='apply'||state.created;
 const tables=initialSchema.tables.filter(table=>table.kind==='table'&&table.columns.length>0&&!/^sqlite_/i.test(table.name));
 const columns=tables.find(table=>table.name===state.draft.table)?.columns??[];
 const noticeText=translateCreateIndexNotice(locale,state.notice);
 return (
  <S.Stack direction="col" gap={10}>
   <S.Stack direction="row" align="start" gap={8}>
    <S.Stack direction="col" gap={2} layout={{flex:1,minWidth:0}}>
     <S.Text variant="h2" size="md" weight="semibold">{tr('Create index')}</S.Text>
     <S.Text variant="caption" tone="muted" size="xs">{tr('Disposable SQLite only. Select existing columns, review the exact SQL, then confirm once.')}</S.Text>
    </S.Stack>
    <Spacer />
    <S.Button variant="secondary" size="xs" disabled={state.busy==='apply'} onClick={()=>{if(controller.cancelReview())onClose();}}>
     {tr(state.created?'Close':'Cancel')}
    </S.Button>
   </S.Stack>
   {!tables.length ? (
    <S.Text variant="caption" tone="muted" size="sm">{tr('No eligible tables. Create a regular table first.')}</S.Text>
   ) : (
    <S.Stack direction="row" align="end" gap={8} wrap>
     <FormField label={tr('Index name')} flex={1}>
      <S.Input size="sm" disabled={locked} value={state.draft.name} onChange={value=>controller.setName(value)}/>
     </FormField>
     <FormField label={tr('Table')} flex={1}>
      <S.Select size="sm" disabled={locked} value={state.draft.table} options={tables.map(table=>({value:table.name,label:table.name}))} onChange={value=>controller.setTable(value)}/>
     </FormField>
     <S.Checkbox label={tr('Unique index')} disabled={locked} checked={state.draft.unique} onChange={checked=>controller.setUnique(checked)}/>
    </S.Stack>
   )}
   <S.Stack direction="row" align="center" gap={8}>
    <S.Text variant="body" size="sm" weight="semibold">{tr('Columns · {count} / 32',{count:state.draft.columns.length})}</S.Text>
    <Spacer />
    <S.Button variant="secondary" size="xs" disabled={locked||state.draft.columns.length>=Math.min(32,columns.length)} onClick={()=>controller.addColumn()}>
     {tr('Add column')}
    </S.Button>
   </S.Stack>
   <S.Stack direction="col" gap={6}>
    {state.draft.columns.map((column,index)=>(
     <S.Stack key={index} direction="row" align="end" gap={8} wrap>
      <FormField label={tr('Column')} flex={1}>
       <S.Select
        size="sm"
        disabled={locked}
        value={column.name}
        options={columns.map(option=>({value:option.name,label:option.name,disabled:state.draft.columns.some((selected,i)=>i!==index&&selected.name===option.name)}))}
        onChange={value=>controller.setColumn(index,{name:value})}
       />
      </FormField>
      <FormField label={tr('Order')} width={160}>
       <S.Select
        size="sm"
        disabled={locked}
        value={column.direction}
        options={[{value:'ASC',label:tr('Ascending (ASC)')},{value:'DESC',label:tr('Descending (DESC)')}]}
        onChange={value=>controller.setColumn(index,{direction:value as 'ASC'|'DESC'})}
       />
      </FormField>
      <S.Button variant="secondary" size="xs" disabled={locked||state.draft.columns.length<=1} onClick={()=>controller.removeColumn(index)}>
       {tr('Remove')}
      </S.Button>
     </S.Stack>
    ))}
   </S.Stack>
   <S.Text variant="caption" tone="muted" size="xs">
    {tr('Column order is significant. UNIQUE rejects duplicate values. No expressions, WHERE clauses, DROP or ALTER are executed here.')}
   </S.Text>
   <S.Stack direction="row" align="center" gap={6}>
    <S.Button variant="secondary" size="xs" disabled={locked||state.busy!=='idle'||!state.draft.columns.length} onClick={()=>void controller.preview()}>
     {tr(state.busy==='preview'?'Preparing preview…':'Preview CREATE INDEX')}
    </S.Button>
    <S.Button variant="primary" size="xs" disabled={locked||state.busy!=='idle'||!state.review} onClick={()=>void controller.confirm()}>
     {tr('Confirm create index')}
    </S.Button>
   </S.Stack>
   <S.Card padding={10}>
    <S.Stack direction="col" gap={6}>
     <S.Text variant="body" size="sm" weight="semibold">{tr('SQL preview')}</S.Text>
     <S.Text variant="caption" tone="muted" size="xs">
      {state.review?tr('Schema revision {revision}. Any form edit invalidates this preview.',{revision:state.review.schemaRevision}):tr('Preview does not create an index. Confirmation requires a current preview.')}
     </S.Text>
     <SqlPreview label={tr('Reviewed CREATE INDEX SQL')} sql={state.review?.sql??''}/>
    </S.Stack>
   </S.Card>
   {noticeText ? <S.Text variant="caption" tone="muted" size="xs">{noticeText}</S.Text> : null}
  </S.Stack>
 );
}
