import { Access, ChangeReason, Characteristic, CharacteristicEventTypes, Formats } from '../Characteristic.js';
import { ServiceEventTypes } from '../Service.js';
import { DisposableStack } from '../util/disposableStack.js';
import { guardedUpdate } from '../util/guardedUpdate.js';
import { onCharacteristic } from '../util/onCharacteristic.js';
// The derivations of the whole camera, in the order a recompute tells them: the user's switches alone first, then each together with the camera in
// service, which means going out of service tells the kept tiers, then the recordings, then each stream service, and last recording allowed together with the
// accessory published, which reads nothing of the source. A switch-off or an unpublish ends the recording before the clips.
const CAMERA_DERIVATIONS = [
    'streamingAllowed',
    'recordingAllowed',
    'streamingInService',
    'recordingInService',
    'recordingPublished',
];
// The derivations of each stream service, by its key, in the order a recompute and a change of the service's own Streaming Enabled tell them, after the
// camera's own: whether the service may start or hold a stream before its Status Active. A switch-off ends a service's sessions before its Status Active
// is written.
const SERVICE_DERIVATIONS = [
    'streamOpen',
    'statusActive',
];
// A field no characteristic projects holds the value a factory reset gives it.
const DEFAULTS = {
    recordingActive: false,
    recordingAudioActive: false,
    eventSnapshotsActive: true,
    homeKitCameraActive: true,
    periodicSnapshotsActive: true,
    globalStreamingEnabled: true,
    operatingModeIndicator: true,
    manuallyDisabled: false,
    nightVision: false,
    thirdPartyCameraActive: false,
    motionEnabled: true,
};
// These are the fields only a camera with the camera capabilities block projects, which a layout saved without the block lacks.
const CAPABILITY_BLOCK_FIELDS = [
    'globalStreamingEnabled',
    'operatingModeIndicator',
    'manuallyDisabled',
    'nightVision',
    'thirdPartyCameraActive',
    'motionEnabled',
];
// A restore and a reset store the fields in this order and then tell of them in it, the camera state the sensors mirror coming after the snapshot fields.
const WRITE_ORDER = [
    'recordingActive',
    'recordingAudioActive',
    'eventSnapshotsActive',
    'periodicSnapshotsActive',
    'homeKitCameraActive',
    ...CAPABILITY_BLOCK_FIELDS,
];
/* The fields whose projections the policy marks admin-only for writes. A write through any projection, which the refresh carries to every other, needs an
 * admin. The definitions mark every field type Apple's metadata marks, which is why the set holds the fields projected through a generic type alone: the
 * recording's Active, whose definition every Active service shares.
 */
