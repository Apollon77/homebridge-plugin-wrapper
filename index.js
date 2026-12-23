/* jshint -W097 */
// jshint strict:false
/*jslint node: true */
/*jslint esversion: 6 */

const inherits = require('util').inherits;
const EventEmitter = require('events').EventEmitter;
const fs = require('fs');
const path = require('path');
const { registerHooks } = require('module');
const { pathToFileURL } = require('url');

const HAP_DIR = path.join(__dirname, 'hap-nodejs', 'dist');

const hapTypes = require('./hap-nodejs/dist/accessories/types.js');
let User;
let hap;
let hapStorage;
let Server;
let Service;
let Accessory;
let hapRedirected = false;

/**
 * Plugins that load HAP-NodeJS themselves (`require` or `import`) must get the copy of this package: Homebridge checks
 * services and characteristics with `instanceof`. The redirection applies to the whole process.
 */
function redirectHapNodeJs() {
    if (hapRedirected) {
        return;
    }
    hapRedirected = true;
    registerHooks({
        resolve(specifier, context, nextResolve) {
            const match = /^(?:@homebridge\/)?hap-nodejs(?:\/dist)?(?:\/(.+?))?(?:\.js)?$/.exec(specifier);
            const target = match && path.join(HAP_DIR, match[1] || '');
            const file = match && [`${target}.js`, path.join(target, 'index.js')].find(candidate => fs.existsSync(candidate));
            if (file) {
                return { url: pathToFileURL(file).href, format: 'module', shortCircuit: true };
            }
            return nextResolve(specifier, context);
        }
    });
}

/**
 * Homebridge configuration without everything that needs a published bridge: child bridges are separate processes whose
 * accessories the wrapper cannot access, and the Matter runtime is not part of this package.
 */
function createHomebridgeConfig(wrapperConfig) {
    const { ports, matterPorts, ...config } = wrapperConfig;
    const { port, advertiser, matter, ...bridge } = config.bridge || {
        "name": "Homebridge-Wrapper-Bridge",
        "username": "FF:FF:FF:FF:FF:FF",
        "pin": "482-19-357",
    };
    // Homebridge would append an ID to the name of external accessories after they were reported
    config.bridge = { ...bridge, hap: { disableIdentifyingMaterial: true } };
    for (const section of ['accessories', 'platforms']) {
        if (Array.isArray(config[section])) {
            config[section] = config[section].map(entry => {
                if (!entry || typeof entry !== 'object') {
                    return entry;
                }
                const { _bridge, ...rest } = entry;
                return rest;
            });
        }
    }
    return config;
}

