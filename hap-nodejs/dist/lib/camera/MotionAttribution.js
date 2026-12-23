import { Characteristic } from '../Characteristic.js';
import { guardedUpdate } from '../util/guardedUpdate.js';
import { admitsValue } from '../util/valueGuard.js';
import { encodeContributingSensors } from './capabilities/cameraSensors.js';
/**
 * The owner of a camera's motion sensor's Contributing Sensors, whether the camera controller built the sensor or the plugin supplied it. The list names the
 * video sensors that contribute to the motion currently detected. It follows Motion Detected: motion a plugin raises by writing Motion Detected without
 * naming sensors belongs to every video sensor, and motion at rest lists none. A report writes the list before Motion Detected, and the camera controller
 * hands the attribution each edge of Motion Detected from its one listener, registered ahead of the service's own: a direct write's list is written
 * before the service forwards the motion change too, and a hub that reads the list on the motion notification finds it. A sensor whose Contributing Sensors
 * a plugin removes gets no list, because the attribution writes only the characteristic it took at its construction.
 */
export class MotionAttribution {
    motionDetected;
    contributingSensors;
    /**
     * The camera's reporter, through which a value of a report the attribution cannot place is a refused value of the camera's.
     */
    reporter;
    /**
     * The video sensors' UUIDs in the registry's order, in lowercase.
     */
    sensorUUIDs;
    /**
     * Set while a report writes Motion Detected. The edge the write causes leaves the list the report wrote.
     */
    reporting = false;
    /**
     * Adds Contributing Sensors when the sensor lacks it and writes it from the sensor's current Motion Detected, which means a cached list is corrected.
     * @param motionSensor - The camera's motion sensor.
     * @param sensorUUIDs - The video sensors' UUIDs in the registry's order, in lowercase.
     * @param reporter - The camera's reporter.
     */
    constructor(motionSensor, sensorUUIDs, reporter) {
        this.sensorUUIDs = sensorUUIDs;
        this.reporter = reporter;
        this.motionDetected = motionSensor.getCharacteristic(Characteristic.MotionDetected);
        this.contributingSensors = motionSensor.getCharacteristic(Characteristic.ContributingSensors);
        this.write(this.motionDetected.value
            ? sensorUUIDs
            : []);
    }
    /**
     * Raises or clears motion and names the video sensors that saw it, writing Contributing Sensors and then Motion Detected when it moves. Detected motion
     * lists each named sensor the camera has once, in the registry's order, whatever the case of its UUID, and a report that names none it has lists every
     * sensor. An entry that names no sensor of the camera, or that is no string, is left out with one value-refused problem, and a value that is no list
     * names none. Cleared motion lists none and reads no names. Motion the guard of Motion Detected does not store, motion while Motion Enabled reads off,
     * is asked of that guard first, and its report writes no characteristic, reads no names and raises no problem.
     * @param detected - Whether motion is detected.
     * @param sensorUUIDs - The video sensors that saw the motion.
     */
    report(detected, sensorUUIDs) {
        if (!admitsValue(this.motionDetected, detected)) {
            return;
        }
        this.write(detected
            ? this.attributed(sensorUUIDs)
            : []);
        if (!!this.motionDetected.value === detected) {
            return;
        }
        this.reporting = true;
        guardedUpdate(this.motionDetected, detected);
        this.reporting = false;
    }
    /**
     * Takes an edge of Motion Detected, which the camera controller hands it only when the value moves. A write that leaves it as it stands keeps a list
     * a report named. A direct write of Motion Detected attributes the motion to every video sensor, and an edge a report causes leaves the list the report
     * wrote.
     * @param detected - Whether motion is detected.
     */
    motionChanged(detected) {
        if (this.reporting) {
            return;
        }
        this.write(detected
            ? this.sensorUUIDs
            : []);
    }
    // The named sensors the camera has, in the registry's order. A plugin's runtime value takes the report-and-coerce path rather than a throw: an entry
    // the camera cannot place is left out with a value-refused problem and a value that is no list names none.
    attributed(named) {
        if (named === undefined) {
            return this.sensorUUIDs;
        }
        if (!Array.isArray(named)) {
            this.refused(`A motion report named its video sensors with ${String(named)}, which is no list. The motion belongs to every video sensor.`);
            return this.sensorUUIDs;
        }
        const known = new Set();
        for (const entry of named) {
            if (typeof entry !== 'string') {
                this.refused(`A motion report named the video sensor ${String(entry)}, which is no sensor UUID, and the report leaves it out.`);
                continue;
            }
            const sensorUUID = entry.toLowerCase();
            if (!this.sensorUUIDs.includes(sensorUUID)) {
                this.refused(`A motion report named the video sensor "${entry}", which the camera does not have, and the report leaves it out.`);
                continue;
            }
            known.add(sensorUUID);
        }
        return known.size === 0
            ? this.sensorUUIDs
            : this.sensorUUIDs.filter(sensorUUID => known.has(sensorUUID));
    }
    // Reports a value of a motion report the attribution cannot place as a refused value of the camera's, at the level the console warns at.
    refused(sentence) {
        this.reporter.problem({ kind: 'value-refused', level: 'warning', sentence });
    }
    write(sensorUUIDs) {
        const sensorList = sensorUUIDs.map(sensorUUID => ({ sensorUUID }));
        guardedUpdate(this.contributingSensors, encodeContributingSensors({ sensorList }));
    }
}
//# sourceMappingURL=MotionAttribution.js.map