const ADMIN_ONLY_FIELDS = new Set([
    'recordingActive',
]);
// Each of these lists the field characteristics one subscribed service can carry, read when a pass runs, after the definitions have populated the characteristic types.
function globalOperatingModeFields() {
    return [
        ['homeKitCameraActive', Characteristic.HomeKitCameraActive],
        ['globalStreamingEnabled', Characteristic.StreamingEnabled],
        ['operatingModeIndicator', Characteristic.CameraOperatingModeIndicator],
        ['manuallyDisabled', Characteristic.ManuallyDisabled],
        ['nightVision', Characteristic.NightVision],
        ['thirdPartyCameraActive', Characteristic.ThirdPartyCameraActive],
    ];
}
function cameraCapabilitiesFields() {
    return [
        ['manuallyDisabled', Characteristic.ManuallyDisabled],
    ];
}
function motionSensorFields() {
    return [
        ['motionEnabled', Characteristic.MotionEnabled],
    ];
}
function cameraOperatingModeFields() {
    return [
        ['homeKitCameraActive', Characteristic.HomeKitCameraActive],
        ['eventSnapshotsActive', Characteristic.EventSnapshotsActive],
        ['periodicSnapshotsActive', Characteristic.PeriodicSnapshotsActive],
        ['operatingModeIndicator', Characteristic.CameraOperatingModeIndicator],
        ['manuallyDisabled', Characteristic.ManuallyDisabled],
        ['nightVision', Characteristic.NightVision],
        ['thirdPartyCameraActive', Characteristic.ThirdPartyCameraActive],
    ];
}
// A write from HomeKit or the plugin's setValue is a write, and every other change is the plugin surfacing a value it holds. A stream service's own
// Streaming Enabled reports its changes through the same mapping.
export function changeReason(reason) {
    return reason === ChangeReason.WRITE
        ? 'write'
        : 'update';
}
// A camera's motion and occupancy sensors carry Status Active, which follows HomeKit Camera Active at each of its changes, at a restore and at a factory
// reset. This is the one write of that rule: the recording management makes it for the sensors it holds, and the camera controller at the first context of
// each configuration and for its own where the camera has no recording management, its global service then carrying HomeKit Camera Active alone.
export function writeSensorStatusActive(sensors, active) {
    for (const sensor of sensors) {
        sensor.setCharacteristic(Characteristic.StatusActive, active);
    }
}
// The refresh writes a field's value as its projection's format holds it: it writes what a HomeKit controller would.
function projectedValue(characteristic, value) {
    if (characteristic.props.format === Formats.BOOL) {
        return value;
    }
    return value
        ? 1
        : 0;
}
/**
 * The one owner of a camera's operating mode. Each characteristic that expresses a field is its projection, and how the policy holds the field follows the
 * number of projections. With none, the field reads its default and a restore or a reset writes nothing: no value reaches a gate that no characteristic
 * could change. A restore on a camera with the capabilities block, which the policy knows by the global service's bind, holds a field only the block projects
 * instead, for `serialize` and for the field's first projection, which the bind seeds with it, and a reset drops it. With one, the policy reads the field
 * through it, and every write that reaches the characteristic, a direct assignment of its value included, reaches the gates that query the policy. With two
 * or more, the policy stores the field, seeded from the first projection when the second binds, and a write through any projection sets the stored value and
 * refreshes every other one; a direct assignment to one projection then reaches no gate, because no change event carries it to the others. The filter
 * below reads the value the write found, the stored one: after such an assignment, a write of the value the subscribers last heard tells no one, and a
 * write that leaves the stored value as it stands does not put a diverged projection back.
 *
 * A write stores the field in its projections and then tells of it, in one order: the field's subscribers, the derivations, the field-change hook, then the
 * state-change delegate. A change event that leaves the field's value as it stands writes nothing and tells no one, the value before it read from the
 * event for a field of one projection, whose characteristic reads the new value already, and from the stored value for a field of two or more. A
 * change event's write tells as soon as it stores. A restore and a reset store every field they write before they tell of any, and tell every value they
 * write, unchanged ones among them.
 * Each change they tell is read against the camera's whole restored or reset state, never one where a field they write still holds its earlier value,
 * and a field a listener writes to another value while they tell stands, told by that write's own change and not again by them. A characteristic's own
 * change event arrives as its field is stored, which means a write a listener of one makes while a restore or a reset still stores is a change event's write like
 * any other: it is told at once, against the fields stored so far, and a field later in the write order then takes the restore's or the reset's value and
 * is told again. The refresh writes each projection under a guard naming the field, and the change event it causes returns at the policy's own listener
 * rather than running the write again. A binding or an unbinding moves the field only when the source of its reading changes, and runs no subscriber, hook
 * or delegate.
 *
 * Beside the user's switches the policy answers whether the camera is in service: its accessory is published, which the camera controller reads from the
 * context its accessory hands it, and the plugin has not stated its source away, which the controller holds, the policy reading each through its option
 * at each query and storing neither. `streamingAllowed` and `recordingAllowed` keep the user's switches alone, and the library's own gates read each
 * together with the camera in service, through `streamingInService` and `recordingInService`, and a stream service's gate, {@link streamGate}, reads
 * streaming in service beside the service's own Streaming Enabled. A hub's clips read `recordingPublished`, recording allowed together with the accessory
 * published and nothing of the source. A source stated away leaves a clip in flight to finish. The controller calls {@link serviceChanged} at each
 * change of a cause, which recomputes every derivation.
 */
