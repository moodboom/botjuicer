// ext.js: the site extension (docs/design/site-ext.md) is now one kind of module: everything lives in lib/modules.js (docs/modules.md).
// This file keeps the old import path working.
export { extDir, extHooks, extSshDir, isOperator, operatorGate, bootExt, extStatic, sshExec, loadExtension } from './modules.js';
