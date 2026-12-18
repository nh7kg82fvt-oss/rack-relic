'use strict';
const {createDevnetHandler} = require('../server/chip_devnet.cjs');
const ticket = require('../server/chip_sneakers.json');
module.exports = createDevnetHandler(process.env, ticket);
