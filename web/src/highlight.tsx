/** Colours one line of code. It knows no grammar, so it can only be wrong about colour, never about text. */
const WORDS = 'as|async|await|break|case|catch|class|const|continue|def|default|defer|do|elif|else|enum|except|export|extends|finally|fn|for|from|func|function|go|if|impl|implements|import|in|interface|let|match|mut|new|nil|none|null|of|package|pass|pub|raise|return|self|static|struct|switch|this|throw|try|type|undefined|use|var|void|while|with|yield|true|false|True|False|None';
const HASH = /\.(py|rb|sh|ya?ml|toml)$|(^|\/)(Dockerfile|Makefile)$/;
const pattern = (hash: boolean): RegExp => new RegExp(`(?<comment>${hash ? '(?:^|\\s)#.*' : '\\/\\/.*|\\/\\*.*?(?:\\*\\/|$)'})|(?<string>"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\`(?:[^\`\\\\]|\\\\.)*\`)|(?<number>\\b\\d[\\d_.]*\\b)|(?<word>\\b(?:${WORDS})\\b)|(?<call>\\b[A-Za-z_$][\\w$]*(?=\\())`, 'g');
const CODE = pattern(false);
const SCRIPT = pattern(true);

export function Code({ text, path }: { text: string; path: string }) {
  if (/\.(md|txt)$/.test(path) || text.length > 2000) return <code>{text || ' '}</code>;
  const parts = [];
  let at = 0;
  for (const m of text.matchAll(HASH.test(path) ? SCRIPT : CODE)) {
    if (m.index > at) parts.push(text.slice(at, m.index));
    const kind = Object.entries(m.groups!).find(([, v]) => v !== undefined)![0];
    parts.push(<span key={m.index} className={`t-${kind}`}>{m[0]}</span>);
    at = m.index + m[0].length;
  }
  parts.push(text.slice(at));
  return <code>{text ? parts : ' '}</code>;
}