export class OperatingModePolicy {
    projections = new Map();
    stored = new Map();
    subscribers = new Map();
    streams = [];
    streamingEnabled = new Map();
    serviceDerivations = {
        statusActive: new Map(),
        streamOpen: new Map(),
    };
    cameraDerivations = new Map();
    published;
    sourceAway;
    fieldChanged;
    stateChangeDelegate;
    /**
     * The removal of every listener the policy adds to a characteristic or a service, run once at disposal.
     */
    listeners = new DisposableStack();
    /**
     * The capability block fields a restore wrote on a camera with the block while no characteristic projected them, each kept until its first projection
     * binds.
     */
    held = new Map();
    /**
     * The camera's `CameraOperatingMode` service, kept from the recording bind so the global service's bind can reach its optional characteristics.
     */
    cameraOperatingMode;
    /**
     * The camera's `CameraGlobalOperatingMode` service, while one projects the fields only it carries. Its bind also marks a camera with the capabilities
     * block, which `restore` and `serialize` read to tell such a camera from one without the block.
     */
    globalOperatingMode;
    /**
     * The field the refresh is writing. The change event each of its writes causes returns at the policy's listener.
     */
    refreshing;
    /**
     * A restored slice that defines a field no service of this camera projects, carried untouched so `serialize` writes it back until a factory reset.
     */
    carried;
    /**
     * @param options - The field-change hook and the readers of whether the camera's accessory is published, published by default, and whether its source
     * is away, not away by default.
     * @param options.fieldChanged - Called once for each change of a field, after its subscribers and before the state-change delegate, a restore and a
     * reset storing every field they write before the first call they make. Each call of theirs reads the camera's whole restored or reset state.
     * @param options.published - Whether the camera's accessory is published, read at each query of whether the camera is in service.
     * @param options.sourceAway - Whether the camera's source is stated away, read at each query of whether the camera is in service.
     */
    constructor({ fieldChanged, published = () => true, sourceAway = () => false } = {}) {
        this.fieldChanged = fieldChanged;
        this.published = published;
        this.sourceAway = sourceAway;
    }
    /**
     * Whether recording is active, as `CameraRecordingManagement`'s `Active` projects it.
     */
    get recordingActive() {
        return this.read('recordingActive');
    }
    /**
     * Whether recordings carry audio, as `CameraRecordingManagement`'s `RecordingAudioActive` projects it.
     */
    get recordingAudioActive() {
        return this.read('recordingAudioActive');
    }
    /**
     * Whether event snapshots are allowed, as `CameraOperatingMode`'s `EventSnapshotsActive` projects it.
     */
    get eventSnapshotsActive() {
        return this.read('eventSnapshotsActive');
    }
    /**
     * Whether the camera is on, as each `HomeKitCameraActive` projects it.
     */
    get homeKitCameraActive() {
        return this.read('homeKitCameraActive');
    }
    /**
     * Whether periodic snapshots are allowed, as `CameraOperatingMode`'s `PeriodicSnapshotsActive` projects it.
     */
    get periodicSnapshotsActive() {
        return this.read('periodicSnapshotsActive');
    }
    /**
     * Whether the camera streams at all, as `CameraGlobalOperatingMode`'s `StreamingEnabled` projects it.
     */
    get globalStreamingEnabled() {
        return this.read('globalStreamingEnabled');
    }
    /**
     * Whether the camera's status light is on, as each `CameraOperatingModeIndicator` projects it.
     */
    get operatingModeIndicator() {
        return this.read('operatingModeIndicator');
    }
    /**
     * Whether the camera is manually disabled, as each `ManuallyDisabled` projects it.
     */
    get manuallyDisabled() {
        return this.read('manuallyDisabled');
    }
    /**
     * Whether night vision is on, as each `NightVision` projects it.
     */
    get nightVision() {
        return this.read('nightVision');
    }
    /**
     * Whether another ecosystem is using the camera, as each `ThirdPartyCameraActive` projects it.
     */
    get thirdPartyCameraActive() {
        return this.read('thirdPartyCameraActive');
    }
    /**
     * Whether motion detection is on, as the motion sensor's `MotionEnabled` projects it.
     */
    get motionEnabled() {
        return this.read('motionEnabled');
    }
    /**
     * Whether a legacy stream's `Active` is on.
     * @param index - The stream's index.
     * @returns The stream's `Active`.
     */
    streamActive(index) {
        return !!this.streams[index].value;
    }
    /**
     * The legacy streaming rule: a stream is disabled while its `Active`, the camera or streaming as a whole is off, or while the camera is manually disabled.
     * @param index - The stream's index.
     * @returns Whether the stream refuses to stream.
     */
    legacyStreamingDisabled(index) {
        return !this.streamActive(index) || !this.homeKitCameraActive || !this.globalStreamingEnabled || this.manuallyDisabled;
    }
    /**
     * Whether the camera lets any stream run: it is on, streaming as a whole is on, and it is not manually disabled.
     * @returns Whether streaming is allowed.
     */
    streamingAllowed() {
        return this.homeKitCameraActive && this.globalStreamingEnabled && !this.manuallyDisabled;
    }
    /**
     * Whether the camera lets a recording run: recording is active, the camera is on, and it is not manually disabled.
     * @returns Whether recording is allowed.
     */
    recordingAllowed() {
        return this.recordingActive && this.homeKitCameraActive && !this.manuallyDisabled;
    }
    /**
     * Whether the camera is in service: its accessory is published and its source is not stated away.
     * @returns Whether the camera is in service.
     */
    inService() {
        return this.published() && !this.sourceAway();
    }
    /**
     * Whether the library's own streams may run: streaming is allowed and the camera is in service.
     * @returns Whether streaming is allowed and the camera is in service.
     */
    streamingInService() {
        return this.streamingAllowed() && this.inService();
    }
    /**
     * Whether the library's own recordings may run: recording is allowed and the camera is in service.
     * @returns Whether recording is allowed and the camera is in service.
     */
    recordingInService() {
        return this.recordingAllowed() && this.inService();
    }
    /**
     * Whether a hub's clips may run: recording is allowed and the camera's accessory is published, whatever the plugin states of the camera's source. A
     * clip a hub uploads finishes with what its recording served while the source is away, and the user's switches and an unpublish still end it.
     * @returns Whether recording is allowed and the accessory is published.
     */
    recordingPublished() {
        return this.recordingAllowed() && this.published();
    }
    /**
     * A stream service's Status Active: its gate is not switched off, which means it follows the user's switches and the service's own Streaming Enabled alone and
     * stays on while the camera is out of service.
     * @param serviceKey - The stream service's key in the camera's service map.
     * @returns Whether the user's switches and the service's Streaming Enabled allow the service to stream.
     */
    statusActive(serviceKey) {
        return this.streamGate(serviceKey) !== 'switched off';
    }
    /**
     * Whether a stream service may start or hold a stream: its gate is open, the user's switches and its own Streaming Enabled allowing it and the camera in
     * service.
     * @param serviceKey - The stream service's key in the camera's service map.
     * @returns Whether the service may start or hold a stream.
     */
    streamOpen(serviceKey) {
        return this.streamGate(serviceKey) === 'open';
    }
    /**
     * A stream service's gate: `switched off` while streaming is not allowed or the service's own `StreamingEnabled` is off, `out of service` while the
     * user's switches allow it and the camera is out of service, and `open` otherwise. A service's Status Active reads it not switched off, a service starts
     * or holds a stream where it reads open, and a Setup Endpoints or a Solicit Offer write fails with the communication failure where it reads out of
     * service, a WebRTC service's Solicit Offer answering Privacy Mode Active where it reads switched off.
     * @param serviceKey - The stream service's key in the camera's service map.
     * @returns The service's gate.
     */
    streamGate(serviceKey) {
        const streamingEnabled = this.streamingEnabled.get(serviceKey);
        if (!this.streamingAllowed() || ((streamingEnabled !== undefined) && !streamingEnabled.characteristic.value)) {
            return 'switched off';
        }
        return this.inService()
            ? 'open'
            : 'out of service';
    }
    /**
     * Recomputes every derivation after a cause of whether the camera is in service changed, telling each listener of a derivation that moved.
     */
    serviceChanged() {
        this.recomputeDerivations();
    }
    /**
     * Binds each field the recording services project to its characteristic and marks the admin-only ones.
     * @param recordingManagement - The camera's `CameraRecordingManagement` service.
     * @param operatingMode - The camera's `CameraOperatingMode` service.
     */
    bindRecording(recordingManagement, operatingMode) {
        this.cameraOperatingMode = operatingMode;
        this.bind('recordingActive', recordingManagement.getCharacteristic(Characteristic.Active), recordingManagement);
        this.bind('recordingAudioActive', recordingManagement.getCharacteristic(Characteristic.RecordingAudioActive), recordingManagement);
        this.bind('homeKitCameraActive', operatingMode.getCharacteristic(Characteristic.HomeKitCameraActive), operatingMode);
        this.bind('eventSnapshotsActive', operatingMode.getCharacteristic(Characteristic.EventSnapshotsActive), operatingMode);
        this.bind('periodicSnapshotsActive', operatingMode.getCharacteristic(Characteristic.PeriodicSnapshotsActive), operatingMode);
    }
    /**
     * Binds the fields `CameraGlobalOperatingMode` projects, then the optional characteristics of a recording camera's `CameraOperatingMode`, which only a
     * camera with the global service projects, and follows each of the services' configuration changes. A field characteristic a plugin adds later is
     * bound and one it removes is dropped.
     * @param service - The camera's `CameraGlobalOperatingMode` service.
     */
    bindGlobalOperatingMode(service) {
        this.globalOperatingMode = service;
        this.bind('homeKitCameraActive', service.getCharacteristic(Characteristic.HomeKitCameraActive), service);
        this.bind('globalStreamingEnabled', service.getCharacteristic(Characteristic.StreamingEnabled), service);
        this.bind('operatingModeIndicator', service.getCharacteristic(Characteristic.CameraOperatingModeIndicator), service);
        this.follow(service, globalOperatingModeFields);
        if (this.cameraOperatingMode) {
            this.follow(this.cameraOperatingMode, cameraOperatingModeFields);
        }
    }
    /**
     * Binds `CameraCapabilities`' `ManuallyDisabled` while the service carries it and follows the service's configuration changes, as the global service's
     * bind does.
     * @param service - The camera's `CameraCapabilities` service.
     */
    bindCameraCapabilities(service) {
        this.follow(service, cameraCapabilitiesFields);
    }
    /**
     * Binds the motion sensor's `MotionEnabled`, adding it when the service lacks it, and follows the service's configuration changes, as the global service's
     * bind does. Only a camera with the capabilities block calls it.
     * @param service - The camera's `MotionSensor` service.
     */
    bindMotionSensor(service) {
        const added = !service.testCharacteristic(Characteristic.MotionEnabled);
        const characteristic = service.getCharacteristic(Characteristic.MotionEnabled);
        // A new boolean characteristic reads false, and the first projection becomes the field's source, which is why one this bind adds takes the field's reading first.
        // A value a restore held reaches it at the bind.
        if (added) {
            guardedUpdate(characteristic, this.read('motionEnabled'));
        }
        this.follow(service, motionSensorFields);
    }
    /**
     * Binds a stream service's `StreamingEnabled`, which {@link streamGate} reads for the service's key. A change of it recomputes that key's derivations
     * alone, whether it may stream and then its Status Active, because the stream service that owns it saves it in its own slice. Binding the key to another
     * characteristic removes the policy's listener from the earlier one at once, and a write to that one tells the key's derivations nothing.
     * @param serviceKey - The stream service's key in the camera's service map.
     * @param characteristic - The service's `StreamingEnabled`.
     */
    bindStreamingEnabled(serviceKey, characteristic) {
        const previous = this.streamingEnabled.get(serviceKey);
        if (previous?.characteristic === characteristic) {
            return;
        }
        previous?.registration[Symbol.dispose]();
        const registration = this.listeners.use(onCharacteristic(characteristic, CharacteristicEventTypes.CHANGE, () => this.notifyService(serviceKey)));
        this.streamingEnabled.set(serviceKey, { characteristic, registration });
        this.notifyService(serviceKey);
    }
    /**
     * Binds a legacy stream's `Active`, which {@link streamActive} and {@link legacyStreamingDisabled} read for the stream's index.
     * @param index - The stream's index.
     * @param service - The stream's `CameraRTPStreamManagement` service.
     */
    bindStream(index, service) {
        this.streams[index] = service.getCharacteristic(Characteristic.Active);
    }
    /**
     * Registers a side effect of a field, run once for each write that moves the field and for every value a restore and a factory reset write, before the
     * state-change delegate. A write that leaves the field as it stands runs none.
     * @param field - The field.
     * @param subscriber - The side effect, given the field's new value.
     */
    subscribe(field, subscriber) {
        const subscribers = this.subscribers.get(field);
        if (subscribers) {
            subscribers.push(subscriber);
        }
        else {
            this.subscribers.set(field, [subscriber]);
        }
    }
    subscribeDerivation(derivation, listener, serviceKey = '') {
        if ((derivation !== 'statusActive') && (derivation !== 'streamOpen')) {
            let camera = this.cameraDerivations.get(derivation);
            if (!camera) {
                camera = this.derivation(() => this[derivation]());
                this.cameraDerivations.set(derivation, camera);
            }
            camera.listeners.push(listener);
            return;
        }
        const keyed = this.serviceDerivations[derivation];
        let service = keyed.get(serviceKey);
        if (!service) {
            service = this.derivation(() => this[derivation](serviceKey));
            keyed.set(serviceKey, service);
        }
        service.listeners.push(listener);
    }
    /**
     * Restores a persisted operating mode, writing each field the slice defines and leaving a field it lacks as the policy holds it. Every field it writes is
     * stored before any is told: a subscriber, a derivation listener and the field-change hook each read the whole restored state at every change it
     * tells, and a derivation it moves is told once, a write made from a characteristic's own change event while it stores apart, as the class comment
     * states. On a camera without the capabilities block, which the policy knows by the absence of the global service's bind, a slice that defines a field
     * only the block projects is carried for {@link serialize}. On a camera with the block, such a field none of the camera's characteristics projects is
     * held for {@link serialize} and for its first projection, which the bind seeds with it, and reaches no gate meanwhile.
     * @param state - The persisted operating mode.
     */
    restore(state) {
        if (!this.globalOperatingMode) {
            this.carried = CAPABILITY_BLOCK_FIELDS.some(field => state[field] !== undefined)
                ? this.carry(state)
                : undefined;
        }
        const writes = [];
        for (const field of WRITE_ORDER) {
            const value = state[field];
            if (value === undefined) {
                continue;
            }
            if (this.globalOperatingMode && (this.projections.get(field) ?? []).length === 0 && CAPABILITY_BLOCK_FIELDS.includes(field)) {
                this.held.set(field, value);
            }
            else {
                writes.push({ field, value });
            }
        }
        this.writeAll(writes, 'restore');
    }
    /**
     * Gives every field its default and drops a carried slice and every held field, as a factory reset does. Every default is stored before any field is
     * told, as at a restore, and each change reads the whole reset state.
     */
    reset() {
        this.carried = undefined;
        this.held.clear();
        this.writeAll(WRITE_ORDER.map(field => ({ field, value: DEFAULTS[field] })), 'reset');
    }
    /**
     * The operating mode to persist: the fields while a characteristic projects any, a held field at the value a restore held for it, each field only a camera
     * with the capabilities block projects taken from a carried slice on a camera without the block, and otherwise the carried slice.
     * @returns The operating mode, or `undefined` when no characteristic projects it and no slice is carried.
     */
    serialize() {
        if (!this.projected()) {
            return this.carried && { ...this.carried };
        }
        const state = {
            recordingActive: this.recordingActive,
            recordingAudioActive: this.recordingAudioActive,
            eventSnapshotsActive: this.eventSnapshotsActive,
            homeKitCameraActive: this.homeKitCameraActive,
            periodicSnapshotsActive: this.periodicSnapshotsActive,
        };
        for (const field of CAPABILITY_BLOCK_FIELDS) {
            const value = this.globalOperatingMode
                ? this.held.get(field) ?? this.read(field)
                : this.carried?.[field];
            if (value !== undefined) {
                state[field] = value;
            }
        }
        return state;
    }
    /**
     * Sets the delegate each change of a field calls after the field's side effects, which is how the camera's state is saved.
     * @param delegate - The delegate, or `undefined` to call none.
     */
    setupStateChangeDelegate(delegate) {
        this.stateChangeDelegate = delegate;
    }
    /**
     * Removes every listener the policy added and drops every subscriber, every derivation listener, the field-change hook and the state-change delegate.
     * No change reaches anyone afterward. It keeps answering reads through the characteristics it bound, because a stream a removed camera held still
     * queries it. Safe to call more than once.
     */
    [Symbol.dispose]() {
        this.listeners.dispose();
        this.subscribers.clear();
        this.cameraDerivations.clear();
        for (const name of SERVICE_DERIVATIONS) {
            this.serviceDerivations[name].clear();
        }
        this.fieldChanged = undefined;
        this.stateChangeDelegate = undefined;
    }
    projected() {
        for (const projections of this.projections.values()) {
            if (projections.length > 0) {
                return true;
            }
        }
        return false;
    }
    read(field) {
        const projections = this.projections.get(field) ?? [];
        switch (projections.length) {
            case 0:
                return DEFAULTS[field];
            case 1:
                return !!projections[0].characteristic.value;
            default:
                return this.stored.get(field) ?? DEFAULTS[field];
        }
    }
    // A change event's path, which tells of the field as soon as it stores it. The event names its origin, which the store skips, since it holds the value
    // already.
    write(field, value, reason, origin) {
        if (this.store(field, value, origin)) {
            this.tell(field, value, reason);
        }
    }
    // A restore's and a reset's path. It stores every write and then tells of each stored field in the order it was handed: each change it tells is read
    // against the camera's whole restored or reset state. A field that reads another value than the one stored here was written by a listener since, and
    // that write told of it already, which is why the field is skipped.
    writeAll(writes, reason) {
        const stored = [];
        for (const write of writes) {
            if (this.store(write.field, write.value)) {
                stored.push(write);
            }
        }
        for (const { field, value } of stored) {
            if (this.read(field) === value) {
                this.tell(field, value, reason);
            }
        }
    }
    // Writes the value to the field's projections, every one but a change event's origin, and answers whether any characteristic projects the field, since
    // a field none projects reads its default and has nothing to tell.
    store(field, value, origin) {
        const projections = this.projections.get(field) ?? [];
        if (projections.length === 0) {
            return false;
        }
        if (projections.length > 1) {
            this.stored.set(field, value);
            this.refresh(field, value, projections.filter(projection => projection.characteristic !== origin));
        }
        else if (!origin) {
            this.refresh(field, value, projections);
        }
        return true;
    }
    // Tells of a stored field in one order: its subscribers, the derivations, the field-change hook, then the state-change delegate.
    tell(field, value, reason) {
        for (const subscriber of this.subscribers.get(field) ?? []) {
            subscriber(value);
        }
        this.recomputeDerivations();
        this.fieldChanged?.({ field, value, reason });
        this.stateChangeDelegate?.();
    }
    // Writes the value to each projection under the guard, put back afterward: the change event each write causes returns at the listener.
    refresh(field, value, projections) {
        const previous = this.refreshing;
        this.refreshing = field;
        for (const { characteristic } of projections) {
            guardedUpdate(characteristic, projectedValue(characteristic, value));
        }
        this.refreshing = previous;
    }
    // Refreshes only the projections that read a value other than the field's, as a bind or an unbind does, and one that agrees fires no change event.
    align(field, value, projections) {
        this.refresh(field, value, projections.filter(projection => !!projection.characteristic.value !== value));
    }
    bind(field, characteristic, service) {
        let projections = this.projections.get(field);
        if (!projections) {
            projections = [];
            this.projections.set(field, projections);
        }
        if (projections.some(projection => projection.characteristic === characteristic)) {
            return;
        }
        projections.push({ characteristic, service });
        // A change that leaves the field as it stands writes nothing. The value before it is the event's own for a field of one projection, whose
        // characteristic reads the new value already, and the stored value for a field of two or more, since a direct assignment to one projection leaves its
        // old value reading what the field does not hold.
        const listener = (change) => {
            const value = !!change.newValue;
            const before = (projections.length > 1)
                ? this.read(field)
                : !!change.oldValue;
            if ((this.refreshing !== field) && (before !== value)) {
                this.write(field, value, changeReason(change.reason), characteristic);
            }
        };
        this.listeners.use(onCharacteristic(characteristic, CharacteristicEventTypes.CHANGE, listener));
        // The first projection becomes the field's source, taking under the refresh guard a value a restore held for it, and the seed runs no write. The second
        // seeds the stored value from the first, and a later one takes the stored value.
        if (projections.length === 1) {
            const held = this.held.get(field);
            if (held !== undefined) {
                this.held.delete(field);
                this.refresh(field, held, projections);
            }
            this.recomputeDerivations();
        }
        else {
            if (projections.length === 2) {
                this.stored.set(field, !!projections[0].characteristic.value);
            }
            this.align(field, this.stored.get(field) ?? DEFAULTS[field], [projections[projections.length - 1]]);
        }
        // The mark of a field the definitions leave unmarked lands after the bind, and the configuration change its setProps emits finds the characteristic
        // already held.
        if (ADMIN_ONLY_FIELDS.has(field)) {
            characteristic.setProps({
                adminOnlyAccess: [Access.WRITE],
            });
        }
    }
    // The listeners a removed characteristic carried went with it, and dropping it leaves only the field's source to settle.
    unbind(field, projection) {
        const projections = this.projections.get(field) ?? [];
        projections.splice(projections.indexOf(projection), 1);
        if (projections.length === 0) {
            this.recomputeDerivations();
        }
        else if (projections.length === 1) {
            const value = this.stored.get(field) ?? DEFAULTS[field];
            this.stored.delete(field);
            this.align(field, value, projections);
        }
    }
    // Runs one pass over the service at once and another at each of its configuration changes. A pass that finds the projections unchanged does nothing: a
    // change that adds or removes no field characteristic, the setProps of the recording's Active mark among them, costs nothing.
    follow(service, fields) {
        this.reconcile(service, fields());
        const listener = () => this.reconcile(service, fields());
        service.on(ServiceEventTypes.SERVICE_CONFIGURATION_CHANGE, listener);
        this.listeners.defer(() => service.removeListener(ServiceEventTypes.SERVICE_CONFIGURATION_CHANGE, listener));
    }
    // Drops each projection whose characteristic the service has removed, then binds each field characteristic it carries that the policy does not hold,
    // telling them apart by identity, which is why a characteristic a plugin replaces is dropped and its replacement bound.
    reconcile(service, fields) {
        for (const [field] of fields) {
            const dropped = (this.projections.get(field) ?? [])
                .filter(projection => projection.service === service && !service.characteristics.includes(projection.characteristic));
            for (const projection of dropped) {
                this.unbind(field, projection);
            }
        }
        for (const [field, type] of fields) {
            const characteristic = service.characteristics.find(candidate => candidate.UUID === type.UUID);
            if (characteristic) {
                this.bind(field, characteristic, service);
            }
        }
    }
    derivation(compute) {
        return {
            compute,
            listeners: [],
            last: compute(),
        };
    }
    // The camera's own derivations first, then every key's derivations of each kind in turn: every key's streamOpen listeners hear before any key's
    // statusActive listeners.
    recomputeDerivations() {
        for (const name of CAMERA_DERIVATIONS) {
            this.notify(this.cameraDerivations.get(name));
        }
        for (const name of SERVICE_DERIVATIONS) {
            for (const derivation of this.serviceDerivations[name].values()) {
                this.notify(derivation);
            }
        }
    }
    // One key's derivations, at a change of the service's own Streaming Enabled, which moves nothing of any other key.
    notifyService(serviceKey) {
        for (const name of SERVICE_DERIVATIONS) {
            this.notify(this.serviceDerivations[name].get(serviceKey));
        }
    }
    notify(derivation) {
        if (!derivation) {
            return;
        }
        const value = derivation.compute();
        if (value === derivation.last) {
            return;
        }
        derivation.last = value;
        for (const listener of derivation.listeners) {
            listener(value);
        }
    }
    // A carried slice keeps every field the restored slice defines and fills a persisted field it lacks with the policy's reading. The slice serialize
    // writes back is whole.
    carry(state) {
        const carried = {
            recordingActive: state.recordingActive ?? this.recordingActive,
            recordingAudioActive: state.recordingAudioActive ?? this.recordingAudioActive,
            eventSnapshotsActive: state.eventSnapshotsActive ?? this.eventSnapshotsActive,
            homeKitCameraActive: state.homeKitCameraActive ?? this.homeKitCameraActive,
            periodicSnapshotsActive: state.periodicSnapshotsActive ?? this.periodicSnapshotsActive,
        };
        for (const field of CAPABILITY_BLOCK_FIELDS) {
            const value = state[field];
            if (value !== undefined) {
                carried[field] = value;
            }
        }
        return carried;
    }
}
//# sourceMappingURL=OperatingModePolicy.js.map