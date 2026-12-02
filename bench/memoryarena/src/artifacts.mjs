// Raw request/response evidence recorder.
//
// One JSON line per HTTP request, including the adapter response and the real
// MCP tool calls used to serve it. No Authorization headers or filesystem
// secrets are recorded.

import { mkdir, writeFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';

export class ArtifactRecorder {
  constructor(directory) {
    this.directory = directory;
    this.requestsPath = join(directory, 'requests.jsonl');
    this.ready = null;
    this.sequence = 0;
  }

  async init() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    this.ready = writeFile(this.requestsPath, '', { encoding: 'utf8', mode: 0o600 });
    await this.ready;
  }

  async record(entry) {
    if (!this.ready) await this.init();
    await this.ready;
    this.sequence += 1;
    const payload = {
      schema: 1,
      sequence: this.sequence,
      at: new Date().toISOString(),
      ...entry,
    };
    await appendFile(this.requestsPath, `${JSON.stringify(payload)}\n`, 'utf8');
    return payload;
  }

  async writeJson(name, value) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await writeFile(join(this.directory, name), `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  }
}
