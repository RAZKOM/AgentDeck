import { WindowsFocus } from './win.js';
import { MacFocus } from './mac.js';

class NoFocus {
  async chain() {
    return [];
  }
  async focus() {
    return false;
  }
  async isFront() {
    return false;
  }
  dispose() {}
}

export function createFocus() {
  if (process.platform === 'win32') return new WindowsFocus();
  if (process.platform === 'darwin') return new MacFocus();
  return new NoFocus();
}