function HomebridgeWrapper(config) {
    const that = this;

    redirectHapNodeJs();

    User = require('./homebridge/dist/user.js').User;
    hap = require('./hap-nodejs/dist/index.js');
    hapStorage = hap.HAPStorage;
    Server = require('./homebridge/dist/server.js').Server;
    Service = hap.Service;
    Accessory = hap.Accessory;
    const { Logger } = require('./homebridge/dist/logger.js');
    if (config.debugModeEnabled) {
        Logger.setDebugEnabled(true);
    }

    this.logger = config.logger;
    this.wrapperConfig = config.wrapperConfig;
    this.characteristicPollingInterval = config.characteristicPollingInterval;
    this.characteristicPollingList = config.characteristicPollingList;
    this.characteristicPollingTimeouts = {};
    this.characteristicValues = {};
    this.insecureAccess = config.insecureAccess;
    this.customPluginPath = config.customPluginPath;
    this.knownAccessories = {};
    /** Listener per registered accessory. It also identifies the registration, see ___isRegistration() */
    this.changeListeners = new Map();
    this.finished = false;

    try {
        if (!fs.existsSync(config.homebridgeConfigPath)) {
            fs.mkdirSync(config.homebridgeConfigPath);
        }
        // Homebridge reads its configuration from this file, some plugins too
        fs.writeFileSync(path.join(config.homebridgeConfigPath, 'config.json'), JSON.stringify(createHomebridgeConfig(this.wrapperConfig)));
    }
    catch (e) {
        that.logger.warn(` Error writing ${path.join(config.homebridgeConfigPath, 'config.json')} - Some Plugins may need that.`);
    }
    User.setStoragePath(config.homebridgeConfigPath);

    // The Bridge of HAP-NodeJS is an ES class, so it is extended with a class (not with util.inherits)
    class WrapperBridge extends hap.Bridge {
        constructor(displayName, serialNumber) {
            that.logger.debug(`Homebridge Wrapper Bridge constructor displayName=${displayName}, UUID=${serialNumber}`);
            super(displayName, serialNumber);
        }

        async publish(info, allowInsecureRequest) {
            if (that.finished) {
                return;
            }
            that.logger.info(`Homebridge Wrapper Bridge publish ${info.username}`);
            // Calling the method of the parent class
            return super.publish(info, allowInsecureRequest);
        }

        /** False if the accessory was removed, or removed and registered again, since `registration` was read */
        ___isRegistration(accessory, registration) {
            return that.changeListeners.get(accessory) === registration;
        }

        ___handleCharacteristicPolling(accessory, serviceOrNameOrUUID, characteristicOrNameOrUUID) {
            const service = typeof serviceOrNameOrUUID === 'string' ? accessory.services.find(s => s.displayName === serviceOrNameOrUUID || s.UUID === serviceOrNameOrUUID) : serviceOrNameOrUUID;
            const characteristic = typeof characteristicOrNameOrUUID === 'string' ? service.characteristics.find(c => c.displayName === characteristicOrNameOrUUID || c.UUID === characteristicOrNameOrUUID) : characteristicOrNameOrUUID;
            let pollingInterval;
            if (that.characteristicPollingList && (characteristic.displayName in that.characteristicPollingList)) {
                pollingInterval = that.characteristicPollingList[characteristic.displayName];
            } else {
                pollingInterval = that.characteristicPollingInterval;
            }
            if (pollingInterval && that.knownAccessories[accessory.UUID] === accessory) {
                const key = `${accessory.UUID}-${accessory.displayName}.${service.UUID}-${service.displayName}-${service.subtype}.${characteristic.UUID}-${characteristic.displayName}`;
                if (that.characteristicPollingTimeouts[key]) {
                    clearTimeout(that.characteristicPollingTimeouts[key]);
                }
                that.characteristicPollingTimeouts[key] = setTimeout(() => {
                    delete that.characteristicPollingTimeouts[key];
                    const currService = accessory.services.find(s => s.UUID === service.UUID && s.displayName === service.displayName && s.subtype === service.subtype);
                    const currCharacteristic = currService && currService.characteristics.find(c => c.UUID === characteristic.UUID && c.displayName === characteristic.displayName);
                    if (!currCharacteristic) {
                        return;
                    }
                    this.___getAndPollCharacteristic(accessory, currService, currCharacteristic, false);
                }, pollingInterval);
            }
        }

        async ___getAndPollCharacteristic(accessory, service, characteristic, isUpdate) {
            if (characteristic.props && characteristic.props.perms && !characteristic.props.perms.includes('pr')) {
                // write-only (e.g. Identify): HAP-NodeJS rejects the read with HAPStatus.WRITE_ONLY_CHARACTERISTIC
                return undefined;
            }
            const registration = that.changeListeners.get(accessory);
            let value;
            try {
                // calls the get handler of the plugin (HAP-NodeJS has no getValue(callback) anymore)
                value = await characteristic.handleGetRequest();
            } catch (e) {
                // HAP status error, e.g. because the get handler of the plugin failed
                value = undefined;
            }
            if (!this.___isRegistration(accessory, registration)) {
                return value;
            }
            if (value !== undefined) {
                const key = `${accessory.UUID}-${accessory.displayName}.${service.UUID}-${service.displayName}-${service.subtype}.${characteristic.UUID}-${characteristic.displayName}`;
                if (!that.characteristicValues[key] || that.characteristicValues[key].val !== value || isUpdate) {
                    // for accessory updates we should check if we need to repost the value
                    that.characteristicValues[key] = {
                        val: value,
                        ts: Date.now()
                    };
                    that.emit('characteristic-value-change', {
                        accessory,
                        service,
                        characteristic,
                        newValue: value
                    });
                    that.emit('characteristic-value-update', {
                        accessory,
                        service,
                        characteristic,
                        newValue: value
                    });
                }
            }
            this.___handleCharacteristicPolling(accessory, service, characteristic);
            return value;
        }

        async ___wrapperAccessoryLogic(accessory, external, isUpdate) {
            if (that.finished) {
                return;
            }
            if (that.knownAccessories[accessory.UUID]) {
                that.logger.debug(`Accessory ${accessory.displayName} with ID ${accessory.UUID} already known`);
                for (const key of Object.keys(that.characteristicPollingTimeouts)) {
                    // Check if we already know the accessory, if yes remove all polling timeouts because will be re-registered
                    if (key.startsWith(`${accessory.UUID}-`)) {
                        clearTimeout(that.characteristicPollingTimeouts[key]);
                        delete that.characteristicPollingTimeouts[key];
                    }
                }
                isUpdate = true;
            }

            if (external) {
                that.emit('addExternalAccessory', accessory);
            } else {
                if (isUpdate) {
                    that.emit('updateAccessory', accessory);
                } else {
                    that.emit('addAccessory', accessory);
                }
            }

            const changeEventHandler = (accessory, data) => {
                const key = `${accessory.UUID}-${accessory.displayName}.${data.service.UUID}-${data.service.displayName}-${data.service.subtype}.${data.characteristic.UUID}-${data.characteristic.displayName}`;
                const now = Date.now();
                if (that.characteristicValues[key] && that.characteristicValues[key].val === data.newValue && that.characteristicValues[key].ts > now - 2000) {
                    // Sometimes events are submitted twice, so we ignore them if they are submitted within 2 seconds with same value
                    return;
                }
                that.characteristicValues[key] = {
                    val: data.newValue,
                    ts: now
                };
                that.emit('characteristic-value-change', {
                    accessory: accessory,
                    service: data.service,
                    characteristic: data.characteristic,
                    oldValue: data.oldValue,
                    newValue: data.newValue
                });
                that.emit('characteristic-value-update', {
                    accessory: accessory,
                    service: data.service,
                    characteristic: data.characteristic,
                    oldValue: data.oldValue,
                    newValue: data.newValue
                });
                this.___handleCharacteristicPolling(accessory, data.service, data.characteristic);
            };

            if (!that.changeListeners.has(accessory)) {
                const changeListener = data => changeEventHandler(accessory, data);
                that.changeListeners.set(accessory, changeListener);
                accessory.on('service-characteristic-change', changeListener);
            }

            that.knownAccessories[accessory.UUID] = accessory;

            await this.___pollAccessory(accessory, isUpdate);
        }

        ___wrapperAccessoryRemoveLogic(accessory) {
            if (that.knownAccessories[accessory.UUID]) {
                that.logger.debug(`Delete Accessory ${accessory.displayName} with ID ${accessory.UUID}`);
                for (const key of Object.keys(that.characteristicPollingTimeouts)) {
                    // Check if we already know the accessory, if yes remove all polling timeouts because will be re-registered
                    if (key.startsWith(accessory.UUID)) {
                        clearTimeout(that.characteristicPollingTimeouts[key]);
                        delete that.characteristicPollingTimeouts[key];
                    }
                }
            }
            delete that.knownAccessories[accessory.UUID];
            for (const key of Object.keys(that.characteristicValues)) {
                if (key.startsWith(`${accessory.UUID}-`)) {
                    delete that.characteristicValues[key];
                }
            }
            const changeListener = that.changeListeners.get(accessory);
            if (changeListener) {
                accessory.removeListener('service-characteristic-change', changeListener);
                that.changeListeners.delete(accessory);
            }

            that.emit('removeAccessory', accessory);
        }

        addBridgedAccessory(accessory, deferUpdate) {
            // Calling the method of the parent class
            accessory = super.addBridgedAccessory(accessory, deferUpdate);
            that.logger.debug(`Homebridge Wrapper Bridge addBridgedAccessory ${accessory.displayName} (${accessory.UUID})`);

            this.___wrapperAccessoryLogic(accessory);
            return accessory;
        }

        async ___pollAccessory(accessory, isUpdate) {
            const registration = that.changeListeners.get(accessory);
            for (const service of accessory.services) {
                if (!this.___isRegistration(accessory, registration)) {
                    return;
                }
                await this.___pollAccessoryService(accessory, service, isUpdate);
            }
        }

        async ___pollAccessoryService(accessory, serviceOrNameOrUUID, isUpdate) {
            if (typeof serviceOrNameOrUUID === 'string') {
                serviceOrNameOrUUID = accessory.services.find(s => s.displayName === serviceOrNameOrUUID || s.UUID === serviceOrNameOrUUID);
            }
            if (!serviceOrNameOrUUID) {
                return;
            }
            const registration = that.changeListeners.get(accessory);
            for (const characteristic of serviceOrNameOrUUID.characteristics) {
                if (!this.___isRegistration(accessory, registration)) {
                    return;
                }
                await this.___getAndPollCharacteristic(accessory, serviceOrNameOrUUID, characteristic, isUpdate);
            }
        }

        async ___pollAccessoryServiceCharacteristic(accessory, serviceOrNameOrUUID, characteristicOrNameOrUUID, isUpdate) {
            if (typeof serviceOrNameOrUUID === 'string') {
                serviceOrNameOrUUID = accessory.services.find(s => s.displayName === serviceOrNameOrUUID || s.UUID === serviceOrNameOrUUID);
            }
            if (serviceOrNameOrUUID && typeof characteristicOrNameOrUUID === 'string') {
                characteristicOrNameOrUUID = serviceOrNameOrUUID.characteristics.find(c => c.displayName === characteristicOrNameOrUUID || c.UUID === characteristicOrNameOrUUID);
            }

            if (!serviceOrNameOrUUID || !characteristicOrNameOrUUID) {
                return;
            }
            return this.___getAndPollCharacteristic(accessory, serviceOrNameOrUUID, characteristicOrNameOrUUID, isUpdate);
        }

        getBridgedAccessoryByUUID(uuid) {
            return this.bridgedAccessories.find(accessory => accessory.UUID === uuid);
        }

        getBridgedAccessoryByName(name) {
            return this.bridgedAccessories.find(accessory => accessory.displayName === name);
        }
    }

    this.WrapperBridge = WrapperBridge;

    Server.prototype.printSetupInfo = function(pin) {
    };

    Service.prototype.getCharacteristicByUUID = function (uuid) {
        return this.characteristics.find(characteristic => characteristic.UUID === uuid);
    };

    Accessory.prototype.getServiceByUUID = function (uuid) {
        return this.services.find(service => service.UUID === uuid);
    };

    Accessory.prototype.getCharacteristicByUUID = function (serviceUUID, characteristicUUID) {
        return this.getServiceByUUID(serviceUUID).getCharacteristicByUUID(characteristicUUID);
    };
}

