import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderSemantic} from './_semanticTestHelper';
import type {PluginContext} from '@netcatty/plugin-sdk';
import {AgentAssistant} from '../src/AgentAssistant';
import {translator} from '../src/i18n';
test('Agent panel initial render never invokes host permissions, discovery or model',()=>{
 let calls=0;
 const agent=new Proxy({}, {get(){return ()=>{calls++;throw new Error('Unexpected host call');};}});
 const context={agent,enabledFeatures:new Set(['ai.agent-sessions'])} as unknown as PluginContext;
 const tree=renderSemantic(React.createElement(AgentAssistant,{context,schema:null,sql:'SELECT 1',label:'Sample',disabled:false,insert:()=>assert.fail('Never execute or insert at mount'),t:translator('en')}));
 assert.equal(calls,0);assert.match(tree.text,/Check Agent backends/);assert.match(tree.text,/tools are disabled/);assert.match(tree.text,/Conversation history is stored by the host/);
});
test('unsupported host exposes unavailability without calling APIs',()=>{
 const context={enabledFeatures:new Set(),agent:{}} as unknown as PluginContext;
 const tree=renderSemantic(React.createElement(AgentAssistant,{context,schema:null,sql:'',label:'',disabled:false,insert:()=>{},t:translator('en')}));
 assert.match(tree.text,/Agent unavailable on this host/);assert.ok(tree.findAll('Button').some((b)=>b.props.disabled===true));
});
