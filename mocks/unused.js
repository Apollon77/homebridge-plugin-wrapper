/**
 * Replacement for modules that HAP-NodeJS imports but the wrapper never calls: the other mDNS advertisers (index.js
 * always selects ciao) and a helper for incoming HAP connections (the HAP server never listens).
 */
function unused() {
    throw new Error('This module is not part of homebridge-plugin-wrapper');
}

export default unused;
export { unused as variantValue, unused as getNetAddress };
