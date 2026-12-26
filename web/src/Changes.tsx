import { useState } from 'react';
import type { DiffLine, FileDiff, Task } from '../../shared/types.ts';
import { api, useLoaded } from './api.ts';

export interface Comment { file: string; line: number; side: 'old' | 'new'; quote: string; text: string }

export function Changes({ task, comments, onComments }: { task: Task; comments: Comment[]; onComments: ((c: Comment[]) => void) | null }) {
  const { data: files, error } = useLoaded(`${task.id}:${task.head}:${task.status === 'merged' ? task.mergeCommit : task.status === 'discarded'}`, () => api.diff(task.id));
  if (error) return <p className="error">{error}</p>;
  if (!files) return <p className="quiet pad">Loading changes</p>;
  if (files.length === 0) return <p className="quiet pad">{task.status === 'discarded' ? 'This work was discarded.' : 'No changes yet. They appear here when the agent finishes.'}</p>;
  return <>{files.map((f) => <File key={f.path} file={f} comments={comments} onComments={onComments} />)}</>;
}

function File({ file, comments, onComments }: { file: FileDiff; comments: Comment[]; onComments: ((c: Comment[]) => void) | null }) {
  const [writing, setWriting] = useState<string | null>(null);
  const [text, setText] = useState('');
  const keyOf = (l: DiffLine): string => (l.newLine !== null ? `new:${l.newLine}` : `old:${l.oldLine}`);
  const save = (l: DiffLine) => {
    if (text.trim()) onComments?.([...comments, { file: file.path, line: (l.newLine ?? l.oldLine)!, side: l.newLine !== null ? 'new' : 'old', quote: l.text, text: text.trim() }]);
    setWriting(null);
    setText('');
  };
  return (
    <details className="file" open>
      <summary><span className="path">{file.path}</span>{file.change !== 'modified' && <span className="quiet">{file.change}</span>}<span className="counts"><ins>+{file.additions}</ins> <del>−{file.deletions}</del></span></summary>
      {file.binary && <p className="quiet pad">Binary file, not shown.</p>}
      {file.tooLarge && <p className="quiet pad">This change is too long to show here.</p>}
      <div className="code">
        {file.hunks.map((hunk, i) => (
          <div key={i} className="hunk">
            <p className="hunk-head">{hunk.header || (i > 0 ? '...' : '')}</p>
            {hunk.lines.map((l) => {
              const key = keyOf(l);
              const mine = comments.filter((c) => c.file === file.path && `${c.side}:${c.line}` === key);
              return (
                <div key={key}>
                  <div className={`line ${l.kind}`}>
                    {onComments
                      ? <button className="num" aria-label={`Comment on ${l.newLine === null ? 'removed ' : ''}line ${l.newLine ?? l.oldLine}`} onClick={() => { setWriting(key); setText(''); }}>{l.newLine ?? l.oldLine}</button>
                      : <span className="num">{l.newLine ?? l.oldLine}</span>}
                    <span className="sign" aria-hidden="true">{{ add: '+', del: '−', same: ' ' }[l.kind]}</span>
                    <code>{l.text || ' '}</code>
                  </div>
                  {mine.map((c, n) => <p key={n} className="comment">{c.text} <button className="link" onClick={() => onComments?.(comments.filter((x) => x !== c))}>Remove</button></p>)}
                  {writing === key && (
                    <form className="comment" onSubmit={(e) => { e.preventDefault(); save(l); }}>
                      <textarea aria-label="Comment" rows={2} autoFocus value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') setWriting(null); if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) save(l); }} />
                      <div className="row"><button className="primary" disabled={!text.trim()}>Add comment</button><button type="button" onClick={() => setWriting(null)}>Cancel</button></div>
                    </form>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </details>
  );
}
