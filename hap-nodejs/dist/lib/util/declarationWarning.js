/**
 * Prints the warning of how a characteristic was declared to the console, where nothing heard it: the characteristic's name and UUID, the warning, and
 * the stack it was raised at. A characteristic on no accessory carries no accessory name, which makes the stack the one thing that locates the fault.
 * Only a declaration's warning is printed here, since every other warning quotes the characteristic's value, and on something like Password Setting
 * that value is the secret itself.
 * @param characteristic - The characteristic the warning is of.
 * @param message - The warning.
 * @param stack - Where the warning was raised.
 */
export function printDeclarationWarning(characteristic, message, stack) {
    console.warn(`HAP-NodeJS WARNING: [${characteristic.displayName} (${characteristic.UUID})] ${message}\nThrown at: ${stack ?? 'unknown'}`);
}
//# sourceMappingURL=declarationWarning.js.map