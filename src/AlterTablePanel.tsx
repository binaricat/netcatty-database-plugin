import * as S from '@netcatty/plugin-sdk/semantic';
import type {SchemaBusyCallback} from './schemaBusy';
import React,{useState,useCallback,useRef} from 'react';
import {DropColumn} from './DropColumn';
import {AddColumn} from './AddColumn';import {RenameColumn} from './RenameColumn';import {RenameTable} from './RenameTable';
import type {WorkbenchContext} from './databaseClient';import type {DatabaseSchemaResult} from './databaseTypes';
export function AlterTablePanel({context,handleId,schema,canAdd,canRename,canRenameTable=false,canDrop=false,onApplied,onClose,onBusyChange}:{context:WorkbenchContext;handleId:string;schema:DatabaseSchemaResult;canAdd:boolean;canRename:boolean;canRenameTable?:boolean;canDrop?:boolean;onApplied:(schema:DatabaseSchemaResult)=>void;onClose:()=>void;onBusyChange?:SchemaBusyCallback}){
 const [choice,setChoice]=useState<'add'|'rename'|'table'|'drop'>(canAdd?'add':canRename?'rename':'table');const [busy,setBusy]=useState(false);
 const leases=useRef(new Set<symbol>()),legacy=useRef(Symbol());const reportBusy=useCallback((value:boolean,owner=legacy.current)=>{if(value)leases.current.add(owner);else leases.current.delete(owner);setBusy(leases.current.size>0);onBusyChange?.(value,owner);},[onBusyChange]);const zh=context.environment.locale.toLowerCase().startsWith('zh');
 const choices=[...(canAdd?[{id:'add' as const,label:zh?'添加列':'Add column'}]:[]),...(canRename?[{id:'rename' as const,label:zh?'重命名列':'Rename column'}]:[]),...(canRenameTable?[{id:'table' as const,label:zh?'重命名表':'Rename table'}]:[]),...(canDrop?[{id:'drop' as const,label:zh?'删除列':'Drop column'}]:[])];const mode=choices.some(c=>c.id===choice)?choice:choices[0]?.id;
 return (
  <S.Stack direction="col" gap={10}>
   {choices.length > 0 && (
    <S.Tabs
     variant="pill"
     value={mode}
     items={choices.map(c=>({id:c.id,label:c.label,disabled:busy}))}
     onChange={id=>{if(!busy)setChoice(id as typeof choice);}}
    />
   )}
   {mode==='add'?<AddColumn context={context} handleId={handleId} schema={schema} onApplied={onApplied} onClose={onClose} onBusyChange={reportBusy}/>:mode==='rename'?<RenameColumn context={context} handleId={handleId} schema={schema} onApplied={onApplied} onClose={onClose} onBusyChange={reportBusy}/>:mode==='table'?<RenameTable database={context.database} handleId={handleId} schema={schema} locale={context.environment.locale} onApplied={onApplied} onClose={onClose} onBusyChange={reportBusy}/>:mode==='drop'?<DropColumn database={context.database} handleId={handleId} schema={schema} locale={context.environment.locale} onApplied={onApplied} onClose={onClose} onBusyChange={reportBusy}/>:null}
  </S.Stack>
 );
}
