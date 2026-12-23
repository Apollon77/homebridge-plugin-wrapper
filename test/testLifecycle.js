'use strict';

require('./mocha.setup.js');

const { expect } = require('chai');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { setTimeout: sleep } = require('timers/promises');
const { execFile } = require('child_process');
const { promisify } = require('util');

const { Wrapper } = require('../index.js');
const { WrapperTestPlatform } = require('./plugins/homebridge-wrapper-platform-cjs/platform.js');

const PLUGIN = 'homebridge-wrapper-platform-cjs';
const PLATFORM = 'WrapperTestPlatform';
const POLLING_INTERVAL = 50;

/** Returns after 10 s also when the condition is not met, so that the assertions of the test report what is missing. */
async function waitUntil(condition) {
    const end = Date.now() + 10000;
    while (!condition() && Date.now() < end) {
        await sleep(10);
    }
}

describe('Homebridge Wrapper lifecycle', function () {
    this.timeout(20000);

    const configPath = fs.mkdtempSync(path.join(os.tmpdir(), 'homebridge-wrapper-'));
    const events = [];
    const listenCalls = [];
    const originalListen = net.Server.prototype.listen;
    let wrapper;
    let platform;

    const eventsOf = (type, name) => events.filter(event => event.type === type && event.name === name);

    before(async () => {
        net.Server.prototype.listen = function (...args) {
            listenCalls.push(args);
            return originalListen.apply(this, args);
        };
        wrapper = new Wrapper({
            logger: { info() {}, debug() {}, warn: console.warn },
            homebridgeConfigPath: configPath,
            customPluginPath: path.join(__dirname, 'plugins'),
            characteristicPollingInterval: POLLING_INTERVAL,
            wrapperConfig: {
                plugins: [PLUGIN, 'homebridge-wrapper-platform-esm'],
                accessories: [{ accessory: 'WrapperTestEsm', name: 'Esm' }],
                platforms: [{ platform: PLATFORM, _bridge: { username: '0E:00:00:00:00:01' } }],
                ports: { start: 52100, end: 52200 },
                bridge: {
                    name: 'Test',
                    username: 'FF:FF:FF:FF:FF:FF',
                    pin: '482-19-357',
                    port: 52099,
                    advertiser: 'avahi',
                    matter: { port: 5530 }
                }
            }
        });
        for (const type of ['addAccessory', 'updateAccessory', 'removeAccessory', 'addExternalAccessory']) {
            wrapper.on(type, accessory => events.push({ type, name: accessory.displayName, accessory }));
        }
        wrapper.on('characteristic-value-change', ({ accessory, characteristic, newValue }) =>
            events.push({ type: 'change', name: accessory.displayName, characteristic: characteristic.displayName, newValue })
        );
        const launched = new Promise(resolve => {
            wrapper.init();
            wrapper.server.api.on('didFinishLaunching', resolve);
        });
        await launched;
        await sleep(200);
        platform = WrapperTestPlatform.instance;
    });

    after(async () => {
        net.Server.prototype.listen = originalListen;
        await wrapper.finish();
        fs.rmSync(configPath, { recursive: true, force: true });
    });

    const switchedOn = name =>
        eventsOf('change', name).filter(event => event.characteristic === 'On' && event.newValue === true);

    function register(name) {
        const accessory = platform.createSwitch(name);
        platform.api.registerPlatformAccessories(PLUGIN, PLATFORM, [accessory]);
        return accessory;
    }

    const setOn = (accessory, value) =>
        accessory.getService(platform.hap.Service.Switch).updateCharacteristic(platform.hap.Characteristic.On, value);

    it('gives plugins the HAP-NodeJS of Homebridge with require()', () => {
        expect(platform.hap.Service).to.equal(platform.api.hap.Service);
        expect(platform.once).to.equal(platform.api.hap.once);
    });

    it('loads ES module plugins that import HAP-NodeJS', () => {
        expect(eventsOf('addAccessory', 'Esm')).to.have.length(1);
        expect(eventsOf('change', 'Esm').find(event => event.characteristic === 'Contact Sensor State').newValue).to.equal(1);
    });

    it('reports the versions of the copies', () => {
        const { version } = require('../homebridge/package.json');
        expect(platform.api.serverVersion).to.equal(version);
        expect(platform.hap.HAPLibraryVersion()).to.equal(require('../hap-nodejs/package.json').version);
    });

    it('publishes the bridge without opening a port', async () => {
        const { bridge } = wrapper.server.bridgeService;
        await waitUntil(() => bridge.initialized);
        expect(bridge.initialized).to.equal(true);
        expect(listenCalls).to.deep.equal([]);
    });

    it('returns accessories, services and characteristics by name and UUID', () => {
        const accessory = register('Lookup');
        const service = accessory.getService(platform.hap.Service.Switch);
        const characteristic = service.getCharacteristic(platform.hap.Characteristic.On);
        const hapAccessory = accessory._associatedHAPAccessory;
        expect(wrapper.getAccessoryByName('Lookup')).to.equal(hapAccessory);
        expect(wrapper.getAccessoryByUUID(accessory.UUID)).to.equal(hapAccessory);
        expect(wrapper.getServiceByName('Lookup', 'Lookup')).to.equal(service);
        expect(wrapper.getServiceByUUID(accessory.UUID, service.UUID)).to.equal(service);
        expect(wrapper.getCharacteristicByName('Lookup', 'Lookup', 'On')).to.equal(characteristic);
        expect(wrapper.getCharacteristicByUUID(accessory.UUID, service.UUID, characteristic.UUID)).to.equal(characteristic);
    });

    it('polls in the interval and does not read write-only characteristics', async () => {
        const accessory = register('Polled');
        await sleep(POLLING_INTERVAL * 6);
        expect(accessory.reads).to.be.above(2);
        const names = eventsOf('change', 'Polled').map(event => event.characteristic);
        expect(names).to.include('On');
        expect(names).to.not.include('Identify');
        const polled = Object.keys(wrapper.characteristicPollingTimeouts);
        expect(polled.some(key => key.endsWith('-On'))).to.equal(true);
        expect(polled.some(key => key.endsWith('-Identify'))).to.equal(false);
    });

    it('goes on polling when a get handler fails', async () => {
        const accessory = register('Failing');
        let reads = 0;
        accessory
            .getService(platform.hap.Service.Switch)
            .getCharacteristic(platform.hap.Characteristic.On)
            .onGet(() => {
                if (++reads < 3) {
                    throw new platform.hap.HapStatusError(platform.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
                }
                return true;
            });
        await sleep(POLLING_INTERVAL * 8);
        expect(switchedOn('Failing')).to.have.length(1);
    });

    it('survives a service that is removed while it is polled', async () => {
        const accessory = register('Shrinking');
        await sleep(POLLING_INTERVAL * 2);
        accessory.removeService(accessory.getService(platform.hap.Service.Switch));
        await sleep(POLLING_INTERVAL * 3);
        const { reads } = accessory;
        await sleep(POLLING_INTERVAL * 3);
        expect(accessory.reads).to.equal(reads);
    });

    it('reports updated accessories', () => {
        const accessory = register('Updated');
        platform.api.updatePlatformAccessories([accessory]);
        expect(eventsOf('addAccessory', 'Updated')).to.have.length(1);
        expect(eventsOf('updateAccessory', 'Updated')).to.have.length(1);
    });

    it('ignores updates of accessories that are not registered', async () => {
        const accessory = platform.createSwitch('Unregistered');
        platform.api.updatePlatformAccessories([accessory]);
        await sleep(POLLING_INTERVAL * 3);
        expect(events.filter(event => event.name === 'Unregistered')).to.deep.equal([]);
        expect(accessory.reads).to.equal(0);
    });

    it('stops events and polling of a removed accessory', async () => {
        const accessory = register('Removed');
        await sleep(POLLING_INTERVAL * 2);
        platform.api.unregisterPlatformAccessories(PLUGIN, PLATFORM, [accessory]);
        expect(eventsOf('removeAccessory', 'Removed')).to.have.length(1);
        expect(wrapper.getAccessoryByName('Removed')).to.equal(undefined);
        await sleep(POLLING_INTERVAL);
        const { reads } = accessory;
        setOn(accessory, true);
        await sleep(POLLING_INTERVAL * 4);
        expect(switchedOn('Removed')).to.deep.equal([]);
        expect(accessory.reads).to.equal(reads);
    });

    it('does not start polling when an accessory is removed during its first read', async () => {
        const accessory = platform.createSwitch('Removed early');
        platform.api.registerPlatformAccessories(PLUGIN, PLATFORM, [accessory]);
        platform.api.unregisterPlatformAccessories(PLUGIN, PLATFORM, [accessory]);
        await sleep(POLLING_INTERVAL * 5);
        expect(accessory.reads).to.be.at.most(1);
    });

    for (const registerAgain of [false, true]) {
        it(`drops a pending read of a removed accessory${registerAgain ? ' that is registered again' : ''}`, async () => {
            const name = `Pending ${registerAgain}`;
            const accessory = platform.createSwitch(name);
            const pending = [];
            accessory
                .getService(platform.hap.Service.Switch)
                .getCharacteristic(platform.hap.Characteristic.On)
                .onGet(() => new Promise(resolve => pending.push(resolve)));
            const later = accessory.addService(new platform.hap.Service.ContactSensor(name));
            let laterReads = 0;
            later.getCharacteristic(platform.hap.Characteristic.ContactSensorState).onGet(() => {
                laterReads++;
                return 1;
            });
            platform.api.registerPlatformAccessories(PLUGIN, PLATFORM, [accessory]);
            await sleep(POLLING_INTERVAL);
            expect(pending).to.have.length(1);
            platform.api.unregisterPlatformAccessories(PLUGIN, PLATFORM, [accessory]);
            if (registerAgain) {
                platform.api.registerPlatformAccessories(PLUGIN, PLATFORM, [accessory]);
                await sleep(POLLING_INTERVAL);
                expect(pending).to.have.length(2);
            }
            const before = eventsOf('change', name).filter(event => event.characteristic === 'On').length;
            pending[0](false);
            await sleep(POLLING_INTERVAL);
            expect(eventsOf('change', name).filter(event => event.characteristic === 'On')).to.have.length(before);
            expect(laterReads).to.equal(0);
        });
    }

    it('reports values and changes again after an accessory was removed and registered again', async () => {
        const accessory = register('Returning');
        await sleep(POLLING_INTERVAL * 2);
        platform.api.unregisterPlatformAccessories(PLUGIN, PLATFORM, [accessory]);
        platform.api.registerPlatformAccessories(PLUGIN, PLATFORM, [accessory]);
        expect(eventsOf('addAccessory', 'Returning')).to.have.length(2);
        await sleep(POLLING_INTERVAL * 2);
        expect(eventsOf('change', 'Returning').filter(event => event.characteristic === 'On')).to.have.length(2);
        setOn(accessory, true);
        expect(switchedOn('Returning')).to.have.length(1);
        expect(accessory._associatedHAPAccessory.listenerCount('service-characteristic-change')).to.equal(2);
    });

    it('reports external accessories and publishes them without opening a port', async () => {
        expect(platform.api.listenerCount('publishExternalAccessories')).to.equal(1);
        const accessory = platform.createSwitch('External');
        platform.api.publishExternalAccessories(PLUGIN, [accessory]);
        await waitUntil(() => accessory._associatedHAPAccessory.initialized && accessory.reads > 0);
        platform.api.publishExternalAccessories(PLUGIN, [accessory]);
        expect(eventsOf('addExternalAccessory', 'External')).to.have.length(1);
        expect(accessory._associatedHAPAccessory.displayName).to.equal('External');
        expect(accessory._associatedHAPAccessory.initialized).to.equal(true);
        expect(accessory.reads).to.be.above(0);
        setOn(accessory, true);
        expect(switchedOn('External')).to.have.length(1);
        expect(listenCalls).to.deep.equal([]);
    });

    it('finish() shuts down the plugins, saves the accessories and stops the polling', async () => {
        const accessory = register('Cached');
        await sleep(POLLING_INTERVAL * 2);
        platform.api.on('shutdown', () => {
            platform.api.updatePlatformAccessories([accessory]);
            setImmediate(() => platform.api.updatePlatformAccessories([accessory]));
        });
        const finished = wrapper.finish();
        expect(platform.shutdown).to.equal(true);
        const cached = JSON.parse(fs.readFileSync(path.join(configPath, 'accessories', 'cachedAccessories'), 'utf8'));
        expect(cached.map(entry => entry.displayName)).to.include('Cached');
        await finished;
        const { reads } = accessory;
        await sleep(POLLING_INTERVAL * 5);
        expect(accessory.reads).to.equal(reads);
        await wrapper.finish();
    });
});

describe('Homebridge Wrapper in an application', function () {
    this.timeout(20000);

    let appPath;

    beforeEach(() => {
        appPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'homebridge-wrapper-app-')));
        fs.cpSync(
            path.join(__dirname, 'plugins', 'homebridge-wrapper-test'),
            path.join(appPath, 'node_modules', 'homebridge-wrapper-test'),
            { recursive: true }
        );
    });

    afterEach(() => fs.rmSync(appPath, { recursive: true, force: true }));

    /** Runs the code in its own process: only one wrapper is possible per process */
    async function runApp(code) {
        const file = path.join(appPath, 'main.js');
        fs.writeFileSync(
            file,
            `const { Wrapper } = require(${JSON.stringify(path.join(__dirname, '..', 'index.js'))});
            const wrapper = new Wrapper({
                logger: { info() {}, debug() {}, warn: console.warn },
                homebridgeConfigPath: ${JSON.stringify(path.join(appPath, 'config'))},
                characteristicPollingInterval: 50,
                wrapperConfig: { accessories: [{ accessory: 'WrapperTest', name: 'Test' }] }
            });
            wrapper.on('addAccessory', accessory => console.log('added', accessory.displayName));
            ${code}`
        );
        const { stdout } = await promisify(execFile)(process.execPath, [file], { cwd: appPath, timeout: 15000 });
        return stdout;
    }

    it('finds plugins installed next to the application and lets the process end after finish()', async () => {
        const output = await runApp(`
            wrapper.init();
            wrapper.server.api.on('didFinishLaunching', () => setTimeout(() => wrapper.finish(), 100));`);
        expect(output).to.include('added Test');
    });

    it('finish() during the start shuts down the plugins and reports nothing', async () => {
        const output = await runApp(`
            wrapper.init();
            wrapper.server.api.on('didFinishLaunching', () => console.log('launched'));
            wrapper.server.api.on('shutdown', () => console.log('shutdown'));
            wrapper.finish().then(() => console.log('finished'));`);
        expect(output).to.not.include('added');
        expect(output).to.match(/launched\n[^]*shutdown\n[^]*finished\n/);
    });

    it('does not publish the bridge when a platform is ready after finish()', async () => {
        const output = await runApp(`
            const { server } = (wrapper.init(), wrapper);
            const { bridge } = server.bridgeService;
            const publish = bridge.publish;
            bridge.publish = (...args) => {
                console.log('publish requested');
                return publish.apply(bridge, args);
            };
            const HapBridge = Object.getPrototypeOf(bridge.constructor);
            HapBridge.prototype.publish = async () => console.log('published');
            let platformReady;
            server.loadPlatforms = () => [new Promise(resolve => (platformReady = resolve))];
            server.config.platforms = [{ platform: 'Slow' }];
            server.api.on('didFinishLaunching', async () => {
                await wrapper.finish();
                platformReady();
            });`);
        expect(output).to.include('publish requested');
        expect(output).to.not.include('published');
    });

    it('finish() also completes when the start fails afterwards', async () => {
        const output = await runApp(`
            wrapper.init();
            wrapper.server.api.on('didFinishLaunching', () => { throw new Error('Broken plugin'); });
            wrapper.server.api.on('shutdown', () => console.log('shutdown'));
            wrapper.finish().then(() => console.log('finished'));`);
        expect(output).to.match(/shutdown\n[^]*finished\n/);
    });

    it('emits an error event when the start fails', async () => {
        const output = await runApp(`
            wrapper.on('error', error => {
                console.log('error:', error.message);
                wrapper.finish();
            });
            wrapper.init();
            wrapper.server.api.on('didFinishLaunching', () => { throw new Error('Broken plugin'); });`);
        expect(output).to.include('error: Broken plugin');
    });
});
