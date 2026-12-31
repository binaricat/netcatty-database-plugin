import * as S from '@netcatty/plugin-sdk/semantic';
import { FormField, Spacer } from './ui/semanticKit';
import {acquireSchemaBusy,type SchemaBusyCallback} from './schemaBusy';
import {SqlPreview} from './SqlPreview';
import {createTableTranslator,translateCreateTableNotice} from './createTableI18n';
import React,{useEffect,useMemo,useRef,useSyncExternalStore} from 'react';
import type {WorkbenchContext} from './databaseClient';
import type {DatabaseSchemaResult,DatabaseCreateTableReview} from './databaseTypes';
import {CreateTableError,SQLITE_TABLE_TYPES,type DatabaseCreateTableDraft} from './schemaCreateTable';
export type CreateTableState={draft:DatabaseCreateTableDraft;review:DatabaseCreateTableReview|null;busy:'idle'|'preview'|'apply';notice:string|null;created:boolean;};
const initialDraft=():DatabaseCreateTableDraft=>({name:'',columns:[{name:'id',type:'INTEGER',nullable:false,primaryKey:true}]});
const cloneDraft=(draft:DatabaseCreateTableDraft):DatabaseCreateTableDraft=>({name:draft.name,columns:draft.columns.map(column=>({...column}))});
/** Local explicit-review controller. A cancelled preview cannot apply; disposal
 * cannot undo an already submitted CREATE, so no cancellation claim is made then. */
