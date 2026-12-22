#!/usr/bin/env node
/**
 * Copies Homebridge and HAP-NodeJS into this package (folders `homebridge/` and `hap-nodejs/`).
 *
 * Why copies: the wrapper does not publish a bridge, so the mDNS libraries of HAP-NodeJS and the Matter runtime of
 * Homebridge are not needed as dependencies.
 *
 * What happens:
 * - Both packages are ES modules and stay ES modules. The layout (`dist/` next to a package.json) is kept, because both
 *   read their version from `package.json`.
 * - HAP-NodeJS: all *.js files are copied. Homebridge: only the files reachable by static imports from server.js,
 *   user.js and logger.js are copied. The Matter runtime is only imported dynamically if Matter is enabled.
 * - Imports listed in REPLACED_IMPORTS point to the HAP-NodeJS copy or to `mocks/`.
 * - The PATCHES are applied.
 * - The script fails if a patch does not match anymore, or if a copy imports a package that is neither replaced nor a
 *   dependency in package.json.
 *
 * Usage: node scripts/vendor.mjs [homebridgeVersion]   (default: the version in homebridge/package.json)
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOMEBRIDGE_DIR = path.join(ROOT, 'homebridge');
const HAP_DIR = path.join(ROOT, 'hap-nodejs');

const HOMEBRIDGE_VERSION = process.argv[2] || readJson(path.join(HOMEBRIDGE_DIR, 'package.json')).version;

/** Files of Homebridge that index.js loads */
const HOMEBRIDGE_ENTRIES = ['dist/server.js', 'dist/user.js', 'dist/logger.js'];

/** Imported package -> file of this package that is imported instead */
const REPLACED_IMPORTS = new Map([
    ['@homebridge/hap-nodejs', 'hap-nodejs/dist/index.js'],
    ['@homebridge/ciao', 'mocks/ciao.js'],
    ['@homebridge/ciao/lib/util/domain-formatter.js', 'mocks/unused.js'],
    ['@homebridge/bonjour', 'mocks/unused.js'],
    ['dbus-native', 'mocks/unused.js'],
    ['qrcode-terminal', 'mocks/qrcode-terminal.js'],
]);

/** Dynamically imported packages of features that are not supported: HAP-NodeJS reports an error if they are used */
const MISSING_PACKAGES = new Set(['werift']);

