'use strict';

/**
 * Dynamic platform for the tests. It loads HAP-NodeJS with require() and does nothing on its own: the tests drive it
 * through `WrapperTestPlatform.instance`.
 */
class WrapperTestPlatform {
    constructor(log, config, api) {
        this.api = api;
        this.hap = require('hap-nodejs');
        this.once = require('hap-nodejs/lib/util/once').once;
        this.shutdown = false;
        this.restored = [];
        api.on('shutdown', () => (this.shutdown = true));
        WrapperTestPlatform.instance = this;
    }

    configureAccessory(accessory) {
        this.restored.push(accessory.displayName);
    }

    createSwitch(name) {
        const { hap } = this;
        const accessory = new this.api.platformAccessory(name, hap.uuid.generate(name));
        accessory.reads = 0;
        accessory
            .addService(new hap.Service.Switch(name))
            .getCharacteristic(hap.Characteristic.On)
            .onGet(() => {
                accessory.reads++;
                return false;
            });
        return accessory;
    }
}

module.exports = { WrapperTestPlatform };