inherits(HomebridgeWrapper, EventEmitter);

HomebridgeWrapper.prototype.init = function init() {
    // Initialize HAP-NodeJS with a custom persist directory
    hapStorage.setCustomStoragePath(User.persistPath());

    const serverOpts = {
        // Homebridge reads the config itself from config.json (written in the constructor)
        hideQRCode: true,
        insecureAccess: this.insecureAccess,
        // additional directory to search for plugins
        customPluginPath: this.customPluginPath,
    };
    this.server = new Server(serverOpts);
    this.server.bridgeService.bridge = new this.WrapperBridge(this.server.config.bridge.name, hap.uuid.generate("HomeBridge"));
    this.server.bridgeService.bridge.on("characteristic-warning" /* CHARACTERISTIC_WARNING */, function() {
        //TODO
    }.bind(this.server.bridgeService));
    this.server.bridgeService.bridge.on('advertised', () => {
        this.server.setServerStatus('ok');
    });

    // watch for the paired event to update the server status
    this.server.bridgeService.bridge.on('paired', () => {
        this.server.setServerStatus(this.server.serverStatus);
    });

    // watch for the unpaired event to update the server status
    this.server.bridgeService.bridge.on('unpaired', () => {
        this.server.setServerStatus(this.server.serverStatus);
    });

    const bridgeService = this.server.bridgeService;
    bridgeService.api.on('updatePlatformAccessories', (accessories) => {
        if (!Array.isArray(accessories)) {
            return;
        }
        accessories.forEach(accessory => {
            // Homebridge ignores updates of accessories that are not registered
            if (!accessory._associatedHAPAccessory || !this.knownAccessories[accessory.UUID]) return;

            bridgeService.bridge.___wrapperAccessoryLogic(accessory._associatedHAPAccessory, false, true)
        });
    });

    bridgeService.api.on('unregisterPlatformAccessories', (accessories) => {
        if (!Array.isArray(accessories)) {
            return;
        }
        accessories.forEach(accessory => {
            if (!accessory._associatedHAPAccessory) return;
            bridgeService.bridge.___wrapperAccessoryRemoveLogic(accessory._associatedHAPAccessory)
        });
    });

    // Homebridge binds handlePublishExternalAccessories to the API event in the BridgeService constructor,
    // so the external accessories are intercepted by replacing that listener
    const origHandlePublishExternalAccessories = bridgeService.handlePublishExternalAccessories;
    const handlePublishExternalAccessories = async accessories => {
        if (this.finished) {
            return;
        }
        for (const accessory of accessories) {
            if (!this.knownAccessories[accessory.UUID]) {
                bridgeService.bridge.___wrapperAccessoryLogic(accessory._associatedHAPAccessory || accessory, true);
            }
        }
        return origHandlePublishExternalAccessories.call(bridgeService, accessories);
    };
    bridgeService.api.removeAllListeners('publishExternalAccessories');
    bridgeService.api.on('publishExternalAccessories', handlePublishExternalAccessories);

    this.starting = new Promise(resolve => {
        const started = () => {
            this.starting = null;
            resolve();
        };
        this.server.api.once('didFinishLaunching', started);
        this.server.start().catch(error => {
            started();
            if (this.finished) {
                this.logger.debug(`Homebridge start failed after finish(): ${error}`);
                return;
            }
            this.emit('error', error);
        });
    });
};

