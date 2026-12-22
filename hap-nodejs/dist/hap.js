import createDebug from 'debug';
import { libraryVersion } from './lib/util/libraryVersion.js';
import './lib/definitions/index.js';
/**
 * @group Utils
 */
export * as LegacyTypes from './accessories/types.js';
export { PairingStates } from './internal-types.js';
export * from './lib/Accessory.js';
export * from './lib/Bridge.js';
export * from './lib/camera/index.js';
export * from './lib/Characteristic.js';
export * from './lib/controller/index.js';
export * from './lib/datastream/index.js';
export * from './lib/HAPServer.js';
export * from './lib/lock/AccessCodeManagement.js';
export * from './lib/lock/NFCAccessManagement.js';
export * from './lib/model/AccessoryInfo.js';
export * from './lib/model/HAPFileStorage.js';
export * from './lib/model/HAPStorage.js';
export * from './lib/Service.js';
export * from './lib/tv/AccessControlManagement.js';
export * from './lib/util/clone.js';
export * from './lib/util/color-utils.js';
export * from './lib/util/error-status.js';
export * from './lib/util/eventedhttp.js';
export * from './lib/util/hapStatusError.js';
export * from './lib/util/once.js';
export * from './lib/util/time.js';
export { decode, decodeList, decodeWithLists, encode, readUInt16, readUInt32, readUInt64LE, readVariableUIntLE, writeFloat32LE, writeUInt16, writeUInt32, writeVariableUIntLE, } from './lib/util/tlv.js';
/**
 * @group Utils
 */
export * as uuid from './lib/util/uuid.js';
export * from './types.js';
const debug = createDebug('HAP-NodeJS:Init');
/**
 * This method can be used to retrieve the current running library version of the HAP-NodeJS framework.
 * @returns The SemVer version string.
 *
 * @group Utils
 */
export function HAPLibraryVersion() {
    return libraryVersion();
}
function printInit() {
    debug('Initializing HAP-NodeJS v%s ...', HAPLibraryVersion());
}
printInit();
//# sourceMappingURL=hap.js.map