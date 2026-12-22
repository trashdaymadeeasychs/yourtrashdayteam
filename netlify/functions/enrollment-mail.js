'use strict';

const { services } = require('./_shared/runtime');
const { drain } = require('./_shared/mail');

exports.handler = async function () {
  await drain(services());
  return { statusCode: 200 };
};
