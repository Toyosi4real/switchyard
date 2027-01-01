import { useEffect, useMemo, useRef, useState } from 'react';
import type { DiffLine, FileDiff, Task } from '../../shared/types.ts';
import { api, useLoaded, useSlowly } from './api.ts';
import { Code } from './highlight.tsx';
import { Kept } from './kept.ts';
import { Delta, Icon } from './parts.tsx';

export interface Comment { file: string; line: number; side: 'old' | 'new'; quote: string; text: string }

/** The files of each task that were marked as viewed, and what each looked like then. */
const viewed = new Kept<Record<string, string>>('switchyard.viewed');

/** Changes whenever the diff of a file does. What cannot be shown is taken to change with every version. */
function look(file: FileDiff, head: string): string {
  if (file.binary || file.tooLarge) return head;
  let hash = 5381;
  for (const letter of JSON.stringify([file.mode, file.change, file.hunks])) hash = (hash * 33 + letter.codePointAt(0)!) | 0;
  return String(hash);
}

export function Changes({ task, step, comments, onComments }: { task: Task; /** The latest thing its agent did. */ step: number; comments: Comment[]; onComments: ((c: Comment[]) => void) | null }) {
  const unfinished = task.status === 'running' || task.status === 'failed' || task.status === 'interrupted' || task.status === 'cancelled';
  // An agent says what it is about to do, so its files are read a moment after each step rather than at once.
  const moment = useSlowly(step, 1000);
  const { data, error } = useLoaded(`${task.id}:${task.head}:${unfinished ? `${task.status}:${moment}` : task.status === 'merged' ? task.mergeCommit : task.status === 'discarded'}`, () => api.diff(task.id));
  // What was there stays while a newer version is fetched, or the page would jump with every step.
  const held = useRef(data);
  if (data) held.current = data;
  const files = held.current;
  const looks = useMemo(() => new Map(files?.map((f) => [f.path, look(f, task.head)])), [files, task.head]);
  const [marks, setMarks] = useState(() => viewed.get(task.id) ?? {});
  // A mark lasts while the file stays as it was, so after a revision only what the agent touched is left to look at.
  const isViewed = (f: FileDiff): boolean => marks[f.path] === looks.get(f.path);
  const mark = task.status !== 'review' ? null : (f: FileDiff, on: boolean): void => {
    const next = { ...marks, [f.path]: on ? looks.get(f.path)! : '' };
    setMarks(next);
    viewed.set(task.id, next);
  };
  if (error && !(files && unfinished)) return <p className="error pad">{error}</p>;
  if (!files) return <p className="quiet pad">Loading changes</p>;
  if (files.length === 0) return <p className="quiet pad">{task.status === 'discarded' ? 'This work was discarded.' : task.status === 'failed' && task.head ? 'The agent finished without changing any files.' : task.status === 'running' ? 'No changes yet. They appear here as the agent makes them.' : unfinished ? 'The agent had not changed any files when it stopped.' : 'No changes yet. They appear here once an agent starts.'}</p>;
  return (
    <div className="changes">
      {files.length > 1 && <nav aria-label="Changed files">{mark && <p className="quiet" role="status">{files.filter(isViewed).length} of {files.length} viewed</p>}{files.map((f, i) => { const cut = f.path.lastIndexOf('/') + 1; return <button key={f.path} className={mark && isViewed(f) ? 'seen' : ''} onClick={() => document.getElementById(`file-${i}`)?.scrollIntoView({ block: 'start' })}><span className="title">{f.path.slice(cut)}<small>{f.path.slice(0, cut)}</small></span><Delta stats={f} /></button>; })}</nav>}
      <div className="files">
        {unfinished && <p className="note" role="note">{task.status === 'running' ? 'This is the work so far. You can comment on it once the agent has finished.' : 'This is what the agent had done when it stopped. It may be unfinished, and no check has passed on it.'}</p>}
        {files.map((f, i) => <File key={f.path} id={`file-${i}`} file={f} comments={comments} onComments={onComments} seen={mark && isViewed(f)} onSeen={(on) => mark?.(f, on)} />)}
        {/* Only so many files are sent to the page. Saying nothing would make a larger change look fully reviewed. */}
        {task.stats && task.stats.files > files.length && <p className="note warn" role="note">Only the first {files.length} of {task.stats.files} changed files are shown here. To see the rest, run <code>git diff {task.status === 'merged' ? `${task.mergeCommit.slice(0, 10)}^1 ${task.mergeCommit.slice(0, 10)}` : `...${task.branch}`}</code> in your folder.</p>}
      </div>
    </div>
  );
}

