import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { NewTask } from '../shared/types.ts';

interface Edit { file: string; find?: string; replace: string }
interface Script { plan: string; edits: Edit[]; summary: string; revision?: Edit[] }

const FILES: Record<string, string> = {
  'package.json': '{\n  "name": "corner-shop",\n  "private": true,\n  "type": "module",\n  "scripts": { "test": "node --test" }\n}\n',
  'README.md': '# Corner shop\n\nA tiny order calculator used to try out Switchyard.\n',
  'src/order.js': `// Prices are in cents.
export function subtotal(items) {
  return items.reduce((sum, item) => sum + item.price, 0);
}

export function total(items) {
  return subtotal(items);
}
`,
  'src/format.js': `export function money(cents) {
  return '$' + cents / 100;
}
`,
  'test/order.test.js': `import assert from 'node:assert/strict';
import test from 'node:test';
import { total } from '../src/order.js';

test('adds up single items', () => {
  assert.equal(total([{ price: 250, quantity: 1 }, { price: 100, quantity: 1 }]), 350);
});
`,
};

/**
 * Each script is keyed by the task's model name. Two of them clash on purpose, and the receipt
 * passes alone but fails once the two-decimal prices are merged, which only a combined check shows.
 */
export const SAMPLE_EDITS: Record<string, Script> = {
  quantities: {
    plan: 'The subtotal ignores how many of each item was ordered. I will multiply by quantity and add a test.',
    edits: [
      { file: 'src/order.js', find: 'sum + item.price, 0', replace: 'sum + item.price * item.quantity, 0' },
      { file: 'test/order.test.js', find: "test('adds up single items'", replace: "test('counts quantities', () => {\n  assert.equal(total([{ price: 250, quantity: 3 }]), 750);\n});\n\ntest('adds up single items'" },
    ],
    summary: 'The subtotal now multiplies each price by its quantity. I added a test for it.',
    revision: [{ file: 'README.md', find: 'Switchyard.\n', replace: 'Switchyard.\n\nEvery order item has a `price` in cents and a `quantity`.\n' }],
  },
  discounts: {
    plan: 'I will add an optional discount to the order total.',
    edits: [
      { file: 'src/order.js', find: 'export function total(items) {\n  return subtotal(items);\n}', replace: 'export function total(items, { discountPercent = 0 } = {}) {\n  const before = subtotal(items);\n  return before - Math.round((before * discountPercent) / 100);\n}' },
      { file: 'test/discount.test.js', replace: "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { total } from '../src/order.js';\n\ntest('takes a percentage off', () => {\n  assert.equal(total([{ price: 1000, quantity: 1 }], { discountPercent: 15 }), 850);\n});\n" },
    ],
    summary: 'total() accepts a discountPercent option. Fractions of a cent are rounded.',
  },
  shipping: {
    plan: 'I will add a shipping fee that is waived for larger orders.',
    edits: [
      { file: 'src/order.js', find: 'export function total(items) {\n  return subtotal(items);\n}', replace: 'export function total(items, { shipping = 0 } = {}) {\n  const goods = subtotal(items);\n  return goods >= 5000 ? goods : goods + shipping;\n}' },
    ],
    summary: 'total() accepts a shipping fee, which is waived from $50. This changes the same function as the discount task.',
  },
  formatting: {
    plan: 'Amounts such as 350 cents are shown as $3.5. I will always show two decimals.',
    edits: [
      { file: 'src/format.js', find: "'$' + cents / 100", replace: "'$' + (cents / 100).toFixed(2)" },
      { file: 'test/format.test.js', replace: "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { money } from '../src/format.js';\n\ntest('always shows two decimals', () => {\n  assert.equal(money(350), '$3.50');\n});\n" },
    ],
    summary: 'money() always shows two decimals.',
  },
  receipt: {
    plan: 'I will add a function that prints one line of a receipt, using the existing money() for the amount.',
    edits: [
      { file: 'src/receipt.js', replace: "import { money } from './format.js';\n\nexport function receiptLine(item) {\n  return `${item.quantity} x ${item.name}  ${money(item.price * item.quantity)}`;\n}\n" },
      { file: 'test/receipt.test.js', replace: "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { receiptLine } from '../src/receipt.js';\n\ntest('prints one line of a receipt', () => {\n  assert.equal(receiptLine({ name: 'Tea', price: 175, quantity: 2 }), '2 x Tea  $3.5');\n});\n" },
    ],
    summary: 'receiptLine() prints the quantity, the name and the amount. The test expects amounts as money() prints them today.',
    revision: [{ file: 'test/receipt.test.js', find: "'2 x Tea  $3.5'", replace: "'2 x Tea  $3.50'" }],
  },
};

/** What `total` looks like once the discount and shipping tasks are combined. */
export const RESOLVED_TOTAL = `export function total(items, { discountPercent = 0, shipping = 0 } = {}) {
  const before = subtotal(items);
  const goods = before - Math.round((before * discountPercent) / 100);
  return goods >= 5000 ? goods : goods + shipping;
}
`;

const SAMPLE_TASKS: Pick<NewTask, 'title' | 'prompt' | 'model'>[] = [
  { title: 'Count item quantities', prompt: 'Order totals ignore the quantity of each item. Fix this and add a test.', model: 'quantities' },
  { title: 'Add percentage discounts', prompt: 'Let callers pass a percentage discount to the order total.', model: 'discounts' },
  { title: 'Add a shipping fee', prompt: 'Add a shipping fee to the total, free from $50.', model: 'shipping' },
  { title: 'Show prices with two decimals', prompt: '350 cents is shown as $3.5. It should be $3.50.', model: 'formatting' },
  { title: 'Print receipt lines', prompt: 'Add a function that prints one line of a receipt: quantity, name and amount. Add a test.', model: 'receipt' },
];

export async function createSample(dir: string): Promise<void> {
  const run = promisify(execFile);
  for (const [file, content] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await fs.writeFile(path.join(dir, file), content);
  }
  const git = (...args: string[]): Promise<unknown> => run('git', ['-c', 'user.name=Switchyard', '-c', 'user.email=switchyard@localhost', '-c', 'commit.gpgSign=false', ...args], { cwd: dir });
  await git('init', '--quiet', '--initial-branch=main');
  await git('add', '--all');
  await git('commit', '--quiet', '-m', 'Start the corner shop');
}

export const sampleTasks = (projectId: string): NewTask[] =>
  SAMPLE_TASKS.map((t) => ({ ...t, projectId, agent: 'demo', check: 'node --test', budgetUsd: 1 }));
