import * as S from '@netcatty/plugin-sdk/semantic';
import { FormField, StatusBanner } from './ui/semanticKit';
import React, { useMemo, useRef, useState } from 'react';
import type { WorkbenchContext } from './databaseClient';
import type { DatabaseQueryResult } from './databaseTypes';
import type { Translate, Message } from './i18n';
import { exportQueryResult, type ResultExportFormat } from './resultExportModel';
export const EXPORT_CLIPBOARD_BYTES = 4096;
/** Pages are display fragments, never separate exports. Do not split UTF-16 pairs. */
export function exportPreviewPages(text: string): string[] {
  text = text.replaceAll('\0', '\\0');
  const pages: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length,start+4000);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end-1])) end--;
    pages.push(text.slice(start,end));start=end;
  }
  return pages.length ? pages : [''];
}
export function ResultExport({result,context,t}:{result:DatabaseQueryResult;context:WorkbenchContext;t:Translate}) {
  const [format,setFormat] = useState<ResultExportFormat>('csv');
  const [tableName,setTableName] = useState('');
  const [page,setPage] = useState(0);
  const [busy,setBusy] = useState(false);
  const [feedback,setFeedback] = useState<{text:string;source:string}|null>(null);
  const locked = useRef(false);
  const output = useMemo(()=>{
    try { return {value:exportQueryResult(result,{format,...(format==='sql'?{tableName}: {})}),error:''}; }
    catch(e) { return {value:null,error:e instanceof Error?e.message:String(e)}; }
  },[result,format,tableName]);
  const text=output.value?.text??'';
  const size=new TextEncoder().encode(text).length;
  const containsNul=text.includes('\0');
  const pages=useMemo(()=>exportPreviewPages(text),[text]);
  const current=Math.min(page,pages.length-1);
  const copy=async()=>{
    if(locked.current||!output.value||containsNul||size>EXPORT_CLIPBOARD_BYTES)return;
    locked.current=true;setBusy(true);setFeedback(null);
    const source=text;
    try {
      const copied=await context.clipboard.writeText(source,t('Copy returned result'));
      setFeedback({source,text:t(copied?'Export copied.':'Copy cancelled. No clipboard change was confirmed.')});
    } catch(e) {
      setFeedback({source,text:t('Copy failed: {message}',{message:(e instanceof Error?e.message:String(e)).slice(0,512)})});
    } finally {locked.current=false;setBusy(false);}
  };
  return (
    <S.Collapsible title={t('Export returned result')}>
      <S.Stack direction="col" gap={8}>
        <S.Text variant="caption" tone="muted" size="xs">{t('Only returned rows are exported, not the whole table.')}</S.Text>
        {result.truncated && (
          <StatusBanner tone="warning" message={t('The query result was truncated upstream; omitted data is not included.')} />
        )}
        <S.Stack direction="row" align="end" gap={8} wrap>
          <FormField label={t('Export format')} width={160}>
            <S.Select
              size="sm"
              value={format}
              disabled={busy}
              options={[
                { value: 'csv', label: 'CSV' },
                { value: 'json', label: 'JSON' },
                { value: 'markdown', label: 'Markdown' },
                { value: 'sql', label: 'SQL INSERT' },
              ]}
              onChange={value => { setFormat(value as ResultExportFormat); setPage(0); setFeedback(null); }}
            />
          </FormField>
          {format === 'sql' && (
            <FormField label={t('Destination table name')} flex={1}>
              <S.Input
                size="sm"
                value={tableName}
                disabled={busy}
                onChange={value => { setTableName(value.slice(0, 256)); setPage(0); setFeedback(null); }}
              />
            </FormField>
          )}
        </S.Stack>
        {output.error && <StatusBanner tone="danger" message={output.error} />}
        {output.value && (
          <S.Stack key={format} direction="col" gap={8}>
            <S.Button
              variant="secondary"
              size="xs"
              disabled={busy||containsNul||size>EXPORT_CLIPBOARD_BYTES}
              onClick={()=>void copy()}
            >
              {t('Copy complete returned result')}
            </S.Button>
            {output.value.notes
              .filter(note=>note!=='Only returned rows are exported, not the whole table.'&&note!=='The query result was truncated upstream; omitted data is not included.')
              .map(note => <S.Text key={note} variant="caption" tone="muted" size="xs">{t(note as Message)}</S.Text>)}
            {containsNul && (
              <S.Text variant="caption" tone="warning" size="xs">
                {t('NUL characters are displayed as \\0 in this preview only. Original export is unchanged; choose JSON to copy safely.')}
              </S.Text>
            )}
            <S.Text variant="caption" tone="muted" size="xs">
              {t('Preview part {page} of {pages}; each part is not a complete export.',{page:current+1,pages:pages.length})}
            </S.Text>
            <S.Textarea readOnly rows={6} value={pages[current]} />
            <S.Stack direction="row" align="center" gap={6} wrap>
              <S.Button variant="secondary" size="xs" disabled={current===0} onClick={()=>setPage(current-1)}>
                {t('Previous')}
              </S.Button>
              <S.Text variant="caption" tone="muted" size="xs">
                {t('{rows} returned rows · {bytes} UTF-8 bytes',{rows:output.value.rowCount,bytes:size})}
              </S.Text>
              <S.Button variant="secondary" size="xs" disabled={current+1===pages.length} onClick={()=>setPage(current+1)}>
                {t('Next')}
              </S.Button>
            </S.Stack>
            {size > EXPORT_CLIPBOARD_BYTES && (
              <S.Text variant="caption" tone="muted" size="xs">
                {t('Copy exceeds the 4096-byte host limit. Select preview text manually; multiple parts must be combined in order. Nothing is silently truncated.')}
              </S.Text>
            )}
          </S.Stack>
        )}
        {feedback?.source === text && (
          <S.Text variant="caption" tone="muted" size="xs">{feedback.text}</S.Text>
        )}
      </S.Stack>
    </S.Collapsible>
  );
}
