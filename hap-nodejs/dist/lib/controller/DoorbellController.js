import { Buffer } from 'node:buffer';
import { EventTriggerOption } from '../camera/index.js';
import { Characteristic } from '../Characteristic.js';
import { Service } from '../Service.js';
import { guardedUpdate } from '../util/guardedUpdate.js';
import * as tlv from '../util/tlv.js';
import { CameraController } from './CameraController.js';
var OperatingStateResponseTypes;
(function (OperatingStateResponseTypes) {
    OperatingStateResponseTypes[OperatingStateResponseTypes["STATE"] = 1] = "STATE";
    OperatingStateResponseTypes[OperatingStateResponseTypes["ABNORMAL_REASONS"] = 2] = "ABNORMAL_REASONS";
})(OperatingStateResponseTypes || (OperatingStateResponseTypes = {}));
/**
 * How well a doorbell is working, for {@link DoorbellController.setOperatingState}.
 *
 * @group Doorbell
 */
export var DoorbellOperatingState;
(function (DoorbellOperatingState) {
    DoorbellOperatingState[DoorbellOperatingState["NORMAL"] = 0] = "NORMAL";
    DoorbellOperatingState[DoorbellOperatingState["LIMITED_FUNCTIONALITY"] = 1] = "LIMITED_FUNCTIONALITY";
    DoorbellOperatingState[DoorbellOperatingState["SHUTDOWN_IMMINENT"] = 2] = "SHUTDOWN_IMMINENT";
})(DoorbellOperatingState || (DoorbellOperatingState = {}));
/**
 * Why a doorbell is not working normally. The values are flags: several can be true at once.
 *
 * @group Doorbell
 */
export var DoorbellOperatingStateAbnormalReason;
(function (DoorbellOperatingStateAbnormalReason) {
    DoorbellOperatingStateAbnormalReason[DoorbellOperatingStateAbnormalReason["OTHER"] = 1] = "OTHER";
    DoorbellOperatingStateAbnormalReason[DoorbellOperatingStateAbnormalReason["LOW_TEMPERATURE"] = 2] = "LOW_TEMPERATURE";
    DoorbellOperatingStateAbnormalReason[DoorbellOperatingStateAbnormalReason["HIGH_TEMPERATURE"] = 4] = "HIGH_TEMPERATURE";
})(DoorbellOperatingStateAbnormalReason || (DoorbellOperatingStateAbnormalReason = {}));
/**
 * Builds the value of the Operating State Response characteristic of a doorbell service.
 * {@link DoorbellController.setOperatingState} does this for a doorbell made with the controller; use this
 * function for a doorbell service of your own.
 *
 * HomeKit does not document the characteristic. The layout comes from Apple's own HomeKit code.
 *
 * @example
 * ```ts
 * doorbellService.updateCharacteristic(Characteristic.OperatingStateResponse, encodeOperatingStateResponse(
 *   DoorbellOperatingState.LIMITED_FUNCTIONALITY,
 *   [DoorbellOperatingStateAbnormalReason.HIGH_TEMPERATURE],
 * ));
 * ```
 * @param state - how well the doorbell is working
 * @param abnormalReasons - why it is not working normally. Leave it out for {@link DoorbellOperatingState.NORMAL}.
 * @group Doorbell
 */
export function encodeOperatingStateResponse(state, abnormalReasons = []) {
    const reasons = abnormalReasons.reduce((flags, reason) => flags | reason, 0);
    return Buffer.concat([
        tlv.encode(OperatingStateResponseTypes.STATE, state),
        ...(reasons
            ? [
                tlv.encode(OperatingStateResponseTypes.ABNORMAL_REASONS, reasons),
            ]
            : []),
    ]).toString('base64');
}
/**
 * The `DoorbellController` to efficiently manage doorbell implementations with HAP-NodeJS.
 *
 * NOTICE: We subclass from the {@link CameraController} here and deliberately do not introduce/set an
 * own/custom ControllerType for Doorbells, as Cameras and Doorbells are pretty much the same thing
 * and would collide otherwise.
 * As the possibility exists, both the CameraController and DoorbellController are written to support migration
 * from one to another. Meaning a serialized CameraController can be initialized as a DoorbellController
 * (on startup in {@link Controller.initWithServices}) and vice versa.
 * A doorbell whose options change while it runs is constructed again with the new options and handed to {@link Accessory.replaceController}, which
 * takes a camera to a doorbell and a doorbell to a camera too.
 *
 * @group Doorbell
 */