export function createTableController(database:Pick<WorkbenchContext['database'],'previewCreateTable'|'applyCreateTable'>,handleId:string,onCreated:(schema:DatabaseSchemaResult)=>void,onBusyChange?:SchemaBusyCallback){
 let state:CreateTableState={draft:initialDraft(),review:null,busy:'idle',notice:null,created:false};let revision=0,disposed=false,operation=0;
 const listeners=new Set<()=>void>();const emit=(patch:Partial<CreateTableState>)=>{if(disposed)return;state={...state,...patch};for(const fn of listeners)fn();};
 const edit=(next:DatabaseCreateTableDraft)=>{if(disposed||state.busy==='apply'||state.created)return;revision++;emit({draft:cloneDraft(next),review:null,notice:null});};
 return {getSnapshot:()=>state,subscribe(fn:()=>void){listeners.add(fn);return()=>{listeners.delete(fn);};},
  setName(name:string){edit({...state.draft,name:name.slice(0,128)});},
  setColumn(index:number,patch:Partial<DatabaseCreateTableDraft['columns'][number]>){if(!state.draft.columns[index])return;const draft=cloneDraft(state.draft);draft.columns[index]={...draft.columns[index],...patch};if(patch.primaryKey===true)draft.columns.forEach((column,i)=>{column.primaryKey=i===index;});if(draft.columns[index].primaryKey)draft.columns[index].nullable=false;edit(draft);},
  addColumn(){if(state.draft.columns.length>=32)return;edit({...state.draft,columns:[...state.draft.columns,{name:'',type:'TEXT',nullable:true,primaryKey:false}]});},
  removeColumn(index:number){if(state.draft.columns.length<=1||!state.draft.columns[index])return;edit({...state.draft,columns:state.draft.columns.filter((_,i)=>i!==index)});},
  cancelReview(){if(state.busy==='apply')return false;if(state.created)return true;revision++;operation++;emit({review:null,busy:'idle',notice:'Preview cancelled. No CREATE was submitted.'});return true;},
  async preview(){if(disposed||state.busy!=='idle'||state.created)return;const rev=revision,op=++operation,draft=cloneDraft(state.draft);emit({busy:'preview',review:null,notice:null});let releaseBusy=()=>{};
   try{releaseBusy=acquireSchemaBusy(onBusyChange);const review=await database.previewCreateTable({handleId,draft});if(!disposed&&op===operation&&rev===revision){if(review.handleId!==handleId||JSON.stringify(review.draft)!==JSON.stringify(draft))throw new CreateTableError('review');emit({review:{...review,draft:cloneDraft(review.draft)},notice:'Review the exact CREATE statement before confirming.'});}}
   catch(error){if(!disposed&&op===operation&&rev===revision)emit({review:null,notice:error instanceof CreateTableError?`Create table: ${error.code}.`:'Create table preview failed.'});}
   finally{if(!disposed&&op===operation)emit({busy:'idle'});releaseBusy();}
  },
  async confirm(){if(disposed||state.busy!=='idle'||!state.review||state.created)return;const review=state.review,op=++operation;emit({busy:'apply',review:null,notice:'Creating the reviewed table…'});let releaseBusy=()=>{};
   try{releaseBusy=acquireSchemaBusy(onBusyChange);const result=await database.applyCreateTable({handleId,review});if(!disposed&&op===operation){emit({created:true,notice:'Table created. Schema refreshed; no additional SQL was executed.'});try{onCreated(result.schema);}catch{emit({notice:'Table created, but workspace refresh failed. Reopen the schema browser.'});}}}
   catch(error){if(!disposed&&op===operation)emit({notice:error instanceof CreateTableError?`Create table: ${error.code}. Preview again before retrying.`:'Create table failed. Preview again before retrying.'});}
   finally{if(!disposed&&op===operation)emit({busy:'idle'});releaseBusy();}
  },
  dispose(){disposed=true;revision++;operation++;state={...state,review:null};listeners.clear();},
 };
}
export function CreateTable({context,handleId,onCreated,onClose,onBusyChange}:{context:WorkbenchContext;handleId:string;onCreated:(schema:DatabaseSchemaResult)=>void;onClose:()=>void;onBusyChange?:SchemaBusyCallback}){
 const callback=useRef(onCreated);callback.current=onCreated;const busyCallback=useRef(onBusyChange);busyCallback.current=onBusyChange;
 const controller=useMemo(()=>createTableController(context.database,handleId,schema=>callback.current(schema),(busy,owner)=>busyCallback.current?.(busy,owner)),[context.database,handleId]);
 const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot);
 useEffect(()=>()=>controller.dispose(),[controller]);
 const locked=state.busy==='apply'||state.created;
 const locale=context.environment?.locale??'en';
 const tr=createTableTranslator(locale);
 const typeOptions=SQLITE_TABLE_TYPES.map(type=>({value:type,label:type}));
 const noticeText=translateCreateTableNotice(locale,state.notice);
 return (
  <S.Stack direction="col" gap={10}>
   <S.Stack direction="row" align="start" gap={8}>
    <S.Stack direction="col" gap={2} layout={{flex:1,minWidth:0}}>
     <S.Text variant="h2" size="md" weight="semibold">{tr('Create table')}</S.Text>
     <S.Text variant="caption" tone="muted" size="xs">{tr('Disposable SQLite only. Define columns, preview the exact SQL, then confirm once.')}</S.Text>
    </S.Stack>
    <Spacer />
    <S.Button variant="secondary" size="xs" disabled={state.busy==='apply'} onClick={()=>{if(controller.cancelReview())onClose();}}>
     {tr(state.created?'Close':'Cancel')}
    </S.Button>
   </S.Stack>
   <FormField label={tr('Table name')}>
    <S.Input size="sm" value={state.draft.name} disabled={locked} onChange={value=>controller.setName(value)}/>
   </FormField>
   <S.Stack direction="row" align="center" gap={8}>
    <S.Text variant="body" size="sm" weight="semibold">{tr('Columns · {count} / 32',{count:state.draft.columns.length})}</S.Text>
    <Spacer />
    <S.Button variant="secondary" size="xs" disabled={locked||state.draft.columns.length>=32} onClick={()=>controller.addColumn()}>
     {tr('Add column')}
    </S.Button>
   </S.Stack>
   <S.Stack direction="col" gap={6}>
    {state.draft.columns.map((column,index)=>(
     <S.Stack key={index} direction="row" align="end" gap={8} wrap>
      <FormField label={tr('Name')} flex={1}>
       <S.Input size="sm" value={column.name} disabled={locked} onChange={value=>controller.setColumn(index,{name:value.slice(0,128)})}/>
      </FormField>
      <FormField label={tr('Type')} width={130}>
       <S.Select size="sm" value={column.type} disabled={locked} options={typeOptions} onChange={value=>controller.setColumn(index,{type:value as typeof column.type})}/>
      </FormField>
      <S.Checkbox label={tr('Primary key')} checked={column.primaryKey} disabled={locked} onChange={checked=>controller.setColumn(index,{primaryKey:checked})}/>
      <S.Checkbox label={tr('Nullable')} checked={column.nullable} disabled={locked||column.primaryKey} onChange={checked=>controller.setColumn(index,{nullable:checked})}/>
      <S.Button variant="secondary" size="xs" disabled={locked||state.draft.columns.length<=1} onClick={()=>controller.removeColumn(index)}>
       {tr('Remove')}
      </S.Button>
     </S.Stack>
    ))}
   </S.Stack>
   <S.Text variant="caption" tone="muted" size="xs">
    {tr('At most one primary key. Selecting it clears the previous primary key and forces NOT NULL. No defaults, expressions, foreign keys, DROP or ALTER are executed here.')}
   </S.Text>
   <S.Stack direction="row" align="center" gap={6}>
    <S.Button variant="secondary" size="xs" disabled={locked||state.busy!=='idle'} onClick={()=>void controller.preview()}>
     {tr(state.busy==='preview'?'Preparing preview…':'Preview CREATE TABLE')}
    </S.Button>
    <S.Button variant="primary" size="xs" disabled={locked||state.busy!=='idle'||!state.review} onClick={()=>void controller.confirm()}>
     {tr('Confirm create table')}
    </S.Button>
   </S.Stack>
   <S.Card padding={10}>
    <S.Stack direction="col" gap={6}>
     <S.Text variant="body" size="sm" weight="semibold">{tr('SQL preview')}</S.Text>
     <S.Text variant="caption" tone="muted" size="xs">
      {state.review?tr('Schema revision {revision}. Any form edit invalidates this preview.',{revision:state.review.schemaRevision}):tr('Preview does not create a table. Confirmation is unavailable until a current preview exists.')}
     </S.Text>
     <SqlPreview label={tr('Reviewed CREATE TABLE SQL')} sql={state.review?.sql??''}/>
    </S.Stack>
   </S.Card>
   {noticeText ? <S.Text variant="caption" tone="muted" size="xs">{noticeText}</S.Text> : null}
  </S.Stack>
 );
}
