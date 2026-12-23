import util from 'node:util';
import chalk from 'chalk';
/**
 * Log levels to indicate importance of the logged message.
 * Every level gives the message a certain color (the timestamp is always white and the prefix cyan).
 *
 * - INFO: no color
 * - SUCCESS: green
 * - WARN: yellow
 * - ERROR: red
 * - DEBUG: gray
 *
 * Messages with DEBUG level are only displayed if explicitly enabled.
 *
 * This is a `const enum`. A plugin built with plain `tsc` gets the value written into its code at
 * compile time. A plugin built with `isolatedModules` or `verbatimModuleSyntax` (esbuild, tsx, swc,
 * Vite) can not use it: TypeScript reports TS2748 ("Cannot access ambient const enums"). Call the
 * method of the level instead: `log.info(...)`, `log.warn(...)`, `log.error(...)`, `log.debug(...)`.
 * It stays a `const enum` for now: as a normal enum, every plugin built with plain `tsc` would start
 * to import the `homebridge` package at run time.
 */
// eslint-disable-next-line no-restricted-syntax
export var LogLevel;
(function (LogLevel) {
    LogLevel["INFO"] = "info";
    LogLevel["SUCCESS"] = "success";
    LogLevel["WARN"] = "warn";
    LogLevel["ERROR"] = "error";
    LogLevel["DEBUG"] = "debug";
})(LogLevel || (LogLevel = {}));
/**
 * Logger class
 */
export class Logger {
    static internal = new Logger();
    static loggerCache = new Map(); // global cache of logger instances by plugin name
    static debugEnabled = false;
    static timestampEnabled = true;
    prefix;
    constructor(prefix) {
        this.prefix = prefix;
    }
    /**
     * Creates a new Logging device with a specified prefix.
     *
     * @param prefix {string} - the prefix of the logger
     */
    static withPrefix(prefix) {
        const loggerStuff = Logger.loggerCache.get(prefix);
        if (loggerStuff) {
            return loggerStuff;
        }
        else {
            const logger = new Logger(prefix);
            // The device is a function (INFO logging) that also carries a method for each level.
            // Every method is bound to the device, so it still works when a plugin passes it around
            // on its own (`promise.catch(log.error)`, `emitter.on('error', log.warn)`, `const { debug } = log`).
            // The device itself is the `this`, as it is for `log.info('x')`, so `log.prefix` stays the prefix in use.
            const device = logger.info.bind(logger);
            const logging = Object.assign(device, {
                prefix,
                info: logger.info.bind(device),
                success: logger.success.bind(device),
                warn: logger.warn.bind(device),
                error: logger.error.bind(device),
                debug: logger.debug.bind(device),
                log: logger.log.bind(device),
            });
            Logger.loggerCache.set(prefix, logging);
            return logging;
        }
    }
    /**
     * Turns on debug level logging. Off by default.
     *
     * @param enabled {boolean}
     */
    static setDebugEnabled(enabled = true) {
        Logger.debugEnabled = enabled;
    }
    /**
     * Turns on inclusion of timestamps in log messages. On by default.
     *
     * @param enabled {boolean}
     */
    static setTimestampEnabled(enabled = true) {
        Logger.timestampEnabled = enabled;
    }
    /**
     * Check if timestamps are enabled in log messages.
     *
     * @returns {boolean} true if timestamps are enabled
     */
    static isTimestampEnabled() {
        return Logger.timestampEnabled;
    }
    /**
     * Forces color in logging output, even if it seems like color is unsupported.
     */
    static forceColor() {
        // `1` is basic 16 colour support, which is all Homebridge uses. Never lower a level that is
        // already higher: on a terminal with 256 or true colour, a plugin that uses chalk keeps it.
        chalk.level = Math.max(chalk.level, 1);
    }
    info(message, ...parameters) {
        this.log("info" /* LogLevel.INFO */, message, ...parameters);
    }
    success(message, ...parameters) {
        this.log("success" /* LogLevel.SUCCESS */, message, ...parameters);
    }
    warn(message, ...parameters) {
        this.log("warn" /* LogLevel.WARN */, message, ...parameters);
    }
    error(message, ...parameters) {
        this.log("error" /* LogLevel.ERROR */, message, ...parameters);
    }
    debug(message, ...parameters) {
        this.log("debug" /* LogLevel.DEBUG */, message, ...parameters);
    }
    log(level, message, ...parameters) {
        if (level === "debug" /* LogLevel.DEBUG */ && !Logger.debugEnabled) {
            return;
        }
        message = util.format(message, ...parameters);
        let loggingFunction = console.log; // eslint-disable-line no-console
        switch (level) {
            case "success" /* LogLevel.SUCCESS */:
                message = chalk.green(message);
                break;
            case "warn" /* LogLevel.WARN */:
                message = chalk.yellow(message);
                loggingFunction = console.error;
                break;
            case "error" /* LogLevel.ERROR */:
                message = chalk.red(message);
                loggingFunction = console.error;
                break;
            case "debug" /* LogLevel.DEBUG */:
                message = chalk.gray(message);
                break;
        }
        if (this.prefix) {
            message = `${getLogPrefix(this.prefix)} ${message}`;
        }
        if (Logger.timestampEnabled) {
            const date = new Date();
            message = chalk.white(`[${date.toLocaleString()}] `) + message;
        }
        loggingFunction(message);
    }
}
/**
 * The prefix as it is written in front of a log message: in square brackets, in cyan.
 * @param prefix - the name of the plugin, accessory or Homebridge part that logs
 */
export function getLogPrefix(prefix) {
    return chalk.cyan(`[${prefix}]`);
}
//# sourceMappingURL=logger.js.map