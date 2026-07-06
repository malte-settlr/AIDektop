'use strict';

const fs = require('fs');
const path = require('path');
const { app } = require('electron');

/**
 * Minimal JSON-file store kept in the app's userData directory.
 * No dependencies, synchronous, good enough for settings + chat history.
 */
class Store {
  constructor(fileName, defaults = {}) {
    this.file = path.join(app.getPath('userData'), fileName);
    this.defaults = defaults;
    this.data = { ...defaults };
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      this.data = { ...defaults, ...JSON.parse(raw) };
    } catch {
      // first run or corrupt file — start from defaults
    }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.error(`[store] failed to save ${this.file}:`, err.message);
    }
  }

  set(patch) {
    Object.assign(this.data, patch);
    this.save();
    return this.data;
  }
}

module.exports = Store;
