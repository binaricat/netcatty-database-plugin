import * as S from '@netcatty/plugin-sdk/semantic';
import type {SchemaBusyCallback} from './schemaBusy';
import React,{useCallback,useState,useRef} from 'react';import {CreateIndex} from './CreateIndex';import {DropIndex} from './DropIndex';import type {WorkbenchContext} from './databaseClient';import type {DatabaseSchemaResult} from './databaseTypes';
export function IndexPanel({context,handleId,schema,canCreate,canDrop,onApplied,onClose,onBusyChange}:{context:WorkbenchContext;handleId:string;schema:DatabaseSchemaResult;canCreate:boolean;canDrop:boolean;onApplied:(schema:DatabaseSchemaResult)=>void;onClose:()=>void;onBusyChange?:SchemaBusyCallback}){
 const [choice,setChoice]=useState<'create'|'drop'>(canCreate?'create':'drop'),[busy,setBusy]=useState(false);const leases=useRef(new Set<symbol>()),legacy=useRef(Symbol());const reportBusy=useCallback((value:boolean,owner=legacy.current)=>{if(value)leases.current.add(owner);else leases.current.delete(owner);setBusy(leases.current.size>0);onBusyChange?.(value,owner);},[onBusyChange]);const zh=context.environment.locale.toLowerCase().startsWith('zh');const mode=choice==='create'&&canCreate?'create':canDrop?'drop':'create';
 const items=[...(canCreate?[{id:'create',label:zh?'创建索引':'Create index',disabled:busy}]:[]),...(canDrop?[{id:'drop',label:zh?'删除索引':'Remove index',disabled:busy}]:[])];
 return (
  <S.Stack direction="col" gap={10}>
   {items.length > 0 && (
    <S.Tabs
     variant="pill"
     value={mode}
     items={items}
     onChange={id=>{if(!busy)setChoice(id as 'create'|'drop');}}
    />
   )}
   {mode==='create'&&canCreate?<CreateIndex context={context} handleId={handleId} schema={schema} onCreated={onApplied} onClose={onClose} onBusyChange={reportBusy}/>:mode==='drop'&&canDrop?<DropIndex context={context} handleId={handleId} schema={schema} onApplied={onApplied} onClose={onClose} onBusyChange={reportBusy}/>:null}
  </S.Stack>
 );
}
