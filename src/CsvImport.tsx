import * as S from '@netcatty/plugin-sdk/semantic';
import { CodeBlock, FormField } from './ui/semanticKit';
import {SqlPreview} from './SqlPreview';
import React,{useEffect,useMemo,useRef,useSyncExternalStore} from 'react';
import type {WorkbenchContext} from './databaseClient';
import type {DatabaseSchemaResult,DatabaseScalar} from './databaseTypes';
import {csvImportTranslator} from './csvImportI18n';
type Draft={table:string;csv:string;nullMode:'backslash-N'};
export type CsvImportReview={handleId:string;draft:Draft;plan:{table:string;columns:string[];sql:string;rows:DatabaseScalar[][];rowCount:number;nullRule:string};schemaRevision:number};
export type CsvImportAdapter={previewCsvImport(params:{handleId:string;draft:Draft}):Promise<CsvImportReview>;applyCsvImport(params:{handleId:string;review:CsvImportReview}):Promise<{changes:number}>};
type State={csv:string;review:CsvImportReview|null;busy:'idle'|'preview'|'apply';applied:boolean;notice:string|null};
const copy=<T,>(value:T):T=>JSON.parse(JSON.stringify(value)) as T;
export function createCsvImportController(database:CsvImportAdapter,handleId:string,table:string,onApplied:()=>void){
 let state:State={csv:'',review:null,busy:'idle',applied:false,notice:null},disposed=false,revision=0,operation=0;const listeners=new Set<()=>void>();const emit=(patch:Partial<State>)=>{if(!disposed){state={...state,...patch};for(const fn of listeners)fn();}};
 return {getSnapshot:()=>state,subscribe(fn:()=>void){listeners.add(fn);return()=>{listeners.delete(fn);};},
 setCsv(csv:string){if(disposed||state.applied||state.busy==='apply')return;revision++;emit({csv,review:null,notice:null});},
 cancel(){if(state.busy==='apply')return false;revision++;operation++;emit({review:null,busy:'idle'});return true;},
 async preview(){if(disposed||state.applied||state.busy!=='idle')return;if(!state.csv.trim()){emit({notice:'Paste CSV with a header and at least one data row.'});return;}if(new TextEncoder().encode(state.csv).length>65536){emit({notice:'CSV exceeds the 64 KiB UTF-8 limit. Reduce its size; nothing was submitted.'});return;}const draft:Draft={table,csv:state.csv,nullMode:'backslash-N'},rev=revision,op=++operation;emit({busy:'preview',review:null,notice:null});try{const review=await database.previewCsvImport({handleId,draft});if(disposed||op!==operation||rev!==revision)return;if(review.handleId!==handleId||JSON.stringify(review.draft)!==JSON.stringify(draft)||review.plan.table!==table||review.plan.rowCount!==review.plan.rows.length||review.plan.rowCount<1||review.plan.rowCount>100||review.plan.columns.length<1||review.plan.columns.length>16||review.plan.rows.some(row=>row.length!==review.plan.columns.length))throw Error('review');emit({review:copy(review),notice:'Review every row and the exact SQL before importing.'});}catch{if(!disposed&&op===operation&&rev===revision)emit({notice:'Preview failed. Check CSV headers, values, limits and table compatibility. Nothing was imported.',review:null});}finally{if(!disposed&&op===operation)emit({busy:'idle'});}},
 async confirm(){if(disposed||state.applied||state.busy!=='idle'||!state.review)return;const review=state.review,op=++operation;emit({busy:'apply',review:null,notice:'Importing the reviewed rows…'});try{const result=await database.applyCsvImport({handleId,review});if(disposed||op!==operation)return;if(result.changes!==review.plan.rowCount)throw Error('count');emit({applied:true,notice:'The reviewed rows were imported. No additional SQL was executed.'});try{onApplied();}catch{emit({notice:'Rows were imported, but workspace refresh failed. Reload the table.'});}}catch{if(!disposed&&op===operation)emit({notice:'Import could not be confirmed. Check the table state before preparing another preview.'});}finally{if(!disposed&&op===operation)emit({busy:'idle'});}},
 dispose(){disposed=true;revision++;operation++;state={...state,review:null};listeners.clear();},
 };
}
/** One complete JSON array per CSV data row; string newlines stay escaped. */
export function formatCsvParameterRows(rows:DatabaseScalar[][]):string{return rows.map(row=>JSON.stringify(row)).join('\n');}
export function CsvImport({context,handleId,schema,table,onApplied,onClose}:{context:WorkbenchContext;handleId:string;schema:DatabaseSchemaResult;table:string;onApplied:()=>void;onClose:()=>void}){
 const callback=useRef(onApplied);callback.current=onApplied;const snapshot=useMemo(()=>({table,schema}),[context.database,handleId]);const controller=useMemo(()=>createCsvImportController(context.database as unknown as CsvImportAdapter,handleId,snapshot.table,()=>callback.current()),[context.database,handleId,snapshot]);const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot);useEffect(()=>()=>controller.dispose(),[controller]);const tr=csvImportTranslator(context.environment?.locale??'en'),locked=state.applied||state.busy==='apply';const eligible=snapshot.schema.tables.some(value=>value.name===snapshot.table&&value.kind==='table'&&value.columns.length>0&&value.columns.length<=16);
 return (
  <S.Stack direction="col" gap={10}>
   <S.Stack direction="col" gap={2}>
    <S.Text variant="h2" size="md" weight="semibold">{`${tr('Import CSV')} · ${snapshot.table}`}</S.Text>
    {!state.applied ? (
     <S.Text variant="caption" tone="muted" size="xs">
      {tr('Paste CSV only. No files are read. Preview is read only; import requires explicit confirmation.')}
     </S.Text>
    ) : null}
   </S.Stack>
   {!state.applied ? (
    <S.Stack direction="col" gap={10}>
     <S.Text variant="caption" tone="muted" size="xs">
      {tr('Maximum 64 KiB UTF-8, 100 data rows and 16 columns. The first row contains column names. Unquoted \\N means NULL; quoted "\\N" is text. Empty fields are empty strings, not NULL.')}
     </S.Text>
     {!eligible ? (
      <S.Text variant="caption" tone="warning" size="sm">
       {tr('Select a regular table with 1–16 columns before importing.')}
      </S.Text>
     ) : (
      <FormField label={tr('CSV source')}>
       <S.Textarea rows={8} disabled={locked} value={state.csv} onChange={value=>controller.setCsv(value)}/>
      </FormField>
     )}
     {state.review ? (
      <S.Card padding={10}>
       <S.Stack direction="col" gap={8}>
        <S.Text variant="body" size="sm" weight="semibold">{tr('SQL and complete parameters')}</S.Text>
        <S.Text variant="caption" tone="muted" size="xs">
         {tr('Schema revision {revision}. Editing invalidates this preview.',{revision:state.review.schemaRevision})}
        </S.Text>
        <SqlPreview label={tr('Reviewed SQL')} sql={state.review.plan.sql}/>
        <S.Stack direction="col" gap={4}>
         <S.Text variant="caption" tone="muted" size="xs" weight="medium">{tr('Columns in binding order')}</S.Text>
         <CodeBlock code={JSON.stringify(state.review.plan.columns)} maxHeight={100}/>
        </S.Stack>
        <S.Stack direction="col" gap={4}>
         <S.Text variant="caption" tone="muted" size="xs" weight="medium">{tr('Every parameter row')}</S.Text>
         <CodeBlock code={formatCsvParameterRows(state.review.plan.rows)} maxHeight={200}/>
        </S.Stack>
        <S.Text variant="caption" tone="muted" size="xs">
         {tr('Rows: {count}. NULL is shown as null; text is quoted.',{count:state.review.plan.rowCount})}
        </S.Text>
       </S.Stack>
      </S.Card>
     ) : null}
    </S.Stack>
   ) : null}
   {state.notice ? <S.Text variant="caption" tone="muted" size="xs">{tr(state.notice)}</S.Text> : null}
   <S.Stack direction="row" align="center" justify="end" gap={6}>
    <S.Button variant="secondary" size="xs" disabled={state.busy==='apply'} onClick={()=>{if(controller.cancel())onClose();}}>
     {tr(state.applied?'Close':'Cancel')}
    </S.Button>
    {!state.applied && eligible ? (
     <>
      <S.Button variant="secondary" size="xs" disabled={locked||state.busy!=='idle'} onClick={()=>void controller.preview()}>
       {tr(state.busy==='preview'?'Preparing preview…':'Preview import')}
      </S.Button>
      <S.Button variant="primary" size="xs" disabled={locked||state.busy!=='idle'||!state.review} onClick={()=>void controller.confirm()}>
       {state.review?tr('Confirm import {count} rows',{count:state.review.plan.rowCount}):tr('Confirm import')}
      </S.Button>
     </>
    ) : null}
   </S.Stack>
  </S.Stack>
 );
}