/**
 * Stops the polling and all events, tells the plugins to shut down and saves the cached accessories. All of this happens
 * before the method returns, except while Homebridge still loads the plugins: they are told to shut down afterwards.
 *
 * @returns {Promise<void>} resolves when the shutdown is complete, including the HAP-NodeJS records on disk (Homebridge
 * waits at most 2 seconds for them)
 */
HomebridgeWrapper.prototype.finish = async function finish() {
    const server = this.server;
    const teardown = server && !this.starting ? server.teardown() : null;

    this.finished = true;
    this.server = null;
    this.removeAllListeners();
    this.knownAccessories = {};
    this.changeListeners.clear();
    for (const id of Object.keys(this.characteristicPollingTimeouts)) {
        clearTimeout(this.characteristicPollingTimeouts[id]);
    }
    this.characteristicPollingTimeouts = {};

    if (server && !teardown) {
        await this.starting;
        await server.teardown();
    }
    await teardown;
};

HomebridgeWrapper.prototype.getAccessoryByName = function getAccessoryByName(name) {
    return this.server.bridgeService.bridge.getBridgedAccessoryByName(name);
};

HomebridgeWrapper.prototype.getServiceByName = function getServiceByName(accessoryName, serviceName) {
    return this.getAccessoryByName(accessoryName).getService(serviceName);
};

