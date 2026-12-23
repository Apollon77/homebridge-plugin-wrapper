import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import createDebug from 'debug';
import { Characteristic } from '../Characteristic.js';
import { Service } from '../Service.js';
import { errorMessage } from '../util/errors.js';
import { guardedUpdate } from '../util/guardedUpdate.js';
import * as tlv from '../util/tlv.js';
import { UnreadableWriteError } from '../util/unreadableWriteError.js';
const debug = createDebug('HAP-NodeJS:Television:AccessControl');
var AccessControlTypes;
(function (AccessControlTypes) {
    AccessControlTypes[AccessControlTypes["PASSWORD"] = 1] = "PASSWORD";
    AccessControlTypes[AccessControlTypes["PASSWORD_REQUIRED"] = 2] = "PASSWORD_REQUIRED";
})(AccessControlTypes || (AccessControlTypes = {}));
/**
 * This defines the Access Level for TVs and Speakers. It is pretty much only used for the AirPlay 2 protocol
 * so this information is not really useful.
 *
 * @group Television
 */
export var AccessLevel;
(function (AccessLevel) {
    // noinspection JSUnusedGlobalSymbols
    /**
     * This access level is set when the user selects "Anyone" or "Anyone On The Same Network"
     * in the Access Control settings.
     */
    AccessLevel[AccessLevel["ANYONE"] = 0] = "ANYONE";
    /**
     * This access level is set when the user selects "Only People Sharing this Home" in the
     * Access Control settings.
     * On this level password setting is ignored.
     * Requests to the HAPServer can only come from Home members anyway, so there is no real use to it.
     * This is pretty much only used for the AirPlay 2 protocol.
     */
    AccessLevel[AccessLevel["HOME_MEMBERS_ONLY"] = 1] = "HOME_MEMBERS_ONLY";
    // 2 seems to be also a valid value in the range, but never encountered it.
    // so don't know what's the use of it.
})(AccessLevel || (AccessLevel = {}));
/**
 * @group Television
 */
export var AccessControlEvent;
(function (AccessControlEvent) {
    AccessControlEvent["ACCESS_LEVEL_UPDATED"] = "update-control-level";
    AccessControlEvent["PASSWORD_SETTING_UPDATED"] = "update-password";
})(AccessControlEvent || (AccessControlEvent = {}));
/**
 * @group Television
 */
export class AccessControlManagement extends EventEmitter {
    accessControlService;
    /**
     * The current access level set for the Home
     */
    accessLevel = 0;
    passwordRequired = false;
    password; // kept when passwordRequired = false, but getPassword() does not return it then
    constructor(password, service) {
        super();
        this.accessControlService = service || new Service.AccessControl();
        this.setupServiceHandlers(password);
    }
    /**
     * @returns the AccessControl service
     */
    getService() {
        return this.accessControlService;
    }
    /**
     * @returns the current {@link AccessLevel} configured for the Home
     */
    getAccessLevel() {
        return this.accessLevel;
    }
    /**
     * @returns the current password configured for the Home or `undefined` if no password is required.
     */
    getPassword() {
        return this.passwordRequired ? this.password : undefined;
    }
    /**
     * This destroys the AccessControlManagement.
     * It unregisters all GET or SET handlers it has associated with the given AccessControl service.
     * It removes all event handlers which were registered to this object.
     */
    destroy() {
        this.removeAllListeners();
        this.accessControlService.getCharacteristic(Characteristic.AccessControlLevel).removeOnSet();
        if (this.accessControlService.testCharacteristic(Characteristic.PasswordSetting)) {
            this.accessControlService.getCharacteristic(Characteristic.PasswordSetting).removeOnSet();
        }
    }
    handleAccessLevelChange(value) {
        this.accessLevel = value;
        setTimeout(() => {
            // the value of this write, not the state at the time the timer fires: another write may have followed by then
            this.emit(AccessControlEvent.ACCESS_LEVEL_UPDATED, value);
        }, 0).unref();
    }
    // The value is read whole before anything acts on it: a missing entry, an empty one and one too short for its reader are a write the library could
    // not read, answered as an invalid value with the setting left as it stands and nothing told.
    handlePasswordChange(value) {
        let password;
        let passwordRequired;
        try {
            const objects = tlv.decode(Buffer.from(value, 'base64'));
            password = objects[AccessControlTypes.PASSWORD]?.toString('utf8');
            passwordRequired = !!objects[AccessControlTypes.PASSWORD_REQUIRED].readUInt8(0);
        }
        catch (error) {
            debug('Received a PasswordSetting write that cannot be read: %s', errorMessage(error));
            throw new UnreadableWriteError();
        }
        this.password = password;
        this.passwordRequired = passwordRequired;
        setTimeout(() => {
            // the values of this write, not the state at the time the timer fires: another write may have followed by then
            this.emit(AccessControlEvent.PASSWORD_SETTING_UPDATED, password, passwordRequired);
        }, 0).unref();
    }
    setupServiceHandlers(enabledPasswordCharacteristics) {
        const accessControlLevel = this.accessControlService.getCharacteristic(Characteristic.AccessControlLevel)
            .onSet(value => this.handleAccessLevelChange(value));
        guardedUpdate(accessControlLevel, 0);
        if (enabledPasswordCharacteristics) {
            const passwordSetting = this.accessControlService.getCharacteristic(Characteristic.PasswordSetting)
                .onSet(value => this.handlePasswordChange(value));
            guardedUpdate(passwordSetting, '');
        }
    }
}
//# sourceMappingURL=AccessControlManagement.js.map