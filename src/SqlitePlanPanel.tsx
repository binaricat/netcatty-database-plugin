import * as S from '@netcatty/plugin-sdk/semantic';
import { FormField } from './ui/semanticKit';
import React,{useEffect,useMemo,useRef,useSyncExternalStore} from 'react';
import type {DatabaseSchemaResult} from './databaseTypes';
import {buildSqliteExplainSource,parseSqliteExplainNodes,SqliteExplainError,type SqliteExplainDraft,type explainSqliteProjection} from './sqliteExplainPlan';
import {acquireSchemaBusy,type SchemaBusyCallback} from './schemaBusy';import {SqlPreview} from './SqlPreview';
type Plan=ReturnType<typeof explainSqliteProjection>;
const chunks=(value:string)=>{const parts:string[]=[];for(let i=0;i<value.length;i+=3900)parts.push(value.slice(i,i+3900));return parts.map((part,i)=><React.Fragment key={i}>{part}</React.Fragment>);};
export interface SqlitePlanClient {explainProjection(request:{handleId:string;draft:SqliteExplainDraft}):Promise<Plan>}
type Form={columns:string[];whereColumn:string;operator:'='|'<'|'>'|'IS';value:string;valueType:'text'|'number'|'null';orderColumn:string;direction:'ASC'|'DESC'};
type State={form:Form;result:Plan|null;busy:boolean;notice:string};
export function sqlitePlanController(database:SqlitePlanClient,handleId:string,schema:DatabaseSchemaResult,table:string,onBusyChange?:SchemaBusyCallback){
 const source=schema.tables.find(t=>t.kind==='table'&&t.name===table),columns=structuredClone(source?.columns??[]);let state:State={form:{columns:columns.map(c=>c.name),whereColumn:'',operator:'=',value:'',valueType:'text',orderColumn:'',direction:'ASC'},result:null,busy:false,notice:''},epoch=0,disposed=false;const listeners=new Set<()=>void>();const emit=(patch:Partial<State>)=>{if(!disposed){state={...state,...patch};listeners.forEach(fn=>fn());}};
 return {columns,getSnapshot:()=>state,subscribe(fn:()=>void){listeners.add(fn);return()=>{listeners.delete(fn);};},
 edit(patch:Partial<Form>){if(disposed||state.busy)return;epoch++;emit({form:{...state.form,...patch},result:null,notice:''});},
 cancel(){if(disposed)return false;epoch++;emit({busy:false,result:null,notice:''});return true;},
 async estimate(){if(disposed||state.busy)return;const op=++epoch;emit({busy:true,result:null,notice:''});let release=()=>{};try{release=acquireSchemaBusy(onBusyChange);const f=state.form;if(!source||!f.columns.length||f.columns.some(n=>!columns.some(c=>c.name===n))||f.whereColumn&&!columns.some(c=>c.name===f.whereColumn)||f.orderColumn&&!columns.some(c=>c.name===f.orderColumn))throw new SqliteExplainError('column');let value:string|number|null=f.value;if(f.valueType==='null')value=null;else if(f.valueType==='number'){if(!f.value.trim())throw new SqliteExplainError('input');value=Number(f.value);if(!Number.isFinite(value))throw new SqliteExplainError('input');}
 const draft:SqliteExplainDraft={table,columns:[...f.columns],where:f.whereColumn?[{column:f.whereColumn,operator:f.operator,value}]:[],orderBy:f.orderColumn?[{column:f.orderColumn,direction:f.direction}]:[],limit:100};const expected=buildSqliteExplainSource(draft);const result=await database.explainProjection({handleId,draft});if(disposed||op!==epoch)return;
 if(result.estimatedOnly!==true||result.scope!=='structured-single-table-projection'||result.sourceSql!==expected.sourceSql||JSON.stringify(result.parameters)!==JSON.stringify(expected.parameters)||!Number.isSafeInteger(result.schemaRevision))throw new SqliteExplainError('plan');parseSqliteExplainNodes(result.nodes.map(n=>[n.id,n.parent,n.auxiliary,n.detail]));emit({result:structuredClone(result),notice:'ready'});
 }catch(error){if(op===epoch)emit({notice:error instanceof SqliteExplainError?error.code:'engine'});}finally{if(op===epoch)emit({busy:false});release();}},
 dispose(){disposed=true;epoch++;listeners.clear();}
 };
}
export function SqlitePlanPanel({database,handleId,schema,table,locale='en',onClose,onBusyChange}:{database:SqlitePlanClient;handleId:string;schema:DatabaseSchemaResult;table:string;locale?:string;onClose:()=>void;onBusyChange?:SchemaBusyCallback}){
 const refs=useRef(onBusyChange);refs.current=onBusyChange;const c=useMemo(()=>sqlitePlanController(database,handleId,schema,table,(busy,owner)=>refs.current?.(busy,owner)),[database,handleId,table]);useEffect(()=>()=>c.dispose(),[c]);const s=useSyncExternalStore(c.subscribe,c.getSnapshot,c.getSnapshot),f=s.form,zh=locale.toLowerCase().startsWith('zh'),tr=(en:string,cn:string)=>zh?cn:en;
 const messages:Record<string,string>={ready:tr('Estimated plan only. The generated query was not executed.','仅估计计划，未执行生成的查询。'),input:tr('Check the filter value and options.','请检查过滤值和选项。'),column:tr('Select 1–32 existing table columns.','请选择 1–32 个表中已有列。'),table:tr('Only supported ordinary tables can be planned.','仅支持普通表的计划分析。'),protection:tr('Database protection is unavailable. Check the connection.','数据库保护不可用，请检查连接。'),budget:tr('The request or plan exceeds limits.','请求或计划超出预算。'),plan:tr('The returned plan could not be validated.','返回的计划无法验证。'),engine:tr('Cannot estimate this query safely.','无法安全估计该查询。')};
 const colOptions=c.columns.map(col=>({value:col.name,label:col.name}));
 const nodes=s.result?.nodes??[];const ordered:Array<{node:Plan['nodes'][number];depth:number}>=[];const walk=(parent:number,depth:number)=>{for(const node of nodes.filter(n=>n.parent===parent)){ordered.push({node,depth});walk(node.id,depth+1);}};walk(0,0);
 return (
  <S.Stack direction="col" gap={10}>
   <S.Stack direction="col" gap={2}>
    <S.Text variant="h2" size="md" weight="semibold">{`${tr('Estimated plan','估计计划')} · ${table}`}</S.Text>
    <S.Text variant="caption" tone="muted" size="xs">
     {tr('Generated single-table query only, up to 100 rows. No query execution or measured timing.','仅分析生成的单表查询，最多 100 行；不执行查询，也不测量实际耗时。')}
    </S.Text>
   </S.Stack>
   <S.Collapsible title={`${tr('Projected columns','投影列')} · ${f.columns.length}`}>
    <S.ScrollArea axis="y" layout={{maxHeight:180,p:8,surface:'subtle',border:'all',radius:'md'}}>
     <S.Stack direction="col" gap={6}>
      {c.columns.map(col=>(
       <S.Checkbox
        key={col.name}
        label={col.name}
        checked={f.columns.includes(col.name)}
        disabled={s.busy}
        onChange={()=>c.edit({columns:c.columns.filter(x=>x.name===col.name?!f.columns.includes(col.name):f.columns.includes(x.name)).map(x=>x.name)})}
       />
      ))}
     </S.Stack>
    </S.ScrollArea>
   </S.Collapsible>
   <S.Stack direction="row" align="end" gap={8} wrap>
    <FormField label={tr('Filter (optional)','过滤（可选）')} flex={1}>
     <S.Select size="sm" disabled={s.busy} value={f.whereColumn} options={[{value:'',label:tr('No filter','不过滤')},...colOptions]} onChange={value=>c.edit({whereColumn:value})}/>
    </FormField>
    <FormField label={tr('Order (optional)','排序（可选）')} flex={1}>
     <S.Select size="sm" disabled={s.busy} value={f.orderColumn} options={[{value:'',label:tr('No ordering','不排序')},...colOptions]} onChange={value=>c.edit({orderColumn:value})}/>
    </FormField>
   </S.Stack>
   {f.whereColumn ? (
    <S.Stack direction="row" align="end" gap={8} wrap>
     <FormField label={tr('Operator','运算符')} width={100}>
      <S.Select size="sm" disabled={s.busy} value={f.operator} options={(['=','<','>','IS'] as const).map(op=>({value:op,label:op}))} onChange={value=>c.edit({operator:value as Form['operator']})}/>
     </FormField>
     <FormField label={tr('Value type','值类型')} width={120}>
      <S.Select size="sm" disabled={s.busy} value={f.valueType} options={[{value:'text',label:tr('Text','文本')},{value:'number',label:tr('Number','数字')},{value:'null',label:'NULL'}]} onChange={value=>c.edit({valueType:value as Form['valueType']})}/>
     </FormField>
     {f.valueType!=='null' ? (
      <FormField label={tr('Filter value','过滤值')} flex={1}>
       <S.Input size="sm" value={f.value} disabled={s.busy} onChange={value=>c.edit({value:value.slice(0,2048)})}/>
      </FormField>
     ) : null}
    </S.Stack>
   ) : null}
   {f.orderColumn ? (
    <FormField label={tr('Direction','方向')} width={140}>
     <S.Select size="sm" value={f.direction} disabled={s.busy} options={[{value:'ASC',label:'ASC'},{value:'DESC',label:'DESC'}]} onChange={value=>c.edit({direction:value as Form['direction']})}/>
    </FormField>
   ) : null}
   {s.result ? (
    <S.Card padding={10}>
     <S.Stack direction="col" gap={8}>
      <SqlPreview sql={s.result.sourceSql} label={tr('Generated SQL (not executed)','生成的 SQL（未执行）')}/>
      <S.Stack direction="col" gap={4}>
       <S.Text variant="caption" tone="muted" size="xs" weight="medium">{tr('Bound parameters','绑定参数')}</S.Text>
       <S.ScrollArea axis="both" layout={{maxHeight:100,p:8,surface:'subtle',border:'all',radius:'md'}}>
        <S.Text variant="mono" size="xs" selectable>{chunks(JSON.stringify(s.result.parameters))}</S.Text>
       </S.ScrollArea>
      </S.Stack>
      <S.Text variant="h3" size="sm" weight="semibold">{tr('Estimated plan tree','估计计划树')}</S.Text>
      <S.ScrollArea axis="y" layout={{maxHeight:300}}>
       <S.Stack direction="col" gap={6}>
        {ordered.map(({node,depth})=>(
         <S.Stack key={node.id} direction="col" gap={2} layout={{pl:depth*16}}>
          <S.Text variant="caption" tone="muted" size="xs">{`ID ${node.id} · parent ${node.parent}`}</S.Text>
          <S.Box surface="subtle" border="all" radius="sm" layout={{p:6}}>
           <S.Text variant="mono" size="xs" selectable>{node.detail}</S.Text>
          </S.Box>
         </S.Stack>
        ))}
       </S.Stack>
      </S.ScrollArea>
      <S.Collapsible title={tr('Raw plan rows (auxiliary is not cost)','原始计划行（auxiliary 不是成本）')}>
       <S.ScrollArea axis="both" layout={{maxHeight:200,p:8,surface:'subtle',border:'all',radius:'md'}}>
        <S.Text variant="mono" size="xs" selectable>
         {nodes.map(n=><React.Fragment key={n.id}>{chunks(JSON.stringify(n))}{'\n'}</React.Fragment>)}
        </S.Text>
       </S.ScrollArea>
      </S.Collapsible>
     </S.Stack>
    </S.Card>
   ) : null}
   {messages[s.notice] ? <S.Text variant="caption" tone="muted" size="xs">{messages[s.notice]}</S.Text> : null}
   <S.Stack direction="row" align="center" justify="end" gap={6}>
    <S.Button variant="secondary" size="xs" onClick={()=>{if(c.cancel())onClose();}}>
     {tr('Close','关闭')}
    </S.Button>
    <S.Button variant="primary" size="xs" disabled={s.busy||!f.columns.length||f.columns.length>32} onClick={()=>void c.estimate()}>
     {tr('Estimate plan','估计计划')}
    </S.Button>
   </S.Stack>
  </S.Stack>
 );
}
