/**
 * The prefix of every service-map key the camera capabilities block owns. A restore finds each one by the prefix and deletes every one the configured
 * camera does not claim.
 */
export const CAPABILITY_KEY_PREFIX = 'cameraCapabilities:';
/**
 * The key a video sensor's service for one capability carries in the camera's service map and in the policy.
 * @param capability - The capability's name in the key.
 * @param sensorUUID - The video sensor's UUID.
 * @returns The capability prefix, the capability's name and a colon, then the UUID in lowercase.
 */
export function sensorServiceKey(capability, sensorUUID) {
    return `${CAPABILITY_KEY_PREFIX}${capability}:${sensorUUID.toLowerCase()}`;
}
/**
 * Reconciles every video sensor's service for one capability in a restored service map, in the order given: a sensor's saved service under its key is
 * adopted, and a sensor without one gets a new service, inserted. The key of a sensor missing from the camera's inventory is left to the capability key sweep.
 * @param serviceMap - The camera's service map, changed in place.
 * @param sensors - Each video sensor's options, in the camera's order.
 * @param keyOf - Answers the key of a sensor's service from its options.
 * @param create - Builds a sensor's management over its saved service, or over a new one when it is given none, and answers the service it adopted or built.
 * @returns Whether the map changed.
 */
export function reconcileSensorServices(serviceMap, sensors, keyOf, create) {
    let modified = false;
    for (const options of sensors) {
        const key = keyOf(options);
        const saved = serviceMap[key];
        if (saved) {
            create(options, saved);
        }
        else {
            serviceMap[key] = create(options);
            modified = true;
        }
    }
    return modified;
}
//# sourceMappingURL=capabilityKeys.js.map