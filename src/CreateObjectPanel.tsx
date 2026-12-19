import * as S from '@netcatty/plugin-sdk/semantic';
import type {SchemaBusyCallback} from './schemaBusy';
import React,{useCallback,useState,useRef} from 'react';
import {CreateTable} from './CreateTable';import {CreateView} from './CreateView';
import type {WorkbenchContext} from './databaseClient';import type {DatabaseSchemaResult} from './databaseTypes';
export function CreateObjectPanel({context,handleId,schema,canTable,canView,onApplied,onClose,onBusyChange}:{context:WorkbenchContext;handleId:string;schema:DatabaseSchemaResult;canTable:boolean;canView:boolean;onApplied:(schema:DatabaseSchemaResult)=>void;onClose:()=>void;onBusyChange:SchemaBusyCallback}){
 const [mode,setMode]=useState<'table'|'view'>(canTable?'table':'view');const [busy,setBusy]=useState(false);const leases=useRef(new Set<symbol>()),legacy=useRef(Symbol());const reportBusy=useCallback((value:boolean,owner=legacy.current)=>{if(value)leases.current.add(owner);else leases.current.delete(owner);setBusy(leases.current.size>0);onBusyChange(value,owner);},[onBusyChange]);const zh=context.environment.locale.toLowerCase().startsWith('zh');
 const items=[...(canTable?[{id:'table',label:zh?'表':'Table',disabled:busy}]:[]),...(canView?[{id:'view',label:zh?'视图':'View',disabled:busy}]:[])];
 return (
  <S.Stack direction="col" gap={10}>
   {items.length > 0 && (
    <S.Tabs
     variant="pill"
     value={mode}
     items={items}
     onChange={id=>{if(!busy)setMode(id as 'table'|'view');}}
    />
   )}
   {mode==='table'&&canTable?<CreateTable context={context} handleId={handleId} onCreated={onApplied} onClose={onClose} onBusyChange={reportBusy}/>:mode==='view'&&canView?<CreateView database={context.database} handleId={handleId} schema={schema} locale={context.environment.locale} onApplied={onApplied} onClose={onClose} onBusyChange={reportBusy}/>:null}
  </S.Stack>
 );
}
