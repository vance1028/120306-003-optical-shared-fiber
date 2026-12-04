// 追加式台账：业务动作一律追加条目，绝不就地改写。
// 已签收的观测即便后来被否定，原条目也保留，否定以 supersede 条目引用原编号。
import { readFile, writeFile, access } from 'node:fs/promises';

export class Ledger {
  constructor(file, seed = []) {
    this.file = file;
    this.entries = [...seed];
  }

  static async open(file, seedEntries = []) {
    try {
      await access(file);
      const raw = JSON.parse(await readFile(file, 'utf8'));
      return new Ledger(file, Array.isArray(raw.entries) ? raw.entries : []);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return new Ledger(file, seedEntries);
    }
  }

  append(entry) {
    const seq = this.entries.length + 1;
    const stored = { seq, ...entry };
    this.entries.push(stored);
    return stored;
  }

  view() {
    return this.entries;
  }

  find(predicate) {
    return this.entries.find(predicate) ?? null;
  }

  filter(predicate) {
    return this.entries.filter(predicate);
  }

  async persist() {
    await writeFile(this.file, JSON.stringify({ entries: this.entries }, null, 2) + '\n', 'utf8');
  }
}
