import { Feed } from './feed.ts';

/** Runs once for all pages of a browser, for as long as one of them is open. */
const feed = new Feed((url) => new EventSource(url));
addEventListener('connect', (e) => feed.join((e as MessageEvent).ports[0]!));
