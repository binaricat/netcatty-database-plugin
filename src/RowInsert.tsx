import * as S from '@netcatty/plugin-sdk/semantic';
import { CodeBlock, FormField } from './ui/semanticKit';
import {acquireSchemaBusy,type SchemaBusyCallback} from './schemaBusy';
import React,{useEffect,useMemo,useRef,useSyncExternalStore} from 'react';import type {WorkbenchContext} from './databaseClient';import type {DatabaseSchemaResult,RowInsertReview} from './databaseTypes';import {RowInsertError,type RowInsertDraft,type InsertCell} from './rowInsertModel';import {SqlPreview} from './SqlPreview';import {serialPreview} from './schemaPreviewQueue';
type Field={mode:'value'|'null'|'default'|'auto';type:'text'|'number';value:string};
export function rowInsertController(database:Pick<WorkbenchContext['database'],'previewRowInsert'|'applyRowInsert'>,handleId:string,table:string,schema:DatabaseSchemaResult,onApplied:()=>void,onBusyChange?:SchemaBusyCallback){const columns=schema.tables.find(t=>t.name===table)?.columns??[];let state={fields:Object.fromEntries(columns.map(c=>[c.name,{mode:c.rowidAlias&&c.defaultSql===null?'auto':'value',type:['INTEGER','REAL','NUMERIC'].includes(c.type.trim().toUpperCase())?'number':'text',value:''} as Field])),busy:'idle' as 'idle'|'preview'|'apply',review:null as RowInsertReview|null,done:false,notice:''};let disposed=false,epoch=0;const listeners=new Set<()=>void>();const emit=(patch:Partial<typeof state>)=>{if(!disposed){state={...state,...patch};listeners.forEach(fn=>fn());}};return {getSnapshot:()=>state,subscribe(fn:()=>void){listeners.add(fn);return()=>{listeners.delete(fn);};},edit(name:string,patch:Partial<Field>){if(disposed||state.busy==='apply'||state.done||!Object.hasOwn(state.fields,name))return;epoch++;emit({fields:{...state.fields,[name]:{...state.fields[name],...patch}},review:null,notice:''});},cancel(){if(state.busy==='apply')return false;epoch++;emit({review:null});return true;},async preview(){if(disposed||state.busy!=='idle'||state.done)return;let draft:RowInsertDraft;try{const values:Record<string,InsertCell>=Object.create(null);for(const c of columns){const f=state.fields[c.name];if(f.mode==='value'){if(f.type==='number'&&(!f.value.trim()||!Number.isFinite(Number(f.value))))throw new RowInsertError('value');values[c.name]={mode:'value',value:f.type==='number'?Number(f.value):f.value};}else values[c.name]={mode:f.mode};}draft={table,values};}catch{emit({notice:'value'});return;}const op=++epoch;emit({busy:'preview',review:null,notice:''});try{const review=await serialPreview(database,handleId,async()=>disposed||op!==epoch?null:database.previewRowInsert({handleId,draft}));if(disposed||op!==epoch)return;if(!review||review.handleId!==handleId||JSON.stringify(review.draft)!==JSON.stringify(draft))throw new RowInsertError('review');emit({review:JSON.parse(JSON.stringify(review)) as RowInsertReview,notice:'ready'});}catch(e){if(!disposed&&op===epoch)emit({notice:e instanceof RowInsertError?e.code:'failed'});}finally{emit({busy:'idle'});}},async confirm(){if(disposed||state.busy!=='idle'||!state.review||state.done)return;const review=state.review,op=++epoch;let releaseBusy=()=>{};emit({busy:'apply',review:null,notice:''});try{releaseBusy=acquireSchemaBusy(onBusyChange);const result=await database.applyRowInsert({handleId,review});if(disposed||op!==epoch)return;if(result.changes!==1)throw new RowInsertError('constraint');emit({done:true,notice:'done'});try{onApplied();}catch{emit({notice:'refresh'});}}catch(e){if(!disposed&&op===epoch)emit({notice:e instanceof RowInsertError?e.code:'failed'});}finally{if(!disposed)emit({busy:'idle'});releaseBusy();}},dispose(){disposed=true;epoch++;state={...state,review:null};listeners.clear();}};}
export function RowInsert({context,handleId,schema,table,onApplied,onClose,onBusyChange}:{context:WorkbenchContext;handleId:string;schema:DatabaseSchemaResult;table:string;onApplied:()=>void;onClose:()=>void;onBusyChange?:SchemaBusyCallback}){const initialSchema=useMemo(()=>schema,[context.database,handleId,table]);const callback=useRef(onApplied),busyCallback=useRef(onBusyChange);callback.current=onApplied;busyCallback.current=onBusyChange;const controller=useMemo(()=>rowInsertController(context.database,handleId,table,initialSchema,()=>callback.current(),(v,owner)=>busyCallback.current?.(v,owner)),[context.database,handleId,table]);const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot);useEffect(()=>()=>controller.dispose(),[controller]);const zh=context.environment.locale.toLowerCase().startsWith('zh'),tr=(en:string,cn:string)=>zh?cn:en;const columns=initialSchema.tables.find(t=>t.name===table)?.columns??[],locked=state.busy==='apply';const notices:Record<string,string>={ready:tr('Review the SQL and all bound values. No row has been inserted.','请审阅 SQL 和全部绑定值，尚未插入数据。'),done:tr('One row inserted. Previous results cleared; run the table query to read back.','已插入 1 行，旧结果已清除；请重新查询表以读回验证。'),refresh:tr('One row inserted, but workspace refresh failed. Reload the table.','已插入 1 行，但工作区刷新失败，请重新加载表。'),value:tr('Check value types and NOT NULL constraints. Primary keys require an integer or explicit Auto.','请检查类型与非空约束；主键需整数或显式选择自动生成。'),default:tr('Only literal defaults are supported. Expressions are never evaluated here.','仅支持字面常量默认值，不在此执行默认表达式。'),auto:tr('Auto requires a verified INTEGER rowid primary key, not DESC or WITHOUT ROWID.','自动生成仅适用于已验证的 INTEGER rowid 主键，不含 DESC 或 WITHOUT ROWID。'),table:tr('This table has unsupported triggers, expressions, conflicts or incomplete metadata.','此表含不支持的触发器、表达式、冲突策略或元数据不完整。'),columns:tr('Complete metadata and 1–16 non-BLOB scalar columns are required.','需要完整元数据及 1–16 个非 BLOB 标量列。'),constraint:tr('Insert failed a constraint or execution check; the transaction was rolled back. Check unique and foreign-key values.','插入未通过约束或执行检查，事务已回滚；请检查唯一键及外键值。'),stale:tr('Schema changed. Reload the table and preview again.','结构已变化，请重新加载表并预览。'),review:tr('Review changed or was consumed. Preview again.','审阅已变化或已使用，请重新预览。'),budget:tr('The row or database exceeds workspace limits.','行或数据库超过工作区限制。'),draft:tr('Select an explicit mode for every column.','请为每列选择明确的填入方式。'),failed:tr('Insert could not be confirmed. Check the table before retrying.','无法确认插入结果，请检查表后再试。')};
 return (
  <S.Stack direction="col" gap={10}>
   <S.Stack direction="col" gap={2}>
    <S.Text variant="h2" size="md" weight="semibold">{`${tr('Insert row','插入行')} · ${table}`}</S.Text>
    {!state.done ? (
     <S.Text variant="caption" tone="muted" size="xs">
      {tr('Choose values or literal defaults. Auto generates a verified INTEGER primary key. Preview before inserting.','选择值或字面默认值；自动主键仅限已验证的 INTEGER 类型。先预览，再插入。')}
     </S.Text>
    ) : null}
   </S.Stack>
   {!state.done ? (
    <S.Stack direction="col" gap={8}>
     {columns.map(c=>{
      const modeOptions=[
       {value:'value',label:tr('Value','值')},
       {value:'null',label:'NULL',disabled:!c.nullable||c.primaryKey},
       {value:'default',label:'DEFAULT'},
       ...(c.rowidAlias&&c.defaultSql===null?[{value:'auto',label:tr('Auto key','自动主键')}]:[]),
      ];
      return (
       <S.Card key={c.name} padding={8}>
        <S.Stack direction="col" gap={6}>
         <S.Stack direction="row" align="center" gap={6}>
          <S.Text variant="body" size="sm" weight="semibold">{c.name}</S.Text>
          <S.Text variant="caption" tone="muted" size="xs">{`${c.type}${c.primaryKey?' · PK':''}`}</S.Text>
         </S.Stack>
         <S.Stack direction="row" align="end" gap={8} wrap>
          <FormField label={tr('Mode','方式')} width={130}>
           <S.Select size="sm" value={state.fields[c.name]?.mode??'value'} disabled={locked} options={modeOptions} onChange={value=>controller.edit(c.name,{mode:value as Field['mode']})}/>
          </FormField>
          <FormField label={tr('Type','类型')} width={120}>
           <S.Select
            size="sm"
            disabled={locked||state.fields[c.name]?.mode!=='value'}
            value={state.fields[c.name]?.type??'text'}
            options={[{value:'text',label:tr('Text','文本')},{value:'number',label:tr('Number','数字')}]}
            onChange={value=>controller.edit(c.name,{type:value as Field['type']})}
           />
          </FormField>
          <FormField label={tr('Value','值')} flex={1}>
           <S.Input size="sm" value={state.fields[c.name]?.value??''} disabled={locked||state.fields[c.name]?.mode!=='value'} onChange={value=>controller.edit(c.name,{value:value.slice(0,2048)})}/>
          </FormField>
         </S.Stack>
        </S.Stack>
       </S.Card>
      );
     })}
     {state.review ? (
      <S.Card padding={10}>
       <S.Stack direction="col" gap={8}>
        <SqlPreview label={tr('Reviewed INSERT SQL','待确认的 INSERT SQL')} sql={state.review.sql}/>
        <S.Stack direction="col" gap={4}>
         <S.Text variant="caption" tone="muted" size="xs" weight="medium">{tr('Bound values in order','按顺序绑定的值')}</S.Text>
         <CodeBlock code={JSON.stringify(state.review.parameters)} maxHeight={120}/>
         <S.Text variant="caption" tone="muted" size="xs">
          {`${tr('Automatic columns: ','自动生成列：')}${state.review.automaticColumns.join(', ')||tr('None','无')}`}
         </S.Text>
        </S.Stack>
       </S.Stack>
      </S.Card>
     ) : null}
    </S.Stack>
   ) : null}
   {state.notice ? <S.Text variant="caption" tone="muted" size="xs">{notices[state.notice]??notices.failed}</S.Text> : null}
   <S.Stack direction="row" align="center" justify="end" gap={6}>
    <S.Button variant="secondary" size="xs" disabled={locked} onClick={()=>{if(controller.cancel())onClose();}}>
     {tr(state.done?'Close':'Cancel',state.done?'关闭':'取消')}
    </S.Button>
    {!state.done ? (
     <>
      <S.Button variant="secondary" size="xs" disabled={state.busy!=='idle'} onClick={()=>void controller.preview()}>
       {tr('Preview INSERT','预览 INSERT')}
      </S.Button>
      <S.Button variant="primary" size="xs" disabled={state.busy!=='idle'||!state.review} onClick={()=>void controller.confirm()}>
       {tr('Confirm insert one row','确认插入 1 行')}
      </S.Button>
     </>
    ) : null}
   </S.Stack>
  </S.Stack>
 );
}
