/** What was typed and not sent yet, by what it is about. It outlives the view it was typed in, and a reload of the page. */
export class Kept<T> {
  readonly #name: string;
  readonly #all: Map<string, T>;
  constructor(name: string) {
    this.#name = name;
    this.#all = new Map(JSON.parse(sessionStorage.getItem(name) ?? '[]') as [string, T][]);
  }
  get(key: string): T | undefined { return this.#all.get(key); }
  set(key: string, value: T): void { this.#all.set(key, value); this.#save(); }
  delete(key: string): void { if (this.#all.delete(key)) this.#save(); }
  // A full store only means that a reload forgets, so it must not get in the way of typing.
  #save(): void { try { sessionStorage.setItem(this.#name, JSON.stringify([...this.#all])); } catch { /* kept until the reload */ } }
}
