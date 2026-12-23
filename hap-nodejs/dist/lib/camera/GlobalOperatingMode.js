import { Characteristic } from '../Characteristic.js';
import { Service } from '../Service.js';
import { CAPABILITY_KEY_PREFIX } from './capabilityKeys.js';
/**
 * The Camera Global Operating Mode service, which projects the operating-mode policy's camera-wide fields. It holds no state of its own: every value the
 * service shows is a field of the policy, which binds the service's characteristics and marks the admin-only ones.
 */
export class GlobalOperatingMode {
    /**
     * The key the service carries in the camera's service map.
     */
    static SERVICE_KEY = `${CAPABILITY_KEY_PREFIX}globalOperatingMode`;
    /**
     * The camera's `CameraGlobalOperatingMode` service.
     */
    service;
    /**
     * Adopts the saved service, or builds one whose characteristics read the policy's values, and binds it to the policy.
     * @param policy - The camera's operating-mode policy.
     * @param service - The saved service, when the camera restores one.
     */
    constructor(policy, service) {
        this.service = service ?? GlobalOperatingMode.constructService(policy);
        policy.bindGlobalOperatingMode(this.service);
    }
    /**
     * Reconciles the surface in a restored service map, adopting its saved service or creating and inserting one. A camera without the camera capabilities
     * block reconciles no surface, and the capability key sweep deletes a saved one.
     * @param serviceMap - The camera's service map, changed in place.
     * @param create - Builds the surface over the saved service, or over a new one when it is given none.
     * @returns Whether the map changed.
     */
    static reconcile(serviceMap, create) {
        const saved = serviceMap[GlobalOperatingMode.SERVICE_KEY];
        const surface = create(saved);
        if (saved) {
            return false;
        }
        serviceMap[GlobalOperatingMode.SERVICE_KEY] = surface.service;
        return true;
    }
    // A fresh characteristic reads its format's default, the camera off and streaming disabled among them, which is why each starts at the field the policy holds.
    static constructService(policy) {
        const service = new Service.CameraGlobalOperatingMode('', '');
        service.setCharacteristic(Characteristic.HomeKitCameraActive, policy.homeKitCameraActive);
        service.setCharacteristic(Characteristic.StreamingEnabled, policy.globalStreamingEnabled);
        service.setCharacteristic(Characteristic.CameraOperatingModeIndicator, policy.operatingModeIndicator);
        return service;
    }
}
//# sourceMappingURL=GlobalOperatingMode.js.map