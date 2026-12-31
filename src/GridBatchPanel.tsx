import * as S from '@netcatty/plugin-sdk/semantic';
import { Spacer, StatusBanner } from './ui/semanticKit';
import {acquireSchemaBusy,type SchemaBusyCallback} from './schemaBusy';
import React,{useEffect,useMemo,useRef,useSyncExternalStore} from 'react';
import type {WorkbenchContext} from './databaseClient';import type {DatabaseScalar,DatabaseSchemaResult,GridBatchReview} from './databaseTypes';
import {previewGridBatch,GridBatchError} from './gridBatchMutation';import {previewGridMutation} from './gridMutation';import {serialPreview} from './schemaPreviewQueue';import {SqlPreview} from './SqlPreview';
const chunks=(value:string)=>{const points=Array.from(value),parts:string[]=[];for(let i=0;i<points.length;i+=3900)parts.push(points.slice(i,i+3900).join(''));return parts.length?parts:[''];};
const fullText=(value:string)=>chunks(value).map((part,i)=><React.Fragment key={i}>{part}</React.Fragment>);
type API=Pick<WorkbenchContext['database'],'previewGridBatch'|'applyGridBatch'>;
export function gridBatchController(database:API,handleId:string,schema:DatabaseSchemaResult,table:string,columns:readonly string[],rows:readonly (readonly DatabaseScalar[])[],onApplied:()=>void,onBusyChange?:SchemaBusyCallback){
 let originals:Record<string,DatabaseScalar>[]=[];let eligibility='';
 try{const target=schema.tables.find(t=>t.name===table);if(!target||columns.length<1||columns.length>16||new Set(columns).size!==columns.length||columns.length!==target.columns.length||target.columns.some(c=>!columns.includes(c.name))||rows.length<1||rows.length>100)throw new GridBatchError('authority');
 if(!Array.isArray(target.foreignKeys)||schema.tables.some(t=>!Array.isArray(t.foreignKeys)))throw new GridBatchError('authority');
 if(target.foreignKeys.length||schema.tables.some(t=>t.foreignKeys!.some(f=>f.targetTable.toLowerCase()===table.toLowerCase()))){eligibility='foreign-key';throw new GridBatchError('authority');}
 originals=rows.map(row=>{if(row.length!==columns.length)throw new GridBatchError('authority');const original=Object.fromEntries(columns.map((name,i)=>[name,row[i]]));previewGridMutation({kind:'delete',table,original},schema);return original;});
 }catch{eligibility ||= 'authority';}
 let state={selected:[] as number[],page:0,busy:'idle' as 'idle'|'preview'|'apply',review:null as GridBatchReview|null,done:false,notice:eligibility};let disposed=false,epoch=0;const listeners=new Set<()=>void>();const emit=(patch:Partial<typeof state>)=>{if(!disposed){state={...state,...patch};listeners.forEach(fn=>fn());}};
 const errorCode=(e:unknown)=>{const code=e&&typeof e==='object'&&'code'in e?String(e.code):'';return ['draft','duplicate','budget','authority','review','conflict','constraint','cancelled','protection','table','columns','primary-key','value','stale'].includes(code)?code:'failed';};
 return {getSnapshot:()=>state,subscribe(fn:()=>void){listeners.add(fn);return()=>{listeners.delete(fn);};},originals,eligible:!eligibility,
 toggle(index:number){if(disposed||eligibility||state.busy!=='idle'||state.done||!Number.isInteger(index)||index<0||index>=originals.length)return;const next=state.selected.includes(index)?state.selected.filter(i=>i!==index):[...state.selected,index].sort((a,b)=>a-b);if(next.length>10){emit({notice:'limit'});return;}epoch++;emit({selected:next,review:null,notice:''});},
 page(value:number){if(disposed||state.busy!=='idle'||!Number.isInteger(value))return;emit({page:Math.max(0,Math.min(Math.ceil(originals.length/6)-1,value))});},
 cancel(){if(state.busy!=='idle')return false;epoch++;emit({review:null});return true;},
 async preview(){if(disposed||eligibility||state.busy!=='idle'||state.done)return;let plan:ReturnType<typeof previewGridBatch>;try{plan=previewGridBatch({table,rows:state.selected.map(i=>({kind:'delete',table,original:originals[i]}))},schema);}catch(e){emit({notice:errorCode(e)});return;}const op=++epoch;emit({busy:'preview',review:null,notice:''});let release=()=>{};try{release=acquireSchemaBusy(onBusyChange);const review=await serialPreview(database,handleId,()=>{if(disposed||op!==epoch)throw new GridBatchError('cancelled');return database.previewGridBatch({handleId,draft:plan.draft});});if(disposed||op!==epoch)return;if(review.kind!=='grid-batch'||review.handleId!==handleId||!review.token||JSON.stringify(review.plan)!==JSON.stringify(plan))throw new GridBatchError('review');emit({review:structuredClone(review),notice:'ready'});}catch(e){if(op===epoch)emit({notice:errorCode(e)});}finally{emit({busy:'idle'});release();}},
 async confirm(){if(disposed||state.busy!=='idle'||!state.review||state.done)return;const review=state.review;emit({busy:'apply',review:null,notice:''});let release=()=>{};try{release=acquireSchemaBusy(onBusyChange);const result=await database.applyGridBatch({handleId,review});if(disposed)return;if(result.changes!==review.plan.rowCount)throw new GridBatchError('review');emit({done:true,notice:'done'});try{onApplied();}catch{emit({notice:'refresh'});}}catch(e){emit({notice:errorCode(e)});}finally{emit({busy:'idle'});release();}},
 dispose(){disposed=true;epoch++;state={...state,review:null};listeners.clear();}
 };
}
export function GridBatchPanel({context,handleId,schema,table,columns,rows,onApplied,onClose,onBusyChange}:{context:WorkbenchContext;handleId:string;schema:DatabaseSchemaResult;table:string;columns:readonly string[];rows:readonly (readonly DatabaseScalar[])[];onApplied:()=>void;onClose:()=>void;onBusyChange?:SchemaBusyCallback}){
 const callbacks=useRef({onApplied,onBusyChange});callbacks.current={onApplied,onBusyChange};const controller=useMemo(()=>gridBatchController(context.database,handleId,schema,table,columns,rows,()=>callbacks.current.onApplied(),(v,owner)=>callbacks.current.onBusyChange?.(v,owner)),[context.database,handleId,table]);useEffect(()=>()=>controller.dispose(),[controller]);const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot),locked=state.busy!=='idle';const zh=context.environment.locale.toLowerCase().startsWith('zh'),tr=(en:string,cn:string)=>zh?cn:en;
 const notices:Record<string,string>={'foreign-key':tr('Batch deletion does not yet support tables participating in foreign keys. Use a supported table; no deletion occurred.','批量删除暂不支持参与外键关系的表。请选择受支持的表，尚未删除任何数据。'),authority:tr('Requires complete returned rows from a supported ordinary table with reliable primary keys.','需要支持的普通表、可靠主键及完整返回行。'),limit:tr('Select at most 10 rows.','最多选择 10 行。'),draft:tr('Select 1–10 rows before preview.','预览前请选择 1–10 行。'),ready:tr('Review every statement and bound value. No deletion yet.','请审阅所有语句及绑定值，尚未删除。'),done:tr('Selected rows deleted atomically. Results cleared; nothing queried automatically.','所选行已原子删除，旧结果已清除，未自动查询。'),refresh:tr('Deletion committed, but view refresh failed. Do not repeat; inspect the table.','删除已提交，但界面刷新失败。不要重复删除，请检查表。'),conflict:tr('Original rows changed or no longer match. No batch committed.','原始行已变化或不再匹配，批次未提交。'),constraint:tr('A constraint or execution check failed; the batch was rolled back.','约束或执行检查失败，批次已回滚。'),protection:tr('Database protection failed; the session was closed or refused. Check before retrying.','数据库保护失败，会话已关闭或操作被拒绝，重试前请检查。'),review:tr('Review is changed, invalid or consumed. Check the table and preview again.','审阅已变化、无效或已使用，请检查表并重新预览。'),stale:tr('Connection or schema changed. Reload and preview again.','连接或结构已变化，请重新加载并预览。'),budget:tr('The batch exceeds workspace limits. Select fewer rows.','批次超出工作区限制，请减少所选行。'),duplicate:tr('Returned rows contain duplicate primary keys. Reload the table.','返回行存在重复主键，请重新加载表。'),cancelled:tr('Batch cancelled before commit.','批次在提交前取消。'),failed:tr('Cannot confirm the operation outcome. Inspect the table before retrying.','无法确认操作结果，重试前请检查表。')};for(const c of ['table','columns','primary-key','value'])notices[c]=notices.authority;
 const pkNames=(schema.tables.find(t=>t.name===table)?.columns??[]).filter(c=>c.primaryKey).map(c=>c.name);
 const concise=(value:string,limit=90)=>{const points=Array.from(value);return points.length>limit?points.slice(0,limit).join('')+'…':value;};
 const identity=(original:Record<string,DatabaseScalar>)=>concise(pkNames.map(name=>`${name}: ${JSON.stringify(original[name])}`).join(' · '),180);
 const sameSql=state.review?.plan.steps.every(step=>step.sql===state.review!.plan.steps[0].sql)??false;
 return (
  <S.Stack direction="col" gap={10}>
   <S.Stack direction="col" gap={2}>
    <S.Stack direction="row" align="center" gap={6}>
     <S.Text variant="h2" size="md" weight="semibold">{tr('Batch delete','批量删除')}</S.Text>
     <S.Badge tone="muted" variant="soft" size="xs">{table}</S.Badge>
    </S.Stack>
    <S.Text variant="caption" tone="muted" size="xs">{tr('Select up to 10 returned rows. Preview, then delete in one atomic batch.','选择最多 10 条返回行，审阅后一次原子删除。')}</S.Text>
   </S.Stack>
   {!state.done && controller.eligible ? (
    <S.Stack direction="col" gap={8}>
     <S.Stack direction="row" align="center" gap={8}>
      <S.Text variant="body" size="sm" weight="semibold">{`${tr('Selected','已选择')}: ${state.selected.length} / 10`}</S.Text>
      <Spacer />
      <S.Text variant="caption" tone="muted" size="xs">{`${state.page+1} / ${Math.ceil(controller.originals.length/6)}`}</S.Text>
     </S.Stack>
     <S.Stack direction="col" gap={6}>
      {controller.originals.slice(state.page*6,state.page*6+6).map((original,offset)=>{
       const index=state.page*6+offset;
       const fields=Object.entries(original).filter(([name])=>!pkNames.includes(name)).slice(0,2);
       return (
        <S.Card key={index} padding={8}>
         <S.Stack direction="col" gap={6}>
          <S.Checkbox
           label={identity(original)}
           checked={state.selected.includes(index)}
           disabled={locked||(state.selected.length===10&&!state.selected.includes(index))}
           onChange={()=>controller.toggle(index)}
          />
          {fields.length > 0 && (
           <S.Stack direction="row" align="center" gap={8} wrap>
            {fields.map(([name,value])=>(
             <S.Text key={name} variant="caption" tone="muted" size="xs">
              {`${name}: ${concise(JSON.stringify(value))}`}
             </S.Text>
            ))}
           </S.Stack>
          )}
          <S.Collapsible title={tr(`Original returned row ${index + 1}`, `原始返回行 ${index + 1}`)}>
           <S.ScrollArea axis="both" layout={{maxHeight:160,p:8,surface:'subtle',border:'all',radius:'md'}}>
            <S.Text variant="mono" size="xs" selectable>{fullText(JSON.stringify(original))}</S.Text>
           </S.ScrollArea>
          </S.Collapsible>
         </S.Stack>
        </S.Card>
       );
      })}
     </S.Stack>
     {controller.originals.length>6 ? (
      <S.Stack direction="row" align="center" gap={6}>
       <S.Button variant="secondary" size="xs" disabled={locked||state.page===0} onClick={()=>controller.page(state.page-1)}>
        {tr('Previous rows','上一页行')}
       </S.Button>
       <S.Button variant="secondary" size="xs" disabled={locked||(state.page+1)*6>=controller.originals.length} onClick={()=>controller.page(state.page+1)}>
        {tr('Next rows','下一页行')}
       </S.Button>
      </S.Stack>
     ) : null}
     {state.review ? (
      <S.Card padding={10} tone="danger">
       <S.Stack direction="col" gap={8}>
        <StatusBanner
         tone="danger"
         message={tr(`Permanently delete exactly ${state.review.plan.rowCount} reviewed rows?`,`永久删除已审阅的 ${state.review.plan.rowCount} 行？`)}
        />
        {sameSql ? (
         <>
          <SqlPreview sql={state.review.plan.steps[0].sql} label={tr('Batch SQL 1','批次 SQL 1')}/>
          <S.Text variant="caption" tone="muted" size="xs">
           {tr('The same statement runs once per parameter row below, within one transaction.','同一语句按下列每行参数各执行一次，全部位于同一事务。')}
          </S.Text>
         </>
        ) : null}
        <S.Stack direction="col" gap={6}>
         {state.review.plan.steps.map((step,i)=>(
          <S.Stack key={i} direction="col" gap={4}>
           <S.Text variant="body" size="xs" weight="semibold">{identity(step.draft.original)}</S.Text>
           {!sameSql ? <SqlPreview sql={step.sql} label={tr(`Batch SQL ${i+1}`,`批次 SQL ${i+1}`)}/> : null}
           <S.ScrollArea axis="both" layout={{maxHeight:100,p:8,surface:'subtle',border:'all',radius:'md'}}>
            <S.Text variant="mono" size="xs" selectable>{fullText(JSON.stringify(step.parameters))}</S.Text>
           </S.ScrollArea>
          </S.Stack>
         ))}
        </S.Stack>
       </S.Stack>
      </S.Card>
     ) : null}
    </S.Stack>
   ) : null}
   {notices[state.notice] ? <S.Text variant="caption" tone="muted" size="xs">{notices[state.notice]}</S.Text> : null}
   <S.Stack direction="row" align="center" justify="end" gap={6}>
    <S.Button variant="secondary" size="xs" disabled={locked} onClick={()=>{if(controller.cancel())onClose();}}>
     {tr(state.done?'Close':'Cancel',state.done?'关闭':'取消')}
    </S.Button>
    {!state.done && controller.eligible ? (
     <>
      <S.Button variant="secondary" size="xs" disabled={locked||!state.selected.length} onClick={()=>void controller.preview()}>
       {tr('Preview batch deletion','预览批量删除')}
      </S.Button>
      <S.Button variant="destructive" size="xs" disabled={locked||!state.review} onClick={()=>void controller.confirm()}>
       {tr('Confirm batch deletion','确认批量删除')}
      </S.Button>
     </>
    ) : null}
   </S.Stack>
  </S.Stack>
 );
}
