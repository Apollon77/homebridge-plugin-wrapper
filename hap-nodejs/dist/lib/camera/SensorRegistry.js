import { Characteristic } from '../Characteristic.js';
import { Service } from '../Service.js';
import { CAMERA_CAPABILITIES_DATA_VERSION, CAMERA_SPECIFICATION_VERSION, CameraSensorType, encodeCameraCapabilities, encodeSensorConfiguration, } from './capabilities/cameraSensors.js';
import { CAPABILITY_KEY_PREFIX } from './capabilityKeys.js';
import { validateSensorUUIDs } from './StreamingOptions.js';
/**
 * The video sensors a plugin supplies, validated when the camera controller is constructed, and the Camera Capabilities value that advertises them.
 */
export class SensorRegistry {
    /**
     * The key the Camera Capabilities service carries in the camera's service map.
     */
    static SERVICE_KEY = `${CAPABILITY_KEY_PREFIX}cameraCapabilities`;
    /**
     * The Camera Capabilities value that lists no video sensors, which a camera without the camera capabilities block states on the service it keeps until
     * its accessory removes it.
     */
    static NO_SENSORS = encodeCameraCapabilities({
        version: CAMERA_CAPABILITIES_DATA_VERSION,
        cameraSensors: [],
    });
    /**
     * The sensor UUIDs, in lowercase, in the registry's order: every sensor labelled Primary first and the rest after, each group in the plugin's order. A
     * controller on iOS 27.3 shows every sensor and lets the viewer change between them, and a hub's snapshot that names no sensor is answered from the
     * first, which is the Primary sensor whatever order the plugin lists its sensors in.
     */
    sensorUUIDs;
    /**
     * The Camera Capabilities value, encoded once from the validated configurations and listing them in the registry's order.
     */
    capabilities;
    /**
     * Each sensor's dimensions, a copy taken at construction and keyed by the sensor's UUID in lowercase.
     */
    dimensions = new Map();
    /**
     * Validates each sensor and encodes its Sensor Configuration in the plugin's order, then puts every sensor labelled Primary first and the rest after, each
     * group in the plugin's order, because a hub's snapshot that names no sensor is answered from the first; the UUIDs and the Camera Capabilities value take that
     * order.
     * It throws a `TypeError` for the first UUID fault in the plugin's order, a sensor UUID that is not a UUID or one that sensors share, through
     * {@link validateSensorUUIDs}, and then for the first configuration in that order Camera Capabilities cannot encode. A UUID fault at a later index
     * comes before an encode fault at an earlier one, and an index the error names is the sensor's index in the plugin's list.
     * @param sensors - Each video sensor's configuration.
     */
    constructor(sensors) {
        const validated = [];
        validateSensorUUIDs(sensors.map(sensor => sensor.sensorUUID));
        for (const sensor of sensors) {
            const sensorUUID = sensor.sensorUUID.toLowerCase();
            try {
                encodeSensorConfiguration(sensor);
            }
            catch (error) {
                throw new TypeError(`The video sensor "${sensorUUID}" has a configuration that Camera Capabilities cannot encode.`, { cause: error });
            }
            validated.push({ sensor, sensorUUID });
            this.dimensions.set(sensorUUID, { width: sensor.sensorDimensions.width, height: sensor.sensorDimensions.height });
        }
        // A stable partition rather than a sort: the Primary label alone moves a sensor and the plugin's order stands within each group.
        const ordered = [
            ...validated.filter(({ sensor }) => sensor.sensorType === CameraSensorType.PRIMARY),
            ...validated.filter(({ sensor }) => sensor.sensorType !== CameraSensorType.PRIMARY),
        ];
        this.sensorUUIDs = ordered.map(({ sensorUUID }) => sensorUUID);
        this.capabilities = encodeCameraCapabilities({
            version: CAMERA_CAPABILITIES_DATA_VERSION,
            cameraSensors: ordered.map(({ sensor }) => sensor),
        });
    }
    /**
     * Advertises the sensors on the Camera Capabilities service, writing its version and value each time. An adopted service's cached values never stand.
     * @param service - The saved service, when the camera restores one.
     * @returns The service, the saved one or a new one.
     */
    advertise(service = new Service.CameraCapabilities('', '')) {
        return SensorRegistry.write(service, this.capabilities);
    }
    /**
     * Reconciles the advertisement in a restored service map: the saved Camera Capabilities service is adopted, its cached version and value overwritten, or a
     * new one is created and inserted, and the advertised service is handed to the camera to bind to its operating-mode policy.
     * @param serviceMap - The camera's service map, changed in place.
     * @param bind - Binds the advertised service to the camera's operating-mode policy.
     * @returns Whether the map changed.
     */
    reconcile(serviceMap, bind) {
        const saved = serviceMap[SensorRegistry.SERVICE_KEY];
        const service = this.advertise(saved);
        bind(service);
        if (saved) {
            return false;
        }
        serviceMap[SensorRegistry.SERVICE_KEY] = service;
        return true;
    }
    /**
     * Reconciles a restored service map for a camera without the camera capabilities block. A Camera Capabilities service a run with the block saved is
     * kept and states that the camera has no video sensors, until the camera's accessory removes it once a paired controller has read it. In testing on iOS
     * 27.3, Apple's devices went on holding the video sensors a camera had stated and refused each view, because no legacy stream service carries a sensor:
     * a hub let go of those sensors once the service listed none, and the other devices once the service was then gone. A Manually Disabled a plugin added
     * leaves the service, since a camera without the block binds nothing on it to its operating-mode policy. A map without the service is left alone, and the
     * reconcile builds none.
     * @param serviceMap - The camera's service map.
     * @returns Whether the map changed, which it never does: the saved service keeps its key, and none is added.
     */
    static reconcileWithoutSensors(serviceMap) {
        const saved = serviceMap[SensorRegistry.SERVICE_KEY];
        if (saved) {
            SensorRegistry.write(saved, SensorRegistry.NO_SENSORS);
            const manuallyDisabled = saved.characteristics.find(candidate => candidate.UUID === Characteristic.ManuallyDisabled.UUID);
            if (manuallyDisabled) {
                saved.removeCharacteristic(manuallyDisabled);
            }
        }
        return false;
    }
    /**
     * Builds the Camera Capabilities service that lists no video sensors, at the specification version and on the definition's characteristics alone, which
     * the accessory of a camera without the camera capabilities block gives the camera where the accessory's last run served the service and its map holds
     * none, as at a start that builds the accessory anew.
     * @returns The service.
     */
    static buildWithoutSensors() {
        return SensorRegistry.write(new Service.CameraCapabilities('', ''), SensorRegistry.NO_SENSORS);
    }
    // The one writer of the specification version and a Camera Capabilities value, which an advertised service and a kept one each take.
    static write(service, capabilities) {
        service.setCharacteristic(Characteristic.Version, CAMERA_SPECIFICATION_VERSION);
        service.setCharacteristic(Characteristic.CameraCapabilitiesData, capabilities);
        return service;
    }
    /**
     * A sensor's dimensions as the plugin supplied them at construction. A later change to the plugin's configuration reaches no lookup.
     * @param sensorUUID - The sensor's UUID, in either case.
     * @returns The sensor's width and height, or `undefined` for a UUID the registry lacks.
     */
    sensorDimensions(sensorUUID) {
        return this.dimensions.get(sensorUUID.toLowerCase());
    }
}
//# sourceMappingURL=SensorRegistry.js.map