export class DoorbellController extends CameraController {
    doorbellService;
    doorbellServiceExternallySupplied = false;
    /**
     * The doorbell's options, kept for the controller's life, which serve every configure: each builds the Doorbell service under its given name or takes
     * the external service again, a configure after the controller's removal among them.
     */
    doorbellOptions;
    /**
     * Initializes a new `DoorbellController`.
     * @param options - The {@link CameraControllerOptions} and optional {@link DoorbellOptions}.
     */
    constructor(options) {
        super(options);
        this.doorbellOptions = {
            name: options.name,
            externalDoorbellService: options.externalDoorbellService,
        };
    }
    /**
     * Call this method to signal a doorbell button press.
     */
    ringDoorbell() {
        if (!this.doorbellService) {
            // a ring from a plugin event (a webhook, a push) can come before configureController or after the controller was
            // removed. Throwing here would end the process of a plugin which does not expect it
            console.warn('HAP-NodeJS WARNING: ringDoorbell() was called while the doorbell controller is not added to an accessory. The ring was ignored.');
            return;
        }
        guardedUpdate(this.doorbellService.getCharacteristic(Characteristic.ProgrammableSwitchEvent), Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS);
    }
    /**
     * Call this method to tell the Home app how well the doorbell is working, for example that it is too hot or
     * too cold to work fully. It sets the Operating State Response characteristic of the doorbell service, and adds
     * that characteristic on the first call.
     *
     * For a doorbell service which was not made with this controller, see {@link encodeOperatingStateResponse}.
     *
     * @example
     * ```ts
     * doorbellController.setOperatingState(DoorbellOperatingState.LIMITED_FUNCTIONALITY, [
     *   DoorbellOperatingStateAbnormalReason.HIGH_TEMPERATURE,
     * ]);
     *
     * // when it has cooled down
     * doorbellController.setOperatingState(DoorbellOperatingState.NORMAL);
     * ```
     * @param state - how well the doorbell is working
     * @param abnormalReasons - why it is not working normally. Leave it out for {@link DoorbellOperatingState.NORMAL}.
     */
    setOperatingState(state, abnormalReasons = []) {
        if (!this.doorbellService) {
            // as with ringDoorbell(): a call from a plugin event must not end the process of the plugin
            console.warn('HAP-NodeJS WARNING: setOperatingState() was called while the doorbell controller is not added to an accessory. The state was ignored.');
            return;
        }
        // The state is encoded before the characteristic is read, because the read adds it at the first call and a state the encoder refuses adds nothing.
        const response = encodeOperatingStateResponse(state, abnormalReasons);
        guardedUpdate(this.doorbellService.getCharacteristic(Characteristic.OperatingStateResponse), response);
    }
    constructServices() {
        if (this.doorbellOptions.externalDoorbellService) {
            this.doorbellService = this.doorbellOptions.externalDoorbellService;
            this.doorbellServiceExternallySupplied = true;
        }
        else {
            this.doorbellService = new Service.Doorbell(this.doorbellOptions.name ?? '', '');
            this.doorbellServiceExternallySupplied = false;
        }
        this.doorbellService.setPrimaryService();
        const serviceMap = super.constructServices();
        if (!this.doorbellServiceExternallySupplied) {
            serviceMap.doorbell = this.doorbellService;
        }
        return serviceMap;
    }
    initWithServices(serviceMap) {
        const result = super._initWithServices(serviceMap);
        if (this.doorbellOptions.externalDoorbellService) {
            this.doorbellService = this.doorbellOptions.externalDoorbellService;
            this.doorbellServiceExternallySupplied = true;
            if (result.serviceMap.doorbell) {
                delete result.serviceMap.doorbell;
                result.updated = true;
            }
        }
        else {
            this.doorbellService = result.serviceMap.doorbell;
            this.doorbellServiceExternallySupplied = false;
            if (!this.doorbellService) { // see NOTICE above
                this.doorbellService = new Service.Doorbell(this.doorbellOptions.name ?? '', '');
                result.serviceMap.doorbell = this.doorbellService;
                result.updated = true;
            }
        }
        this.doorbellService.setPrimaryService();
        if (result.updated) {
            return result.serviceMap;
        }
    }
    /**
     * The camera's plugin-supplied services and the doorbell service the plugin supplies as its own.
     * @private
     */
    pluginSuppliedServices() {
        const services = super.pluginSuppliedServices();
        if (this.doorbellServiceExternallySupplied && this.doorbellService) {
            services.push(this.doorbellService);
        }
        return services;
    }
    /**
     * The camera's types and the Doorbell, which the doorbell builds where the plugin supplies none of its own.
     * @private
     */
    serviceTypesWithoutSubtype() {
        return this.doorbellOptions.externalDoorbellService
            ? super.serviceTypesWithoutSubtype()
            : [
                ...super.serviceTypesWithoutSubtype(),
                Service.Doorbell,
            ];
    }
    // eslint-disable-next-line unused-imports/no-unused-vars
    migrateFromDoorbell(_serviceMap) {
        return false;
    }
    // A doorbell with the camera capabilities block needs no motion sensor, since the hubs open and keep a recording at a press alone. The base's constructor
    // reads this before any field of the doorbell is set, and it reads none.
    motionSensorRequired() {
        return false;
    }
    retrieveEventTriggerOptions() {
        const result = super.retrieveEventTriggerOptions();
        result.add(EventTriggerOption.DOORBELL);
        return result;
    }
    handleControllerRemoved() {
        super.handleControllerRemoved();
        this.doorbellService = undefined;
    }
    configureServices() {
        super.configureServices();
        this.doorbellService.getCharacteristic(Characteristic.ProgrammableSwitchEvent)
            .onGet(() => null); // a value of null represents nothing is pressed
    }
}
//# sourceMappingURL=DoorbellController.js.map