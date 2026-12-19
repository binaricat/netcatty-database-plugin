import * as S from '@netcatty/plugin-sdk/semantic';
import React,{useEffect,useMemo,useSyncExternalStore} from 'react';
import {formatSqliteWhitespace,SqlFormatError} from './sqlFormat';
import {SqlPreview} from './SqlPreview';
type State={review:{original:string;formatted:string}|null;undo:{original:string;formatted:string}|null;notice:string};
/** Editing-only controller. No database calls, clipboard, caret or execution APIs. */
export function sqlFormatController(){let state:State={review:null,undo:null,notice:''},disposed=false;const listeners=new Set<()=>void>();const emit=(patch:Partial<State>)=>{if(disposed)return;state={...state,...patch};listeners.forEach(fn=>fn());};return {
 getSnapshot:()=>state,subscribe(fn:()=>void){listeners.add(fn);return()=>{listeners.delete(fn);};},
 observe(sql:string){if(state.review&&state.review.original!==sql||state.undo&&state.undo.formatted!==sql)emit({review:null,undo:null,notice:''});},
 preview(sql:string,blocked=false){if(disposed||blocked)return;try{const formatted=formatSqliteWhitespace(sql);emit({review:formatted===sql?null:{original:sql,formatted},undo:null,notice:formatted===sql?'unchanged':''});}catch(error){emit({review:null,notice:error instanceof SqlFormatError?error.code:'unsupported'});}},
 apply(sql:string,blocked=false):string|undefined{if(disposed||blocked)return;const review=state.review;if(!review||review.original!==sql){emit({review:null,notice:'stale'});return;}emit({review:null,undo:review,notice:'applied'});return review.formatted;},
 undo(sql:string,blocked=false):string|undefined{if(disposed||blocked)return;const prior=state.undo;if(!prior||prior.formatted!==sql){emit({undo:null,notice:'stale'});return;}emit({review:null,undo:null,notice:'undone'});return prior.original;},
 cancel(){emit({review:null,notice:''});},dispose(){disposed=true;listeners.clear();state={review:null,undo:null,notice:''};}
};}
export function SqlFormatControls({sql,scope,disabled,composing,onChange,locale}:{sql:string;scope:string;disabled:boolean;composing:boolean;onChange:(value:string)=>void;locale:string}){
 const controller=useMemo(()=>sqlFormatController(),[scope]);useEffect(()=>()=>controller.dispose(),[controller]);useEffect(()=>controller.observe(sql),[controller,sql]);const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot);const zh=locale.toLowerCase().startsWith('zh'),tr=(en:string,cn:string)=>zh?cn:en;const blocked=disabled||composing;
 const notices:Record<string,string>={unchanged:tr('No whitespace changes needed.','无需调整空白。'),applied:tr('Whole SQL formatted. Nothing executed.','已格式化整段 SQL，未执行。'),undone:tr('Original SQL restored.','已还原原始 SQL。'),stale:tr('SQL changed; prepare a new preview.','SQL 已变化，请重新预览。'),budget:tr('Formatting exceeds the bounded text or token limit. SQL unchanged.','格式化超出文本或词法预算，SQL 未改变。'),incomplete:tr('SQL contains incomplete quotes, comments or parentheses. SQL unchanged.','SQL 引号、注释或括号不完整，未改变原文。'),input:tr('Unsupported text encoding. SQL unchanged.','文本编码不受支持，SQL 未改变。'),unsupported:tr('This conservative SQLite formatter cannot format this syntax. SQL unchanged.','保守 SQLite 格式化器暂不支持此语法，SQL 未改变。'),invariant:tr('Formatting would change SQL tokens. Original text retained.','格式化可能改变 SQL 词法，已保留原文。')};
 return (
  <S.Stack direction="col" gap={8}>
   <S.Stack direction="row" align="center" gap={6} wrap>
    <S.Button variant="secondary" size="xs" disabled={blocked||!sql.trim()} onClick={()=>controller.preview(sql,blocked)}>
     {tr('Format whole SQL','格式化整段 SQL')}
    </S.Button>
    {state.undo && (
     <S.Button variant="secondary" size="xs" disabled={blocked||state.undo.formatted!==sql} onClick={()=>{const value=controller.undo(sql,blocked);if(value!==undefined)onChange(value);}}>
      {tr('Undo formatting','撤销格式化')}
     </S.Button>
    )}
    {state.notice ? <S.Text variant="caption" tone="muted" size="xs">{notices[state.notice]??''}</S.Text> : null}
   </S.Stack>
   {state.review && (
    <S.Card padding={10}>
     <S.Stack direction="col" gap={8}>
      <S.Text variant="caption" tone="muted" size="xs">
       {tr('Whole document, whitespace only. No selection formatting or execution. Unaliased expression column labels may change.','仅调整整段文本空白，不处理选区、不执行 SQL。未指定别名的表达式列名可能变化。')}
      </S.Text>
      <SqlPreview segmentBudget={24} sql={state.review.formatted} label={tr('Whole SQL formatting preview','整段 SQL 格式化预览')}/>
      <S.Stack direction="row" align="center" gap={6}>
       <S.Button variant="primary" size="xs" disabled={blocked||state.review.original!==sql} onClick={()=>{const value=controller.apply(sql,blocked);if(value!==undefined)onChange(value);}}>
        {tr('Apply formatting','应用格式化')}
       </S.Button>
       <S.Button variant="secondary" size="xs" disabled={blocked} onClick={()=>controller.cancel()}>
        {tr('Cancel formatting','取消格式化')}
       </S.Button>
      </S.Stack>
     </S.Stack>
    </S.Card>
   )}
  </S.Stack>
 );
}
