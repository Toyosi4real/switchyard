import { randomBytes } from 'node:crypto';
import { lookup, type LookupAddress } from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';

/** What a check may reach: a name or address as a URL would write it, and its port. Without one, the usual ports of the web. */
interface Place { host: string; port: number | null }
const WEB_PORTS: readonly number[] = [80, 443];
export const MAX_HOSTS = 50;

const LOOPBACK = new net.BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8);
LOOPBACK.addSubnet('0.0.0.0', 8);
LOOPBACK.addAddress('::', 'ipv6');
LOOPBACK.addAddress('::1', 'ipv6');
const isLoopback = (address: string): boolean => LOOPBACK.check(address, net.isIPv6(address) ? 'ipv6' : 'ipv4');
const bare = (host: string): string => host.replace(/^\[|\]$/g, '');

/** Every host is written one way here, so that no other spelling of it gets past a comparison. Null if it is not one. */
function parse(authority: string): Place | null {
  const [, name, digits] = /^(\[[^\]]*\]|[^:[\]]+)(?::(\d{1,5}))?$/.exec(authority) ?? [];
  if (name === undefined || !URL.canParse(`http://${authority}`)) return null;
  const host = new URL(`http://${name}`).hostname.replace(/\.$/, '');
  if (!/^([a-z0-9_-]+(\.[a-z0-9_-]+)*|\[[0-9a-f:.]+\])$/.test(host)) return null;
  return { host: host === '127.0.0.1' || host === '[::1]' ? 'localhost' : host, port: digits === undefined ? null : Number(digits) };
}

const nameOf = ({ host, port }: Place): string => (port === null ? host : `${host}:${port}`);

