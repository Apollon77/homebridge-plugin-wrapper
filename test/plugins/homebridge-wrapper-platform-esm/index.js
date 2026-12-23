import hap, { Characteristic, Service } from '@homebridge/hap-nodejs';

/** Accessory plugin for the tests that is an ES module and imports HAP-NodeJS itself */
class WrapperTestEsmAccessory {
    constructor(log, config, api) {
        this.sensor = new Service.ContactSensor(config.name);
        this.sensor.getCharacteristic(Characteristic.ContactSensorState).onGet(() => 1);
        if (hap.Service !== api.hap.Service) {
            throw new Error('The plugin got another HAP-NodeJS than Homebridge');
        }
    }

    getServices() {
        return [this.sensor];
    }
}

export default api => api.registerAccessory('WrapperTestEsm', WrapperTestEsmAccessory);
