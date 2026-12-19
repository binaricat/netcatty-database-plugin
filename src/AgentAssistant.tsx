import * as S from '@netcatty/plugin-sdk/semantic';
import { CodeBlock, FormField, StatusBanner } from './ui/semanticKit';
import React, { useEffect, useRef, useState } from 'react';
import type { PluginContext } from '@netcatty/plugin-sdk';
import type { DatabaseSchemaResult } from './databaseTypes';
import type { Translate } from './i18n';
import { AgentSession } from './agentSession';
import { buildPrompt, extractSqlDraft, tasks, type Task } from './domain';

type Props = {
  context: PluginContext; schema: DatabaseSchemaResult | null; sql: string; label: string;
  engine?: string; dialect?: string; disabled: boolean; insert: (draft: string) => void; t: Translate;
};
/** Optional, conversation-only Agent UI. No host calls until an explicit button click.
 * Integration must not declare ai.agent.actions in the plugin manifest.
 */
export function AgentAssistant({context,schema,sql,label,engine='sqlite',dialect='SQLite',disabled,insert,t}: Props) {
  const controller = useRef<AgentSession | null>(null);
  if (!controller.current) controller.current = new AgentSession(context.agent,{actionsPermissionDeclared:false});
  const session = controller.current;
  const epoch = useRef(0), locked = useRef(false);
  const [busy,setBusy] = useState(false), [connected,setConnected] = useState(false);
  const [backends,setBackends] = useState<Awaited<ReturnType<AgentSession['discover']>>>([]);
  const [backend,setBackend] = useState('');
  const [chats,setChats] = useState<Awaited<ReturnType<AgentSession['listChats']>>>([]);
  const [chatPage,setChatPage] = useState(0);
  const [history,setHistory] = useState<Awaited<ReturnType<AgentSession['history']>>>({items:[],omitted:0});
  const [historyPage,setHistoryPage] = useState(0);
  const [task,setTask] = useState<Task>('generate'), [draftTask,setDraftTask] = useState<Task>('generate');
  const [request,setRequest] = useState(''), [draft,setDraft] = useState('');
  const [status,setStatus] = useState(''), [error,setError] = useState('');
  useEffect(()=>()=>{++epoch.current;void session.close();},[session]);
  const enabled = context.enabledFeatures.has('ai.agent-sessions');
  async function action(work:(current:()=>boolean)=>Promise<void>) {
    if (locked.current || disabled || !enabled) return;
    locked.current=true;setBusy(true);setError('');const generation=++epoch.current;
    const current=()=>generation===epoch.current;
    try { await work(current); }
    catch(e) { if(current())setError((e instanceof Error?e.message:String(e)).slice(0,1024)); }
    finally { if(current()){locked.current=false;setBusy(false);setConnected(session.state==='ready');} }
  }
  async function close() {
    ++epoch.current;locked.current=false;setBusy(false);setConnected(false);setDraft('');setHistory({items:[],omitted:0});setError('');
    setStatus(t('Agent session closed.'));await session.close();
  }
  async function open(conversationRef?:string) {
    await action(async current=>{
      const opened=await session.open(backend,conversationRef);if(!current())return;
      setConnected(true);setStatus(opened.backendLabel);setDraft('');
      const entries=await session.history();if(current()){setHistory(entries);setHistoryPage(Math.max(0,entries.items.length-1));}
    });
  }
  const page=Math.min(chatPage,Math.max(0,Math.ceil(chats.length/8)-1));
  const hpage=Math.min(historyPage,Math.max(0,history.items.length-1));
  const message=history.items[hpage];
  const insertable=extractSqlDraft(draft,draftTask);
  return (
    <S.Stack direction="col" gap={8}>
      <S.Text variant="caption" tone="muted" size="xs">{t('Agent conversation only: tools are disabled.')}</S.Text>
      <S.Text variant="caption" tone="muted" size="xs">{t('This sends schema metadata, connection label, editor SQL and your request to the selected host Agent. No result rows. Conversation history is stored by the host.')}</S.Text>
      {!enabled && <StatusBanner tone="warning" message={t('Agent unavailable on this host.')} />}
      <S.Stack direction="row" align="center" gap={6} wrap>
        <S.Button
          variant="secondary"
          size="xs"
          disabled={!enabled||busy||connected||disabled}
          onClick={()=>void action(async current=>{const items=await session.discover();if(current()){setBackends(items);setBackend(items.find(b=>b.status==='supported'&&b.reason==='ready')?.backendRef??'');}})}
        >
          {t('Check Agent backends')}
        </S.Button>
        <S.Button
          variant="secondary"
          size="xs"
          disabled={!enabled||busy||disabled}
          onClick={()=>void action(async current=>{const items=await session.listChats();if(current()){setChats(items);setChatPage(0);}})}
        >
          {t('Refresh conversations')}
        </S.Button>
      </S.Stack>
      {backends.length ? (
        <FormField label={t('Agent backend')}>
          <S.Select
            size="sm"
            value={backend}
            disabled={busy||connected}
            options={[
              { value: '', label: t('Unavailable') },
              ...backends.map(b => ({
                value: b.backendRef,
                label: `${b.label} · ${b.status} · ${b.reason}`,
                disabled: b.status !== 'supported' || b.reason !== 'ready',
              })),
            ]}
            onChange={value => setBackend(value)}
          />
        </FormField>
      ) : (
        <S.Text variant="caption" tone="muted" size="xs">{t('No Agent backend checked.')}</S.Text>
      )}
      <S.Button variant="primary" size="xs" disabled={!backend||busy||connected||disabled} onClick={()=>void open()}>
        {t('New Agent conversation')}
      </S.Button>
      {!connected && chats.slice(page*8,page*8+8).map(chat=>(
        <S.Button
          key={chat.conversationRef}
          variant="secondary"
          size="xs"
          disabled={!backend||busy||disabled}
          onClick={()=>void open(chat.conversationRef)}
        >
          {`${t('Resume conversation')} · ${chat.title.slice(0,128)} · ${chat.backend}`}
        </S.Button>
      ))}
      {!connected && chats.length > 8 && (
        <S.Stack direction="row" align="center" gap={6}>
          <S.Button variant="secondary" size="xs" disabled={page===0} onClick={()=>setChatPage(page-1)}>{t('Previous')}</S.Button>
          <S.Text variant="caption" tone="muted" size="xs">{`${page+1}/${Math.ceil(chats.length/8)}`}</S.Text>
          <S.Button variant="secondary" size="xs" disabled={(page+1)*8>=chats.length} onClick={()=>setChatPage(page+1)}>{t('Next')}</S.Button>
        </S.Stack>
      )}
      {connected && (
        <S.Stack direction="col" gap={8}>
          <S.Card padding={8}>
            <S.Stack direction="col" gap={6}>
              <S.Text variant="caption" tone="muted" size="xs">{`${t('History preview; long messages are shortened.')} · ${history.omitted} omitted`}</S.Text>
              {message && (
                <CodeBlock code={`${message.role}: ${message.text.slice(0,1500)}${message.text.length>1500?'…':''}`} maxHeight={180} />
              )}
              <S.Stack direction="row" align="center" gap={6}>
                <S.Button variant="secondary" size="xs" disabled={hpage===0} onClick={()=>setHistoryPage(hpage-1)}>{t('Previous')}</S.Button>
                <S.Text variant="caption" tone="muted" size="xs">{`${history.items.length?hpage+1:0}/${history.items.length}`}</S.Text>
                <S.Button variant="secondary" size="xs" disabled={hpage+1>=history.items.length} onClick={()=>setHistoryPage(hpage+1)}>{t('Next')}</S.Button>
              </S.Stack>
            </S.Stack>
          </S.Card>
          <FormField label={t('SQL assistance task')}>
            <S.Select
              size="sm"
              value={task}
              disabled={busy}
              options={tasks.map(value => ({ value, label: t(value) }))}
              onChange={value => {
                const found = tasks.find(x => x === value);
                if (found) setTask(found);
              }}
            />
          </FormField>
          <FormField label={t('Your request')}>
            <S.Textarea rows={4} value={request} disabled={busy} onChange={value => setRequest(value.slice(0, 1500))} />
          </FormField>
          <S.Button
            variant="primary"
            size="xs"
            disabled={busy||disabled||!schema?.tables.length}
            onClick={()=>void action(async current=>{
              const prompt=buildPrompt(task,schema,sql,request,label,engine,dialect);setDraft('');setDraftTask(task);let text='';
              const end=await session.send(prompt,event=>{if(!current())return;if(event.kind==='text'){text+=event.text;setDraft(text);}});
              if(!current())return;setStatus(end.reason);
              // Only completed responses may become insertable drafts.
              if(end.reason!=='completed')setDraft('');
              const entries=await session.history();if(current()){setHistory(entries);setHistoryPage(Math.max(0,entries.items.length-1));}
            })}
          >
            {t('Send to Agent')}
          </S.Button>
        </S.Stack>
      )}
      <S.Button variant="secondary" size="xs" disabled={!busy&&!connected} onClick={()=>void close()}>
        {busy?t('Stop'):t('Close Agent conversation')}
      </S.Button>
      {status ? <S.Text variant="caption" tone="muted" size="xs">{status}</S.Text> : null}
      {error && <StatusBanner tone="danger" message={error} />}
      <S.Stack direction="col" gap={4}>
        <S.Text variant="caption" tone="muted" size="xs" weight="medium">{t('Agent response')}</S.Text>
        <CodeBlock code={draft} maxHeight={200} />
      </S.Stack>
      <S.Button variant="primary" size="xs" disabled={busy||disabled||Boolean(error)||!insertable} onClick={()=>{if(insertable)insert(insertable);}}>
        {t('Insert draft into editor')}
      </S.Button>
    </S.Stack>
  );
}
