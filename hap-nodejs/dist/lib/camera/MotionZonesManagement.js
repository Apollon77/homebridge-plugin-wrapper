import { Access, Characteristic } from '../Characteristic.js';
import { HAPStatus } from '../HAPServer.js';
import { Service } from '../Service.js';
import { CommandQueue } from '../util/commandQueue.js';
import { counted } from '../util/counted.js';
import { guardedUpdate } from '../util/guardedUpdate.js';
import { HapStatusError } from '../util/hapStatusError.js';
import * as uuid from '../util/uuid.js';
import { CAMERA_SPECIFICATION_VERSION } from './capabilities/cameraSensors.js';
import { decodeCameraZones, encodeCameraZones, ZONE_DATA_VERSION } from './capabilities/zones.js';
import { reconcileSensorServices, sensorServiceKey } from './capabilityKeys.js';
import { DELEGATE_CALL_TIMEOUT, settleWithinBound } from './session/settleWithin.js';
// The zones a service starts with and a factory reset restores: Active on and Zone Data of the version the spec has implementations write, with no entry.
const DEFAULT_ZONES = encodeCameraZones({ zoneDataVersion: ZONE_DATA_VERSION, zoneData: [] });
const DEFAULT_STATE = { active: true, zones: DEFAULT_ZONES };
// How each reason's failure of the sensor's function is reported, the delegate helpers adding the failure itself.
const FAILURES = {
    write: 'The motionZones function failed to apply a write of the motion zones of video sensor',
    restore: 'The motionZones function failed to apply the restored motion zones of video sensor',
    reset: 'The motionZones function failed to apply the reset motion zones of video sensor',
};
/* Why a decoded Camera Zones value does not fit the sensor, as a clause naming the rule, or undefined for a value it takes. The spec forms each zone from a
 * polygon in the sensor's coordinate space and names each zone by its identifier: a polygon needs three vertices, every vertex lies within the sensor's
 * width and height, and an identifier names one zone across the whole value. An empty list and a Zone Data entry with no polygons clear the zones, and a
 * self-intersecting polygon is left to the plugin.
 */
function refusal(payload, dimensions) {
    const identifiers = new Set();
    for (const { polygons } of payload.zoneData) {
        for (const { identifier, vertices } of polygons) {
            if (vertices.length < 3) {
                return `the zone ${identifier} has ${counted(vertices.length, 'vertex', 'vertices')}, where a polygon needs at least three`;
            }
            for (const [x, y] of vertices) {
                if (x > dimensions.width || y > dimensions.height) {
                    return `the zone ${identifier} has the vertex (${x}, ${y}) outside the sensor's ${dimensions.width} by ${dimensions.height} pixels`;
                }
            }
            if (identifiers.has(identifier)) {
                return `the zone identifier ${identifier} appears more than once`;
            }
            identifiers.add(identifier);
        }
    }
    return undefined;
}
// A failure's message as a clause, its closing period dropped, because the problem that carries it has one sentence.
function messageOf(error) {
    return (error?.message ?? String(error)).replace(/\.$/, '');
}
/**
 * Serves one video sensor's Camera Motion Zones service: it holds the zones in force and whether they are active, hands each change a write asks for to
 * the sensor's `motionZones` function and keeps it once the function accepts it. The service runs its writes one at a time, in the order they arrive.
 * A write of `Active` behind a write of Camera Zones hands the function the zones that write left in force.
 *
 * A Camera Zones write is refused with `INVALID_VALUE_IN_REQUEST` before it waits, with one value-refused problem naming the sensor and the rule, when its
 * value does not decode, a polygon has fewer than three vertices, a vertex lies beyond the sensor's width or height, or an identifier repeats within the
 * value. The refusal is a problem rather than a debug event, because it means zones a user drew are not in force. A write the function rejects or leaves
 * unsettled at the bound fails with `SERVICE_COMMUNICATION_FAILURE` and keeps the zones in force, and a read answers those zones rather than the failed
 * write's status.
 *
 * The accessory answers a hub's write as timed out well before the delegate call bound, while the wait runs on to the bound: a write the hub saw time out
 * still applies when the function settles within the bound, and the hub reads the zones in force back. A hub subscribed to Camera Zones hears the zones a
 * restore or a factory reset puts in force. A saved slice a restore refuses stays saved until the camera's next save.
 */
