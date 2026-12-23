// The install the class lent as it loaded, and each guarded characteristic's guard, held weakly so a characteristic that is collected takes its entry
// with it.
let install;
const guards = new WeakMap();
/**
 * Takes the install `Characteristic` lends from its static block as the class loads.
 * @param lent - The install.
 */
export function lendGuardInstall(lent) {
    install = lent;
}
/**
 * Sets a guard on one characteristic that holds none. The install is lent as the class loads, and a caller imports the class first, which is why it is always
 * lent here.
 * @param characteristic - The characteristic.
 * @param guard - The guard.
 * @returns A disposable that takes the guard away, the characteristic storing every value as written again.
 */
export function guardValues(characteristic, guard) {
    const installed = install(characteristic, guard);
    guards.set(characteristic, guard);
    return {
        [Symbol.dispose]: () => {
            guards.delete(characteristic);
            installed[Symbol.dispose]();
        },
    };
}
/**
 * Whether a characteristic stores a value as written: true for one with no guard, and for one with a guard, whether the guard answers the value as it is.
 * @param characteristic - The characteristic.
 * @param value - The value, as the characteristic would clean it up.
 * @returns Whether the value is stored as written.
 */
export function admitsValue(characteristic, value) {
    const guard = guards.get(characteristic);
    return (guard === undefined) || (guard(value) === value);
}
//# sourceMappingURL=valueGuard.js.map