HomebridgeWrapper.prototype.getCharacteristicByName = function getCharacteristicByName(accessoryName, serviceName, characteristicName) {
    return this.getAccessoryByName(accessoryName).getService(serviceName).getCharacteristic(characteristicName);
};


HomebridgeWrapper.prototype.getAccessoryByUUID = function getAccessoryByUUID(uuid) {
    return this.server.bridgeService.bridge.getBridgedAccessoryByUUID(uuid);
};

HomebridgeWrapper.prototype.getServiceByUUID = function getServiceByUUID(accessoryUUID, serviceUUID) {
    return this.getAccessoryByUUID(accessoryUUID).getServiceByUUID(serviceUUID);
};

HomebridgeWrapper.prototype.getCharacteristicByUUID = function getCharacteristicByUUID(accessoryUUID, serviceUUID, characteristicUUID) {
    return this.getAccessoryByUUID(accessoryUUID).getCharacteristicByUUID(serviceUUID, characteristicUUID);
};

HomebridgeWrapper.prototype.pollAccessory = async function pollAccessory(accessory, isUpdate) {
    return this.server.bridgeService.bridge.___pollAccessory(accessory, isUpdate);
};

HomebridgeWrapper.prototype.pollAccessoryService = async function pollAccessoryService(accessory, serviceOrNameOrUUID, isUpdate) {
    return this.server.bridgeService.bridge.___pollAccessoryService(accessory, serviceOrNameOrUUID, isUpdate);
};

HomebridgeWrapper.prototype.pollAccessoryServiceCharacteristic = async function pollAccessoryServiceCharacteristic(accessory, serviceOrNameOrUUID, characteristicOrNameOrUUID, isUpdate) {
    return this.server.bridgeService.bridge.___pollAccessoryServiceCharacteristic(accessory, serviceOrNameOrUUID, characteristicOrNameOrUUID, isUpdate);
};

module.exports = {
    Wrapper: HomebridgeWrapper,
    HapTypes: hapTypes
};
