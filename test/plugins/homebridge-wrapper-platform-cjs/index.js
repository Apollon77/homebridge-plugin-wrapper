'use strict';

const { WrapperTestPlatform } = require('./platform.js');

module.exports = api => api.registerPlatform('WrapperTestPlatform', WrapperTestPlatform);
