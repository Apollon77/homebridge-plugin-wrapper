# homebridge-plugin-wrapper
A wrapper to use Homebridge plugins without big dependencies in own projects

[![NPM version](http://img.shields.io/npm/v/homebridge-plugin-wrapper.svg)](https://www.npmjs.com/package/homebridge-plugin-wrapper)
[![Downloads](https://img.shields.io/npm/dm/homebridge-plugin-wrapper.svg)](https://www.npmjs.com/package/homebridge-plugin-wrapper)
![Test and Release](https://github.com/Apollon77/homebridge-plugin-wrapper/workflows/Test%20and%20Release/badge.svg)


## Why a Homebridge Wrapper?
Homebridge is a great project with several thousand available plugins, and many
active developers that provide integrations for many IoT devices.

So the idea was to allow other Node-JS based projects to use the work done by
all the Homebridge-Plugin developers in their projects. I use it
for ioBroker (https://iobroker.net).

Also, very important is to note, that this project will NOT provide any "Bridge", it just interacts on data level with the plugins.

## Which version do I need?

| Wrapper | Homebridge | HAP-NodeJS | Node.js |
|---|---|---|---|
| 4.x | 2.6.0 | 2.4.0 | 22 (>= 22.20), 24, 26 |
| 2.3.0 - 3.2.0 | 1.5.0 | 0.10.2 | >= 10.17 |
| 2.2.x | 1.4.1 | 0.10.2 | >= 10.17 |
| 2.1.x | 1.3.4 | 0.9.4 | >= 10.17 |
| 2.0.3 | 1.1.6 | 0.7.9 | >= 10.17 |

For older versions see the changelog.

* Use 4.x for plugins that support Homebridge 2. These plugins usually have `^2.0.0` in `engines.homebridge` of their
  `package.json`. Homebridge logs a warning if the range does not match, but still loads the plugin.
* Use 3.2.0 for plugins that only work with Homebridge 1, or if you need an older Node.js version:
  `npm install homebridge-plugin-wrapper@3`

Each wrapper version contains exactly one Homebridge version. To use plugins that only work with Homebridge 1 and plugins that only
work with Homebridge 2, run them in separate processes, each with its own wrapper version and its own `homebridgeConfigPath`.

When you update from 3.x to 4.x, see the entries marked with BREAKING in the changelog.

## How it works?
This project contains copies and slightly changed files from Homebridge and
HAP-NodeJS and only minimal dependencies. The mDNS libraries are not included and no port is opened,
because the wrapper does not publish the bridge (because not needed). The Matter runtime of Homebridge 2 is not included either,
it is only loaded by Homebridge when Matter is enabled.

The copies are created by `npm run vendor` (`scripts/vendor.mjs`), see "Updating Homebridge" below.
The used versions are in `homebridge/package.json` and `hap-nodejs/package.json`.

Homebridge and HAP-NodeJS are ES modules. The wrapper itself is a CommonJS module and loads them with `require()`,
so it can be used with `require()` and with `import`.
If you have a problem with this please contact me via an issue and we can try to find a solution.

## Example?
In the example folder you find a very easy example. It uses the plugin of the tests (test/plugins).
Start the example via **node example.js** in the example folder, and it outputs all available characteristics.
The example file also contain an example how to get and set a value.

## How to use it?
Basically you create an object instance and providing a configuration object to the constructor. The configuration needs to have:
* logger: an object with *info*, *debug* and *warn* functions
* homebridgeConfigPath: a directory to store Homebridge Persist-Files
* wrapperConfig: the Homebridge configuration in "wrapperConfig".

Optional:
* characteristicPollingInterval: a number in ms in which interval all readable values will be read to always stay up to date. This can be used if plugins do not send updates from itself
* characteristicPollingList: polling intervals in ms per characteristic name, overrides characteristicPollingInterval
* insecureAccess: passed to Homebridge (like the CLI option `-I`)
* debugModeEnabled: enables the debug log of Homebridge (like the CLI option `-D`)
* customPluginPath: an additional directory in which Homebridge searches for plugins (like the CLI option `-P`)

See the example file.

After that you can register to the following events:
* characteristic-value-change (and with the same data characteristic-value-update): This Event will be triggered as soon as a value of one of the characteristics change and also initially to get the initial value. The event contains one object with keys for "accessory", "service", "characteristic" objects, "newValue" and, if the plugin reported the change itself, "oldValue". See example.
* addAccessory: this event is triggered with the added accessory on initialization and allows you to go over all services and characteristics and get all data that you want and need (like displayNames or UUIDs)
* addExternalAccessory: like addAccessory, for accessories that a plugin publishes without the bridge (e.g. cameras)
* updateAccessory, removeAccessory: a plugin updated or removed the accessory
* error: Homebridge could not be started, e.g. because a plugin threw an error. Without a listener the process ends with this error

To really start you call *init* method and at the end *finish* to clean up. *finish* returns a promise that resolves when the shutdown is complete.

The example contains code how to get and set values.

## What will NOT work?
* Child bridges (`_bridge` in the configuration) are separate processes whose data the library can not access. The setting is ignored, and the accessories are added to the bridge of the wrapper.
* The settings `ports`, `matterPorts`, `bridge.port`, `bridge.advertiser`, `bridge.hap` and `bridge.matter` are ignored, because the bridge is not published.
* The homebridge UI/config plugins are not working.
* Matter (Homebridge 2) is not supported.
* Cameras that use the WebRTC support of HAP-NodeJS do not work, because the `werift` package is not included.
* Only one wrapper instance per process is possible: Homebridge and HAP-NodeJS allow only one storage path per process.
* Plugins that are not compatible with Homebridge 2 do not work, e.g. plugins that still inherit from `Characteristic`
  or `Service` in the old ES5 style (`Characteristic.call(this, ...)`), like `homebridge-sun-position`. Use version 3.2.0 for them, see "Which version do I need?".

## What's changed on Homebridge/HAP-NodeJS?
* Homebridge: only the files needed by the server are copied
* Imports of the mDNS libraries (ciao, bonjour, dbus-native) and of qrcode-terminal point to replacements in `mocks/`,
  the import of `@homebridge/hap-nodejs` points to the copy
* Accessory.js: the MAX settings for accessories and services are increased, and value changes of external accessories are
  reported like those of bridged accessories
* eventedhttp.js: the HAP server does not open a port
* pluginManager.js searches plugins also in the paths of the main module (like Homebridge 1), so plugins installed next to
  the application are found even if the wrapper is hoisted to another node_modules folder

Plugins that load `hap-nodejs` or `@homebridge/hap-nodejs` themselves get the copy too. The wrapper registers a module hook
for this when the first instance is created.

## Updating Homebridge
1. `npm run vendor -- <homebridge version>`. The script installs Homebridge into a temporary directory, copies the files,
   replaces the imports and applies the patches.
2. The script stops if a patch does not match anymore, or if the copies import a package that is not known yet. Then adjust
   `PATCHES` or `REPLACED_IMPORTS` in the script, or add the package to the `dependencies` in package.json.
3. Compare the `dependencies` and `engines` in package.json with those of Homebridge.
4. Update the table in "Which version do I need?".
5. `npm test`

## Todo
* More/Better Documentation :-) (open Issue if you need it)

## Changelog
<!--
	Placeholder for the next version (at the beginning of the line):
	### **WORK IN PROGRESS**
-->
### **WORK IN PROGRESS**
* BREAKING: Homebridge 2.6.0 and HAP-NodeJS 2.4.0, Node.js 22 (>= 22.20), 24 or 26 required. Plugins must be compatible with Homebridge 2
* BREAKING: `characteristic.getValue(callback)` does not exist in HAP-NodeJS 2 anymore, use `await characteristic.handleGetRequest()`
* BREAKING: The copies are ES modules now and moved to `homebridge/dist` and `hap-nodejs/dist`
* Write-only characteristics are not read anymore
* `finish()` returns a promise that resolves when the shutdown is complete, and also works while the plugins are still loaded
* Added event `error` for errors while Homebridge is started
* Child bridge settings (`_bridge`) are ignored, so these accessories are available too
* Added option `customPluginPath`
* Plugins are searched in the paths of the main module too (like with Homebridge 1)
* Fixed: `getAccessoryByName()` and `getAccessoryByUUID()`
* Fixed: external accessories (e.g. cameras) are reported with `addExternalAccessory`, including their value changes
* Fixed: accessories that are removed and added again report their values again
* Fixed: removed accessories are not polled anymore, and a service that is removed while it is polled does not end the process
* Fixed: plugins that use tweetnacl, bonjour-hap or ciao themselves get the real module and not the replacement of the wrapper

### 3.2.0 (2022-09-15)
* Add option to set debugModeEnabled property in the init options to enable the homebridge debug mode

### 3.1.0 (2022-09-14)
* Another adjustment to the management of services and characteristics to make sure always the current objects are used

### 3.0.1 (2022-09-11)
* Prevent multiple subscribes on accessory change events

### 3.0.0 (2022-09-11)
* Change process and lookup services and characteristics by their UUID anew when polling or such to make sure to get the most current objects (makes it compatible to more plugins)
* Do not handle optionalCharacteristics anymore, because they are just for reference - a normal characteristic is added as soon as an option characteristic is used
* offer methods to poll an Accessory (all services and characteristics) or a Service (with all Characteristics) or a characteristic.
* Also check updatePlatformAccessories calls and emit updateAccessory event
* Also check removePlatformAccessories calls and emit removeAccessory event
* convert to ES6 code style

### 2.3.0 (2022-08-17)
* Upgrade to homebridge 1.5.0 (and hap-nodejs 0.10.2)

### 2.2.1 (2022-06-22)
* Fix missing include files

### 2.2.0 (2022-06-22)
* Upgrade to homebridge 1.4.1 (and hap-nodejs 0.10.2)
* Add further tests

### 2.1.1 (2021-05-08)
* fix internal homebridge version file to reflect 1.3.4

### 2.1.0 (2021-03-24)
* upgrade to homebridge 1.3.4 (and hap-nodejs 0.9.4)

### 2.0.3 (2020-11-29)
* upgrade to homebridge 1.1.6 (and hap-nodejs 0.7.9)

### 2.0.1 (2020-08-08)
* set a very high limit (again) on allowed accessories and services because irrelevant

### 2.0.0 (2020-08-03)
* Update to homebridge 1.1.1 with HAP-NodeJS 0.7.7
* characteristicPollingList: Option to poll only specific characteristics instead of all
* event characteristic-value-update: notify even when value does not change. Useful for downstream APIs that timeout without regular updates.

### 1.1.1 (2019-07-08)
* set a very high limit on allowed accessories because irrelevant

### 1.1.0 (2019-06-30)
* sync to homebridge 0.4.50 (Github version from 2019-06-03)

### 1.0.0 (2018-12-04)
* allow to set "insecureAccess" as option and hand this over when initializing Homebridge
* sync to homebridge 0.4.45 (Github version from 2018-12-03)

### 0.5.4 (2018-08-21)
* change logging to prevent crashed on circular structures
* sync to homebridge 0.4.44 (Github version from 2018-08-21)
* sync to HAP-Nodejs 0.4.47 (GitHub version from 2018-08-21)

### 0.5.2
* also store config.json with adapter config in the given config directory because some plugins need it there

### 0.5.1
* add option to poll values in defined intervals
* add semver as dep

### 0.4.7
* add modules ip and chalk as dependecies and remove from mocked

### < 0.4.6
* initial versions

## Credits
This Wrapper is based on the outstanding work and code from the following projects:
* [Homebridge](https://github.com/nfarina/homebridge) from [nfarina](http://twitter.com/nfarina)
* [HAP-NodeJS](https://github.com/KhaosT/HAP-NodeJS) from [KhaosT](http://twitter.com/khaost)

This project uses copies of most of the code from both projects to provide the functionality