export class MotionZonesManagement {
    /**
     * The service's key in the camera's service map.
     * @private
     */
    serviceKey;
    motionZones;
    reporter;
    sensorUUID;
    sensorDimensions;
    service;
    queue = new CommandQueue();
    stateChangeDelegate;
    /**
     * The zones in force, which answer reads, the sensor's function and `serialize`; the characteristics' values follow them.
     */
    state = DEFAULT_STATE;
    /**
     * The abort controller of the current generation of writes. A factory reset aborts it and starts a new one, and a destroy aborts it alone. A write
     * that arrived under an aborted controller fails at its turn, one the sensor's function holds is cut, and one whose call settled fails when the
     * controller it arrived under was aborted before its turn resumed. No call of the function listens on it: a write's call's signal is aborted through
     * the write in flight, and a restore's or a reset's never is.
     */
    generation = new AbortController();
    /**
     * The controller of the write whose call of the sensor's function the class is making or waiting on: set before the write's call is made, since the
     * function can set off a factory reset or the camera's removal inside its own call, and cleared as its wait ends, by the call's settling, its bound or the
     * generation. It holds no other write's, since a later write's turn begins only once the one before it has returned. The write's own bound aborts it,
     * and a factory reset and a destroy abort it before anything else: a pending write's signal reads aborted before a reset's own call of the function is
     * made, a reset made inside the write's own call among them.
     */
    writeInFlight;
    /**
     * Adopts the saved service or builds one, and writes its version and its sensor's UUID to it and the defaults to a service it builds. An adopted service
     * keeps the values it holds until the restore or the camera's first context writes the zones in force, which means a hub subscribed to it hears no move
     * to the defaults and back.
     * @param options - The sensor's options.
     * @param service - A saved service to adopt.
     */
    constructor(options, service) {
        this.motionZones = options.motionZones;
        this.reporter = options.reporter;
        this.sensorUUID = options.sensorUUID.toLowerCase();
        this.sensorDimensions = options.sensorDimensions;
        this.serviceKey = MotionZonesManagement.serviceKey(this.sensorUUID);
        this.service = service ?? new Service.CameraMotionZones('', this.sensorUUID);
        // A service saved without Sensor UUID gains it through addCharacteristic, where getCharacteristic would add it with a warning, and a saved Camera Zones takes
        // its definition's permissions, because a save carries the permissions it was saved with and would keep Notify from every installed camera.
        if (service !== undefined) {
            if (!service.testCharacteristic(Characteristic.SensorUUID)) {
                service.addCharacteristic(Characteristic.SensorUUID);
            }
            service.getCharacteristic(Characteristic.CameraZones).setProps({ perms: new Characteristic.CameraZones().props.perms });
        }
        guardedUpdate(this.service.getCharacteristic(Characteristic.Version), CAMERA_SPECIFICATION_VERSION);
        guardedUpdate(this.service.getCharacteristic(Characteristic.SensorUUID), uuid.write(this.sensorUUID).toString('base64'));
        if (service === undefined) {
            this.project();
        }
        this.setupServiceHandlers();
    }
    /**
     * The key a video sensor's service carries in the camera's service map.
     * @param sensorUUID - The video sensor's UUID.
     * @returns The capability prefix, `motionZones:` and the UUID in lowercase.
     * @private
     */
    static serviceKey(sensorUUID) {
        return sensorServiceKey('motionZones', sensorUUID);
    }
    /**
     * Reconciles every listed video sensor's service in a restored service map, in the order given: a sensor's saved service under its key is adopted, and a
     * sensor without one gets a new service, inserted. The key of a sensor the camera does not list is left to the capability key sweep.
     * @param serviceMap - The camera's service map, changed in place.
     * @param sensors - Each listed video sensor's options, in the camera's order.
     * @param create - Builds a sensor's management over its saved service, or over a new one when it is given none.
     * @returns Whether the map changed.
     * @private
     */
    static reconcile(serviceMap, sensors, create) {
        return reconcileSensorServices(serviceMap, sensors, options => MotionZonesManagement.serviceKey(options.sensorUUID), (options, service) => create(options, service).getService());
    }
    /**
     * The Camera Motion Zones service.
     * @returns The service.
     */
    getService() {
        return this.service;
    }
    /**
     * The state to persist.
     * @returns Whether `Active` is on and the Camera Zones value in force.
     * @private
     */
    serialize() {
        return { ...this.state };
    }
    /**
     * Restores persisted state: a slice whose `active` is a boolean and whose `zones` decodes and fits the sensor's current dimensions is put in force, and
     * any other leaves the defaults in force, with one value-refused problem. Active and Camera Zones take the zones in force, no save is requested, and the
     * sensor's function is called with them under `'restore'` without being awaited.
     * @param state - The persisted state.
     * @private
     */
    deserialize(state) {
        const refused = this.refusalOfSaved(state);
        if (refused === undefined) {
            this.state = { active: state.active, zones: state.zones };
        }
        else {
            this.reporter.problem({
                kind: 'value-refused',
                level: 'warning',
                sensorUUID: this.sensorUUID,
                sentence: `The saved motion zones of video sensor ${this.sensorUUID} cannot be restored because ${refused}. The defaults apply.`,
            });
            this.state = DEFAULT_STATE;
        }
        this.project();
        this.tell('restore');
    }
    /**
     * Sets the delegate an accepted write and a factory reset call, which is how the owner persists the zones.
     * @param delegate - The delegate, or `undefined` to clear it.
     * @private
     */
    setupStateChangeDelegate(delegate) {
        this.stateChangeDelegate = delegate;
    }
    /**
     * Puts the defaults in force: the signal of the write whose call the class is making or waiting on is aborted first, which is why the plugin hears that the
     * write is not wanted before it hears the defaults. Every write still waiting fails, a write the sensor's function holds included, the
     * characteristics take the defaults, the owner is asked to save, and the function is called with them under `'reset'` without being awaited, with a
     * signal nothing aborts. A restore's or an earlier reset's call still unsettled is not aborted.
     */
    handleFactoryReset() {
        this.writeInFlight?.abort();
        this.generation.abort();
        this.generation = new AbortController();
        this.state = DEFAULT_STATE;
        this.project();
        this.stateChangeDelegate?.();
        this.tell('reset');
    }
    /**
     * Aborts the signal of the write whose call the class is making or waiting on, then fails every write still waiting, a write the sensor's function
     * holds included, and every write that arrives later, before the service is dropped. A restore's or a reset's call still unsettled is not aborted.
     * The write handlers stay, and a later write fails at its turn rather than writing the characteristic. Safe to call more than once.
     */
    destroy() {
        this.writeInFlight?.abort();
        this.generation.abort();
    }
    // Each write takes the generation it arrived under before it queues, and a read answers the zones in force, because a refused or failed write leaves its
    // status on the characteristic and a plain read would answer that status.
    setupServiceHandlers() {
        const active = this.service.getCharacteristic(Characteristic.Active);
        const zones = this.service.getCharacteristic(Characteristic.CameraZones);
        // Camera Zones is admin-only by its definition, and the service's generic Active is marked here: a user who may not draw a zone may not switch the zones
        // off.
        active.setProps({
            adminOnlyAccess: [Access.WRITE],
        });
        active.onGet(() => this.activeValue());
        zones.onGet(() => this.state.zones);
        active.onSet(async (value) => {
            const { generation } = this;
            await this.queue.run(async () => this.apply(generation, { active: !!value }));
        });
        zones.onSet(async (value) => {
            this.refuseWrite(value);
            const { generation } = this;
            await this.queue.run(async () => this.apply(generation, { zones: value }));
        });
    }
    // A Camera Zones value that does not decode or does not fit the sensor is refused before it waits, and a refusal never holds the queue.
    refuseWrite(value) {
        let refused;
        try {
            refused = refusal(decodeCameraZones(value), this.sensorDimensions);
        }
        catch (error) {
            refused = `its value does not decode as Camera Zones (${messageOf(error)})`;
        }
        if (refused !== undefined) {
            this.reporter.problem({
                kind: 'value-refused',
                level: 'warning',
                sensorUUID: this.sensorUUID,
                sentence: `A write of the motion zones of video sensor ${this.sensorUUID} was refused because ${refused}. The zones in force stand.`,
            });
            throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
        }
    }
    /* A write's turn. A write a factory reset or a destroy overtook fails without reaching the sensor's function. Otherwise the function is called with the
     * zones the write asks for, read over the zones in force at this turn, and awaited within the delegate call bound counted from this call: time spent
     * queued takes nothing from it. Only a call that settles puts the zones in force and asks the owner to save, and the characteristic takes the written
     * value after. A call that settled fails its write all the same when a factory reset or a destroy passed before the turn resumed, as a call still
     * pending does. A reset's defaults, which the function hears last, stay in force. The call's controller is made here and is the write in flight from
     * before the function is called until the wait ends, which is why a factory reset or a destroy aborts the call's signal, one the function sets off inside its own
     * call among them. The zones are read before the field is set: nothing between the set and the wait can throw and leave it held. A call cut at its
     * bound is unsettled there, and its signal is aborted.
     */
    async apply(generation, change) {
        if (generation.signal.aborted) {
            throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }
        const next = {
            ...this.state,
            ...change,
        };
        const zones = this.zonesOf(next);
        const call = new AbortController();
        this.writeInFlight = call;
        const pending = this.call('write', zones, call);
        const { cutAtBound, outcome } = await settleWithinBound(pending, generation.signal);
        this.writeInFlight = undefined;
        if (!outcome || generation.signal.aborted) {
            if (cutAtBound) {
                call.abort();
                this.reporter.problem({
                    kind: 'plugin-failure',
                    level: 'warning',
                    sensorUUID: this.sensorUUID,
                    sentence: `The motionZones function did not settle a write of the motion zones of video sensor ${this.sensorUUID} within `
                        + `${DELEGATE_CALL_TIMEOUT / 1000} seconds: the write fails and the zones in force stand.`,
                });
            }
            throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }
        this.state = next;
        this.stateChangeDelegate?.();
    }
    // Why a saved slice cannot be put in force, as a clause, or undefined for one that can, checked against the sensor's current dimensions.
    refusalOfSaved(state) {
        if (typeof state.active !== 'boolean') {
            return 'its active flag is no boolean';
        }
        try {
            return refusal(decodeCameraZones(state.zones), this.sensorDimensions);
        }
        catch (error) {
            return `its zones do not decode as Camera Zones (${messageOf(error)})`;
        }
    }
    /* Calls the sensor's function with the zones in force without awaiting it, its failure a plugin-failure problem under the reason's sentence, under a
     * controller of its own that nothing aborts: only a write's controller is the write in flight, set before its call is made.
     */
    tell(reason) {
        void this.call(reason, this.zonesOf(this.state), new AbortController());
    }
    /* One call of the sensor's function, a write's, a restore's or a reset's, under the controller its caller made, whose signal listens on nothing, and
     * answers the call's promise. A write's controller is the write in flight from before this call, since the function can set off a factory reset or the
     * camera's removal inside its own call, which aborts it there as at any later moment of the write's wait; its bound aborts it too. A restore's or a
     * reset's is never aborted, and every rejection of theirs is reported. A timeout signal or the generation's own, handed to the function, would abort long
     * after a call that settled. A rejection is reported under the reason's sentence unless the call's signal was aborted first. The function is called with no
     * receiver.
     */
    call(reason, zones, call) {
        const motionZones = this.motionZones;
        const pending = (async () => motionZones(zones, reason, call.signal))();
        this.reporter.rejection('plugin-failure', pending, `${FAILURES[reason]} ${this.sensorUUID}`, call.signal, { sensorUUID: this.sensorUUID });
        return pending;
    }
    /**
     * Writes the zones in force to Active and Camera Zones through the guarded update, never a set path, which the camera controller calls at the first
     * context of each configuration. No write of the class's own reaches a handler, and a write that leaves a value as it stands tells a subscribed hub
     * nothing.
     * @private
     */
    project() {
        guardedUpdate(this.service.getCharacteristic(Characteristic.Active), this.activeValue());
        guardedUpdate(this.service.getCharacteristic(Characteristic.CameraZones), this.state.zones);
    }
    activeValue() {
        return this.state.active
            ? Characteristic.Active.ACTIVE
            : Characteristic.Active.INACTIVE;
    }
    // The zones a state holds, decoded afresh: a function that changes what it was handed changes nothing the class keeps.
    zonesOf(state) {
        return {
            active: state.active,
            zoneData: decodeCameraZones(state.zones).zoneData,
        };
    }
}
//# sourceMappingURL=MotionZonesManagement.js.map