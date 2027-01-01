import type { AppEvent } from '../../shared/types.ts';

/** Where a page stands: it has the state up to `seq` of this database, and wants everything after it. 'leave' ends that. */
export type ToFeed = { seq: number; db: string } | 'leave';
export type FromFeed =
  | { event: AppEvent }
  /** Which start of Switchyard is answering. */
  | { run: string }
  | { connected: boolean }
  /** What the page has can no longer be continued from. It has to load everything again: at once, or after a pause if the server gave no proper answer. */
  | { reset: 'now' | 'soon' };

/** The parts of a MessagePort and an EventSource that are used here. */
export interface Port { onmessage: ((message: MessageEvent<ToFeed>) => void) | null; postMessage(message: FromFeed): void }
export type Source = Pick<EventSource, 'readyState' | 'onopen' | 'onerror' | 'onmessage' | 'addEventListener' | 'close'>;
const CLOSED = 2;
/** A page that joins has just loaded the state, so it is rarely more than a few events behind. */
const KEEP = 200;

/**
 * One connection to the event stream, for any number of pages. A browser allows six connections to one
 * address, so if every page held its own, the sixth page would leave none for anything else.
 */
export class Feed {
  readonly #open: (url: string) => Source;
  readonly #pages = new Set<Port>();
  #source: Source | null = null;
  #db = '';
  #run = '';
  #lost = false;
  /** The latest events, for pages that join. All of those after `#from` are in it, up to `#last`. */
  #recent: AppEvent[] = [];
  #from = 0;
  #last = 0;

  constructor(open: (url: string) => Source) { this.#open = open; }

  join(page: Port): void {
    page.onmessage = ({ data }) => { if (data === 'leave') this.#leave(page); else this.#follow(page, data.seq, data.db); };
  }

  #leave(page: Port): void {
    this.#pages.delete(page);
    if (this.#pages.size === 0) this.#end();
  }

  #follow(page: Port, seq: number, db: string): void {
    // This page has asked the server most recently, so the others are following a database that is gone.
    if (this.#source && db !== this.#db) this.#reset('now');
    if (this.#source && seq < this.#from) return page.postMessage({ reset: 'now' });
    this.#pages.add(page);
    if (!this.#source) {
      this.#db = db;
      this.#from = this.#last = seq;
      return this.#connect();
    }
    for (const event of this.#recent) if (event.seq > seq) page.postMessage({ event });
    if (this.#run) page.postMessage({ run: this.#run });
    // The server has just answered this page, so there is no need to wait for the browser's next try.
    if (this.#lost) this.#connect(); else page.postMessage({ connected: true });
  }

  #connect(): void {
    this.#source?.close();
    const source = this.#source = this.#open(`/api/stream?after=${this.#last}&db=${this.#db}`);
    source.onopen = () => { this.#lost = false; this.#tell({ connected: true }); };
    source.onerror = () => {
      this.#lost = true;
      this.#tell({ connected: false });
      // The browser tries again by itself, except when it got an answer it did not understand.
      if (source.readyState === CLOSED) this.#reset('soon');
    };
    source.onmessage = (m) => {
      const event = JSON.parse(m.data) as AppEvent;
      this.#last = event.seq;
      this.#recent.push(event);
      if (this.#recent.length > KEEP) this.#from = this.#recent.shift()!.seq;
      this.#tell({ event });
    };
    source.addEventListener('run', (m: MessageEvent<string>) => { this.#run = m.data; this.#tell({ run: m.data }); });
    // The server no longer has the log that was being followed.
    source.addEventListener('reset', () => this.#reset('now'));
  }

  #tell(message: FromFeed): void { for (const page of this.#pages) page.postMessage(message); }

  /** Every page starts again from what the server has now. They come back one by one as they have loaded it. */
  #reset(when: 'now' | 'soon'): void {
    this.#tell({ reset: when });
    this.#pages.clear();
    this.#end();
  }

  #end(): void {
    this.#source?.close();
    this.#source = null;
    this.#recent = [];
    this.#run = '';
    this.#lost = false;
  }
}
