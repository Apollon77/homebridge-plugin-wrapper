import * as hapNodeJs from './hap.js';
export * from './hap.js';
// Until 2.3.0 this package was CommonJS, so `import hap from '@homebridge/hap-nodejs'` received the whole module
// (homebridge itself imports it that way). Keep that working: the default export is the module as a whole.
/**
 * The module as a whole, the same as the named exports. It is left out of the documentation, which would otherwise list everything twice.
 * @hidden
 */
export default hapNodeJs;
//# sourceMappingURL=index.js.map