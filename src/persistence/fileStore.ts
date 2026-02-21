/**
 * fileStore.ts — Generic JSON/YAML file-based persistence utility.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { ensureDir } from '../core/pinsrPaths';

export class FileStore<T> {
  private filePath: string;
  private format: 'json' | 'yaml';

  constructor(filePath: string, format: 'json' | 'yaml' = 'json') {
    this.filePath = filePath;
    this.format = format;
  }

  /** Read data from the file. Returns null if the file doesn't exist. */
  read(): T | null {
    if (!fs.existsSync(this.filePath)) return null;
    try {
      const raw = fs.readFileSync(this.filePath, 'utf-8');
      if (this.format === 'yaml') {
        return yaml.load(raw) as T;
      }
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  /** Write data to the file. Creates directories as needed. */
  write(data: T): void {
    ensureDir(path.dirname(this.filePath));
    const content =
      this.format === 'yaml'
        ? yaml.dump(data, { lineWidth: 120 })
        : JSON.stringify(data, null, 2);
    fs.writeFileSync(this.filePath, content, 'utf-8');
  }

  /** Read with a default value if file doesn't exist. */
  readOrDefault(defaultValue: T): T {
    return this.read() ?? defaultValue;
  }

  /** Update: read, apply function, write. */
  update(updater: (current: T | null) => T): void {
    const current = this.read();
    const updated = updater(current);
    this.write(updated);
  }

  /** Check if the file exists. */
  exists(): boolean {
    return fs.existsSync(this.filePath);
  }

  /** Delete the file. */
  delete(): void {
    if (fs.existsSync(this.filePath)) {
      fs.unlinkSync(this.filePath);
    }
  }
}