/** Reads what a person typed, which may be a whole address copied from a browser. Throws a message for them if it makes no sense. */
function readPlace(typed: string): Place {
  const [, authority = ''] = /^(?:https?:\/\/)?([^/?#@\s]+)(?:[/?#]\S*)?$/i.exec(typed) ?? [];
  const place = parse(authority);
  if (!place) throw new Error(`"${typed}" is not a host. Write one as in registry.npmjs.org or localhost:5432${typed.includes('*') ? ', each by its full name' : ''}.`);
  const { host, port } = place;
  if (port === 0) throw new Error(`"${typed}" needs a port from 1 to 65535`);
  // Everything else on this computer listens there too, and some of it, like Switchyard, does as it is told without asking who is calling.
  if (host === 'localhost' && port === null) throw new Error(`"${typed}" needs a port, as in localhost:5432, because every service on this computer is there`);
  if (host !== 'localhost' && (host.endsWith('.localhost') || (net.isIP(bare(host)) !== 0 && isLoopback(bare(host))))) throw new Error(`"${typed}" is this computer. Write it as localhost, with a port.`);
  return place;
}

/** The hosts a person listed, each written the same way and named once. `own` is the port of Switchyard, which no check may reach. */
export function readHosts(typed: readonly string[], own?: number): string[] {
  const places = typed.map((line) => line.trim()).filter(Boolean).map(readPlace);
  if (own !== undefined && places.some((p) => p.host === 'localhost' && p.port === own)) throw new Error(`localhost:${own} is Switchyard itself. A check that could reach it could approve its own work.`);
  const hosts = [...new Set(places.map(nameOf))];
  if (hosts.length > MAX_HOSTS) throw new Error(`A project can list at most ${MAX_HOSTS} hosts`);
  return hosts;
}

export type Find = (host: string) => Promise<LookupAddress[]>;
/** Where a host is. A name that leads back to this computer is refused, or whoever owns the name could open every service on it to the check. */
export const findOutside: Find = (host) => new Promise((resolve, reject) => {
  lookup(host, { all: true }, (error, found) => {
    if (error) reject(new Error(`${host} was not found`));
    else if (found.some((a) => isLoopback(a.address))) reject(new Error(`${host} leads back to this computer, which is only allowed as localhost with a port`));
    else resolve(found);
  });
});

export interface Gate {
  /** The only ports of this computer the sandbox has to open: the one of the gate, and those the person listed. */
  ports: number[];
  /** Tells the programs of a check to go through the gate. */
  env: Record<string, string>;
  /** What the check tried to reach and may not, for the person. Empty if there was nothing. */
  refusal(): string;
  close(): void;
}

const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
/** Headers as they came, without those that are only about the connection they came on. */
function passedOn(raw: readonly string[], connection: string | undefined, also: readonly string[] = []): string[] {
  const left = new Set([...HOP_BY_HOP, ...also, ...(connection ?? '').toLowerCase().split(',').map((name) => name.trim())]);
  return raw.filter((_, i) => !left.has(raw[i - (i % 2)]!.toLowerCase()));
}

/**
 * The macOS sandbox can tell this computer from the rest of the world, but not one host from another. So a check is
 * only let through to this proxy, which passes on what is listed and turns everything else away by name.
 */
export async function openGate(hosts: readonly string[], { own, find = findOutside }: { own?: number; find?: Find } = {}): Promise<Gate> {
  // The port of Switchyard may have changed since the list was written.
  const places = hosts.map(readPlace).filter((p) => !(p.host === 'localhost' && p.port === own));
  // Checks of other projects run at the same time, and may be allowed to reach more or less than this one.
  const key = randomBytes(16).toString('hex');
  const expected = `Basic ${Buffer.from(`check:${key}`).toString('base64')}`;
  const refused = new Set<string>();
  const sockets = new Set<Duplex>();
  const track = <S extends Duplex>(socket: S): S => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    return socket;
  };

  /** Opens a connection if that is allowed. Whatever goes wrong is thrown as an answer for the check. */
  const reach = async (host: string, port: number): Promise<net.Socket> => {
    if (!places.some((p) => p.host === host && (p.port === null ? WEB_PORTS.includes(port) : p.port === port))) {
      const name = nameOf({ host, port: host !== 'localhost' && WEB_PORTS.includes(port) ? null : port });
      if (refused.size < 20) refused.add(name);
      throw new Denied(403, `This check may not reach ${name}`);
    }
    const literal = net.isIP(bare(host)) !== 0;
    const found = literal || host === 'localhost' ? null : await find(host).catch((e: Error) => { throw new Denied(502, e.message); });
    return await new Promise((resolve, reject) => {
      // The addresses that were looked at are the ones used: asking again could give others.
      const socket = track(net.connect({ host: bare(host), port, ...(found ? { lookup: (_name, options, done) => (options.all ? done(null, found) : done(null, found[0]!.address, found[0]!.family)) } : {}) }));
      socket.once('connect', () => resolve(socket));
      socket.once('error', (e: NodeJS.ErrnoException) => reject(new Denied(502, `${nameOf({ host, port })} did not answer${e.code ? ` (${e.code})` : ''}`)));
      socket.once('close', () => reject(new Denied(502, `${nameOf({ host, port })} did not answer`)));
    });
  };
  const target = (authority: string, usual: number): [string, number] => {
    const place = parse(authority);
    if (!place) throw new Denied(400, 'That is not a host');
    return [place.host, place.port ?? usual];
  };
  const admit = (req: http.IncomingMessage): void => { if (req.headers['proxy-authorization'] !== expected) throw new Denied(407, 'This is the way out for the checks of Switchyard, and only they may use it'); };
  const answerOf = (error: unknown): Denied => (error instanceof Denied ? error : new Denied(502, 'That could not be passed on'));

  const forward = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    admit(req);
    const [, authority = '', rest = ''] = /^http:\/\/([^/?#@]+)(.*)$/i.exec(req.url ?? '') ?? [];
    const socket = await reach(...target(authority, 80));
    const headers = ['Host', authority, ...passedOn(req.rawHeaders, req.headers.connection, ['host']), 'Connection', 'close', ...(req.headers['transfer-encoding'] ? ['Transfer-Encoding', 'chunked'] : [])];
    const onward = http.request({ createConnection: () => socket, method: req.method, path: rest.startsWith('/') ? rest : `/${rest}`, headers, setHost: false });
    onward.on('response', (answer) => {
      res.writeHead(answer.statusCode!, answer.statusMessage, passedOn(answer.rawHeaders, answer.headers.connection));
      answer.on('error', () => res.destroy());
      answer.pipe(res);
    });
    onward.on('error', () => { if (res.headersSent) res.destroy(); else res.writeHead(502, { 'content-type': 'text/plain' }).end(`${authority} ended the connection\n`); });
    res.on('close', () => socket.destroy());
    req.pipe(onward);
  };
  const server = http.createServer((req, res) => {
    req.on('error', () => res.destroy());
    res.on('error', () => res.destroy());
    forward(req, res).catch((error: unknown) => {
      const { status, message } = answerOf(error);
      if (!res.headersSent) res.writeHead(status, { 'content-type': 'text/plain', connection: 'close', ...(status === 407 ? { 'proxy-authenticate': 'Basic' } : {}) });
      res.end(`${message}\n`);
    });
  });
  // What is encrypted is passed through unread. Who it goes to was named before it began.
  server.on('connect', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const through = async (): Promise<void> => {
      admit(req);
      const onward = await reach(...target(req.url ?? '', 443));
      socket.on('close', () => onward.destroy());
      onward.on('close', () => socket.destroy());
      if (socket.destroyed) return void onward.destroy();
      socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
      onward.write(head);
      socket.pipe(onward);
      onward.pipe(socket);
    };
    through().catch((error: unknown) => {
      const { status, message } = answerOf(error);
      socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nContent-Type: text/plain\r\n${status === 407 ? 'Proxy-Authenticate: Basic\r\n' : ''}Content-Length: ${Buffer.byteLength(message) + 1}\r\nConnection: close\r\n\r\n${message}\n`);
    });
  });
  server.on('connection', track);
  server.on('clientError', (_, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
  const { port } = server.address() as net.AddressInfo;
  const url = `http://check:${key}@127.0.0.1:${port}`;
  return {
    ports: [port, ...places.flatMap((p) => (p.host === 'localhost' ? [p.port!] : []))],
    // Programs disagree about whether these names are written large or small. Node has to be told to look at them.
    env: { HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url, NODE_USE_ENV_PROXY: '1' },
    refusal: () => {
      const names = [...refused];
      const many = names.length > 1;
      return names.length === 0 ? '' : `This check tried to reach ${names.join(', ')}, which ${many ? 'are' : 'is'} not among the hosts it may reach, so it counts as failed. To allow ${many ? 'them, add them' : 'it, add it'} in the settings of this project, then run the check again.`;
    },
    close: () => { server.close(); for (const socket of sockets) socket.destroy(); },
  };
}

/** Why something was not passed on, as the status and the text the check gets for an answer. */
class Denied extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
