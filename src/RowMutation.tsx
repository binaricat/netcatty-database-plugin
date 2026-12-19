import * as S from '@netcatty/plugin-sdk/semantic';
import { CodeBlock, FormField, Spacer, StatusBanner } from './ui/semanticKit';
import {SqlPreview} from './SqlPreview';
import React,{useEffect,useMemo,useRef,useSyncExternalStore} from 'react';
import type {WorkbenchContext} from './databaseClient';
import type {DatabaseSchemaResult,DatabaseScalar} from './databaseTypes';
import {rowMutationTranslator} from './rowMutationI18n';
import {GridMutationError,type GridMutationDraft as Draft} from './gridMutation';
import type {GridMutationReview as Review} from './databaseTypes';
type Adapter=Pick<WorkbenchContext['database'],'previewGridMutation'|'applyGridMutation'>;
type Field={type:'text'|'number'|'null';value:string};
export type RowMutationState={kind:'update'|'delete';fields:Record<string,Field>;review:Review|null;busy:'idle'|'preview'|'apply';notice:string|null;applied:boolean;eligible:boolean};
const copy=<T,>(value:T):T=>JSON.parse(JSON.stringify(value)) as T;
function eligibility(schema:DatabaseSchemaResult,table:string,original:Record<string,DatabaseScalar>){const found=schema.tables.find(value=>value.name===table&&value.kind==='table');return !!found&&found.columns.length>0&&found.columns.length<=16&&Array.isArray(found.triggers)&&found.triggers.length===0&&!/\bCREATE\s+VIRTUAL\s+TABLE\b/i.test(found.definition??'')&&found.columns.some(column=>column.primaryKey)&&!found.columns.some(column=>/BLOB/i.test(column.type)||typeof column.nullable!=='boolean'||column.primaryKey&&original[column.name]===null)&&found.columns.every(column=>Object.hasOwn(original,column.name)&&(typeof original[column.name]!=='string'||String(original[column.name]).length<=2048)&&!(column.nullable===false&&original[column.name]===null)&&['string','number','boolean','object'].includes(typeof original[column.name])&&(typeof original[column.name]!=='object'||original[column.name]===null)&&(typeof original[column.name]!=='number'||Number.isFinite(original[column.name])&&(!Number.isInteger(original[column.name])||Number.isSafeInteger(original[column.name]))))&&Object.keys(original).length===found.columns.length;}
const mutationErrors:Record<GridMutationError['code'],string>={
 draft:'The row change definition is invalid. Check the selected action and fields.',
 table:'This table is unsupported: conflict policies, generated columns, triggers, cascading changes, virtual tables or incomplete metadata prevent safe single-row editing.',
 columns:'Editing requires complete column metadata, at most 16 columns and no BLOB columns.',
 'primary-key':'A complete non-null primary key is required and cannot be edited.',
 value:'A value violates its type, nullability or edit-size limit. Check the fields.',
 unchanged:'No changed values.',
 budget:'This change exceeds the supported edit limit. Reduce its size or use another database client.',
 stale:'The schema changed. Reload the table and prepare a new preview.',
 review:'The review is missing, changed or already consumed. Prepare a new preview before confirming.',
 conflict:'The original row changed or no longer identifies exactly one row. Reload the row before editing again.',
};
function mutationFailure(error:unknown,fallback:string){return error instanceof GridMutationError?(mutationErrors[error.code]??fallback):fallback;}
export function createRowMutationController(database:Adapter,handleId:string,schema:DatabaseSchemaResult,table:string,originalInput:Record<string,DatabaseScalar>,onApplied:()=>void){
 const columns=schema.tables.find(value=>value.name===table)?.columns??[];
 const original=Object.fromEntries(columns.filter(column=>Object.hasOwn(originalInput,column.name)).map(column=>[column.name,originalInput[column.name]]));
 let state:RowMutationState={kind:'update',fields:Object.fromEntries(columns.map(column=>{const value=original[column.name];return [column.name,{type:value===null?'null':typeof value==='number'?'number':'text',value:value===null?'':String(value)}];})),review:null,busy:'idle',notice:null,applied:false,eligible:eligibility(schema,table,originalInput)};
 let disposed=false,revision=0,operation=0;const listeners=new Set<()=>void>();const emit=(patch:Partial<RowMutationState>)=>{if(!disposed){state={...state,...patch};for(const fn of listeners)fn();}};const editable=()=>!disposed&&!state.applied&&state.busy!=='apply';
 const invalidate=(patch:Partial<RowMutationState>)=>{revision++;emit({...patch,review:null,notice:null});};
 function draft():Draft{const result:Draft={kind:state.kind,table,original:copy(original)};if(state.kind==='delete')return result;const changes:Record<string,DatabaseScalar>=Object.create(null);for(const column of columns){if(column.primaryKey)continue;const field=state.fields[column.name];let value:DatabaseScalar;if(field.type==='null'){if(column.nullable===false)throw Error('input');value=null;}else if(field.type==='number'){if(!field.value.trim()||!Number.isFinite(Number(field.value)))throw Error('input');value=Number(field.value);}else value=field.value;
 // Untouched booleans retain their original scalar rather than silently becoming text.
 if(typeof original[column.name]==='boolean'&&field.type==='text'&&field.value===String(original[column.name]))continue;
 if(value!==original[column.name])changes[column.name]=value;}
 if(!Object.keys(changes).length)throw Error('unchanged');return {...result,changes};}
 return {getSnapshot:()=>state,subscribe(fn:()=>void){listeners.add(fn);return()=>{listeners.delete(fn);};},
 setKind(kind:'update'|'delete'){if(editable()&&(kind==='update'||kind==='delete'))invalidate({kind});},
 setField(name:string,patch:Partial<Field>){const column=columns.find(column=>column.name===name);if(!editable()||!column||column.primaryKey)return;const next={...state.fields[name],...patch};if(!['text','number','null'].includes(next.type)||next.type==='null'&&column.nullable===false)return;invalidate({fields:{...state.fields,[name]:next}});},
 cancel(){if(state.busy==='apply')return false;operation++;revision++;emit({review:null,busy:'idle'});return true;},
 async preview(){if(!editable()||!state.eligible||state.busy!=='idle')return;let requested:Draft;try{requested=draft();}catch(error){emit({notice:error instanceof Error&&error.message==='unchanged'?'No changed values.':'Enter a valid finite number and respect NOT NULL constraints.'});return;}const op=++operation,rev=revision;emit({busy:'preview',review:null,notice:null});try{const review=await database.previewGridMutation({handleId,draft:requested});if(disposed||op!==operation||rev!==revision)return;if(review.handleId!==handleId||JSON.stringify(review.draft)!==JSON.stringify(requested))throw new GridMutationError('review');emit({review:copy(review),notice:'Review the SQL and every parameter before confirming.'});}catch(error){if(!disposed&&op===operation&&rev===revision)emit({review:null,notice:mutationFailure(error,'Preview failed. No change was submitted.')});}finally{if(!disposed&&op===operation)emit({busy:'idle'});}},
 async confirm(){if(disposed||state.applied||state.busy!=='idle'||!state.review)return;const review=state.review,op=++operation;emit({busy:'apply',review:null,notice:'Applying the reviewed change…'});try{const result=await database.applyGridMutation({handleId,review});if(disposed||op!==operation)return;if(result.changes!==1)throw Error('count');emit({applied:true,notice:'One row changed. No additional SQL was executed.'});try{onApplied();}catch{emit({notice:'One row changed, but workspace refresh failed. Reload the table.'});}}catch(error){if(!disposed&&op===operation)emit({notice:mutationFailure(error,'The change could not be confirmed. Check the table state before preparing another preview.')});}finally{if(!disposed&&op===operation)emit({busy:'idle'});}},
 dispose(){disposed=true;operation++;revision++;state={...state,review:null};listeners.clear();},
 };
}
export function RowMutation({context,handleId,schema,table,original,onApplied,onClose}:{context:WorkbenchContext;handleId:string;schema:DatabaseSchemaResult;table:string;original:Record<string,DatabaseScalar>;onApplied:()=>void;onClose:()=>void}){
 const callback=useRef(onApplied);callback.current=onApplied;const snapshot=useMemo(()=>({schema,table,original:copy(original)}),[context.database,handleId]);
 const controller=useMemo(()=>createRowMutationController(context.database,handleId,snapshot.schema,snapshot.table,snapshot.original,()=>callback.current()),[context.database,handleId,snapshot]);const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot);useEffect(()=>()=>controller.dispose(),[controller]);
 const tr=rowMutationTranslator(context.environment?.locale??'en'),locked=state.busy==='apply'||state.applied,columns=snapshot.schema.tables.find(value=>value.name===snapshot.table)?.columns??[];
 return (
  <S.Stack direction="col" gap={10}>
   <S.Stack direction="col" gap={4}>
    <S.Stack direction="row" align="center" gap={6}>
     <S.Text variant="h2" size="md" weight="semibold">{tr(state.kind==='delete'?'Delete this row':'Edit values')}</S.Text>
     <S.Badge tone="muted" variant="soft" size="xs">{snapshot.table}</S.Badge>
    </S.Stack>
    {state.kind==='delete' ? (
     <StatusBanner tone="danger" message={tr('Permanently deletes 1 row after confirmation.')}/>
    ) : (
     <S.Text variant="caption" tone="muted" size="xs">{tr('Primary key values are read only. Only changed fields will be updated.')}</S.Text>
    )}
   </S.Stack>
   {!state.eligible ? (
    <StatusBanner
     tone="warning"
     message={tr('This row cannot be edited here. A regular table, primary key, complete row, at most 16 columns no BLOB columns, known trigger-free metadata and values within the edit limit are required.')}
    />
   ) : (
    <S.Stack direction="col" gap={10}>
     <FormField label={tr('Action')} width={200}>
      <S.Select
       size="sm"
       value={state.kind}
       disabled={locked}
       options={[{value:'update',label:tr('Edit values')},{value:'delete',label:tr('Delete this row')}]}
       onChange={value=>controller.setKind(value as 'update'|'delete')}
      />
     </FormField>
     <S.Stack direction="col" gap={8}>
      <S.Text variant="h3" size="sm" weight="semibold">{tr(state.kind==='delete'?'Original row':'Edit fields')}</S.Text>
      {state.kind==='delete' ? (
       <CodeBlock code={JSON.stringify(snapshot.original)} maxHeight={200}/>
      ) : (
       <S.Stack direction="col" gap={8}>
        {columns.map(column=>(
         <S.Card key={column.name} padding={8}>
          <S.Stack direction="col" gap={6}>
           <S.Stack direction="row" align="center" gap={6}>
            <S.Text variant="body" size="sm" weight="semibold">{column.name}</S.Text>
            <Spacer />
            {column.primaryKey ? (
             <S.Badge tone="primary" variant="soft" size="xs">{tr('Primary key')}</S.Badge>
            ) : (
             <S.Text variant="caption" tone="muted" size="xs">{`${column.type}${column.nullable===false?' · NOT NULL':''}`}</S.Text>
            )}
           </S.Stack>
           <S.Stack direction="col" gap={2}>
            <S.Text variant="caption" tone="muted" size="xs">{tr('Original value')}</S.Text>
            <CodeBlock code={JSON.stringify(snapshot.original[column.name])} maxHeight={80}/>
           </S.Stack>
           <S.Stack direction="row" align="end" gap={8} wrap>
            <FormField label={tr('Value type')} width={130}>
             <S.Select
              size="sm"
              disabled={locked||column.primaryKey}
              value={state.fields[column.name].type}
              options={[
               {value:'text',label:tr('Text')},
               {value:'number',label:tr('Number')},
               {value:'null',label:'NULL',disabled:column.nullable===false},
              ]}
              onChange={value=>controller.setField(column.name,{type:value as Field['type']})}
             />
            </FormField>
            <FormField label={tr('New value')} flex={1}>
             <S.Input
              size="sm"
              disabled={locked||column.primaryKey||state.fields[column.name].type==='null'}
              value={state.fields[column.name].value}
              onChange={value=>controller.setField(column.name,{value})}
             />
            </FormField>
           </S.Stack>
          </S.Stack>
         </S.Card>
        ))}
       </S.Stack>
      )}
     </S.Stack>
     {state.review ? (
      <S.Card padding={10}>
       <S.Stack direction="col" gap={8}>
        <S.Text variant="h3" size="sm" weight="semibold">SQL</S.Text>
        <SqlPreview sql={state.review.sql} label={tr('Reviewed SQL')}/>
        <S.Stack direction="col" gap={4}>
         <S.Text variant="caption" tone="muted" size="xs" weight="medium">{tr('Parameters in binding order')}</S.Text>
         <CodeBlock code={JSON.stringify(state.review.parameters)} maxHeight={120}/>
        </S.Stack>
       </S.Stack>
      </S.Card>
     ) : null}
    </S.Stack>
   )}
   {state.notice ? <S.Text variant="caption" tone="muted" size="xs">{tr(state.notice)}</S.Text> : null}
   <S.Stack direction="row" align="center" justify="end" gap={6}>
    <S.Button variant="secondary" size="xs" disabled={state.busy==='apply'} onClick={()=>{if(controller.cancel())onClose();}}>
     {tr(state.applied?'Close':'Cancel')}
    </S.Button>
    {state.eligible ? (
     <>
      <S.Button variant="secondary" size="xs" disabled={locked||state.busy!=='idle'} onClick={()=>void controller.preview()}>
       {tr(state.busy==='preview'?'Preparing preview…':'Preview change')}
      </S.Button>
      <S.Button variant={state.kind==='delete'?'destructive':'primary'} size="xs" disabled={locked||state.busy!=='idle'||!state.review} onClick={()=>void controller.confirm()}>
       {tr(state.kind==='delete'?'Confirm delete one row':'Confirm update one row')}
      </S.Button>
     </>
    ) : null}
   </S.Stack>
  </S.Stack>
 );
}