function File({ id, file, comments, onComments, seen, onSeen }: { id: string; file: FileDiff; comments: Comment[]; onComments: ((c: Comment[]) => void) | null; /** Null when this is not up for review. */ seen: boolean | null; onSeen(on: boolean): void }) {
  const [open, setOpen] = useState(!seen);
  useEffect(() => { if (seen === false) setOpen(true); }, [seen]); // taken back, or changed since
  const [writing, setWriting] = useState<string | null>(null);
  const [text, setText] = useState('');
  /** The comment that is being changed, if it is not a new one. */
  const [editing, setEditing] = useState<Comment | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const keyOf = (l: DiffLine): string => (l.newLine !== null ? `new:${l.newLine}` : `old:${l.oldLine}`);
  const save = (l: DiffLine) => {
    if (text.trim() && editing) onComments?.(comments.map((c) => (c === editing ? { ...c, text: text.trim() } : c)));
    else if (text.trim()) onComments?.([...comments, { file: file.path, line: (l.newLine ?? l.oldLine)!, side: l.newLine !== null ? 'new' : 'old', quote: l.text, text: text.trim() }]);
    close();
  };
  // Back to the line it was opened from, or someone using the keyboard would start again from the top of the page.
  const close = () => {
    setWriting(null);
    setEditing(null);
    setText('');
    opener.current?.focus();
  };
  return (
    <details className="file" id={id} open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary><Icon name="chevron" /><span className="path">{file.path}</span>{file.change !== 'modified' && <span className={`tag ${file.change}`}>{file.change}</span>}{file.mode && <span className="tag mode">{file.mode}</span>}<Delta stats={file} />{seen !== null && <button className="viewed" aria-pressed={seen} onClick={() => { onSeen(!seen); if (!seen) setOpen(false); }}>{seen && <Icon name="done" />}Viewed<span className="sr"> {file.path}</span></button>}</summary>
      {file.binary && <p className="quiet pad">Binary file, not shown.</p>}
      {!file.binary && !file.tooLarge && file.hunks.length === 0 && <p className="quiet pad">{file.mode && file.change === 'modified' ? `Its text is the same. The file is now ${file.mode === 'executable' ? 'marked as a program that can be run' : file.mode}.` : file.change === 'deleted' ? 'This file was empty.' : 'This file is empty.'}</p>}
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
                      ? <button className="num" data-line={key} aria-label={`Comment on ${l.newLine === null ? 'removed ' : ''}line ${l.newLine ?? l.oldLine}`} onClick={(e) => { opener.current = e.currentTarget; setWriting(key); /* What was begun on another line moves here. */ if (editing) { setEditing(null); setText(''); } }}>{l.newLine ?? l.oldLine}</button>
                      : <span className="num">{l.newLine ?? l.oldLine}</span>}
                    <span className="sign" aria-hidden="true">{{ add: '+', del: '−', same: ' ' }[l.kind]}</span>
                    <Code text={l.text} path={file.path} />{l.unended && file.mode !== 'symbolic link' && <span className="unended">No line break at the end</span>}
                  </div>
                  {mine.map((c, n) => c !== editing && <p key={n} className="comment">{c.text} <button className="link" onClick={(e) => { opener.current = e.currentTarget.closest('.hunk')!.querySelector(`[data-line="${key}"]`); setWriting(key); setEditing(c); setText(c.text); }}>Edit</button> <button className="link" onClick={() => onComments?.(comments.filter((x) => x !== c))}>Remove</button></p>)}
                  {writing === key && (
                    <form key={editing ? comments.indexOf(editing) : 'new'} className="comment" onSubmit={(e) => { e.preventDefault(); save(l); }}>
                      <textarea aria-label="Comment" rows={2} autoFocus onFocus={(e) => e.target.setSelectionRange(text.length, text.length)} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') close(); if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) save(l); }} />
                      <div className="row"><button className="primary" disabled={!text.trim()}>{editing ? 'Save comment' : 'Add comment'}</button><button type="button" onClick={close}>Cancel</button></div>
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