/** Changes to the original files: [file in this package, search, replacement] */
const PATCHES = [
    // The bridge is not published to HomeKit, so its limits do not apply
    ['hap-nodejs/dist/lib/Accessory.js', /const MAX_ACCESSORIES = \d+;/, 'const MAX_ACCESSORIES = 1000000;'],
    ['hap-nodejs/dist/lib/Accessory.js', /const MAX_SERVICES = \d+;/, 'const MAX_SERVICES = 1000000;'],
    // External accessories are not bridged, but the wrapper needs their value changes too
    [
        'hap-nodejs/dist/lib/Accessory.js',
        /(handleCharacteristicChangeEvent\(accessory, service, change\) \{\n +if \()this\.bridged\)/,
        '$1this.bridged || accessory === this)',
    ],
    // The HAP server must not open a port
    [
        'hap-nodejs/dist/lib/util/eventedhttp.js',
        /^( +)listen\(targetPort, hostname\) \{\n/m,
        '$&$1    return; // homebridge-plugin-wrapper: the bridge is not published\n',
    ],
    // Homebridge 2 searches plugins only relative to its own location. Homebridge 1 used the paths of the main module,
    // which also finds plugins installed next to the application while the wrapper is hoisted.
    [
        'homebridge/dist/pluginManager.js',
        /const paths = require\.resolve\.paths\((['"])\1\);/,
        "const paths = [...(require.main?.paths ?? []), ...(require.resolve.paths('') ?? [])];",
    ],
];

const STATIC_IMPORT = /^((?:import|export)\b(?:[^'";]*?\bfrom)?\s*)(['"])([^'"]+)\2/gm;
const DYNAMIC_IMPORT = /\bimport\((['"])([^'"]+)\1\)/g;

function log(message) {
    console.log(`[vendor] ${message}`);
}

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function staticImports(source) {
    return [...source.matchAll(STATIC_IMPORT)].map(match => match[3]);
}

function install(tmp) {
    log(`installing homebridge@${HOMEBRIDGE_VERSION} into ${tmp}`);
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'vendor', version: '1.0.0', private: true }));
    execSync(`npm install --no-save --ignore-scripts --no-audit --no-fund homebridge@${HOMEBRIDGE_VERSION}`, {
        cwd: tmp,
        stdio: 'inherit',
    });
}

function allFiles(packageDir) {
    return fs
        .readdirSync(path.join(packageDir, 'dist'), { recursive: true })
        .filter(file => file.endsWith('.js'))
        .map(file => path.posix.join('dist', file.replaceAll('\\', '/')));
}

function reachableFiles(packageDir, entries) {
    const files = new Set(entries);
    for (const file of files) {
        for (const specifier of staticImports(fs.readFileSync(path.join(packageDir, file), 'utf8'))) {
            if (specifier.startsWith('.')) {
                files.add(path.posix.join(path.posix.dirname(file), specifier));
            }
        }
    }
    return [...files];
}

function replaceImports(source, target) {
    return source.replace(STATIC_IMPORT, (statement, start, quote, specifier) => {
        const replacement = REPLACED_IMPORTS.get(specifier);
        if (!replacement) {
            return statement;
        }
        return `${start}${quote}${path.posix.relative(path.posix.dirname(target), replacement)}${quote}`;
    });
}

function copyPackage(source, targetName, files) {
    const targetDir = path.join(ROOT, targetName);
    fs.rmSync(targetDir, { recursive: true, force: true });
    for (const file of files) {
        const target = path.posix.join(targetName, file);
        fs.mkdirSync(path.dirname(path.join(ROOT, target)), { recursive: true });
        fs.writeFileSync(
            path.join(ROOT, target),
            replaceImports(fs.readFileSync(path.join(source, file), 'utf8'), target),
        );
    }
    fs.copyFileSync(path.join(source, 'LICENSE'), path.join(targetDir, 'LICENSE'));
    const { name, version, license, type, engines } = readJson(path.join(source, 'package.json'));
    fs.writeFileSync(
        path.join(targetDir, 'package.json'),
        `${JSON.stringify({ name, version, private: true, license, type, engines }, null, 2)}\n`,
    );
    log(`${name} ${version}: ${files.length} files copied (Node.js ${engines.node})`);
}

function applyPatches() {
    for (const [file, search, replacement] of PATCHES) {
        const target = path.join(ROOT, file);
        const source = fs.readFileSync(target, 'utf8');
        if (!search.test(source)) {
            throw new Error(`Patch for ${file} does not match anymore: ${search}`);
        }
        fs.writeFileSync(target, source.replace(search, replacement));
    }
    log(`${PATCHES.length} patches applied`);
}

function checkImports() {
    const { dependencies } = readJson(path.join(ROOT, 'package.json'));
    const unknown = new Set();
    for (const dir of [HOMEBRIDGE_DIR, HAP_DIR]) {
        for (const file of allFiles(dir)) {
            const source = fs.readFileSync(path.join(dir, file), 'utf8');
            const specifiers = [...staticImports(source), ...[...source.matchAll(DYNAMIC_IMPORT)].map(match => match[2])];
            for (const specifier of specifiers) {
                const packageName = specifier.split('/', specifier.startsWith('@') ? 2 : 1).join('/');
                if (
                    !specifier.startsWith('.') &&
                    !isBuiltin(specifier) &&
                    !(packageName in dependencies) &&
                    !MISSING_PACKAGES.has(packageName)
                ) {
                    unknown.add(`${specifier} (${path.basename(dir)}/${file})`);
                }
            }
        }
    }
    if (unknown.size) {
        throw new Error(
            `Imported packages that are neither in the dependencies nor in REPLACED_IMPORTS:\n${[...unknown].join('\n')}`,
        );
    }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'homebridge-vendor-'));
try {
    install(tmp);
    const homebridge = path.join(tmp, 'node_modules', 'homebridge');
    const hap = path.join(tmp, 'node_modules', '@homebridge', 'hap-nodejs');
    copyPackage(hap, 'hap-nodejs', allFiles(hap));
    copyPackage(homebridge, 'homebridge', reachableFiles(homebridge, HOMEBRIDGE_ENTRIES));
    applyPatches();
    checkImports();
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}
