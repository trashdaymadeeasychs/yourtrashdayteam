'use strict';

const { services, respond, readJson, failure, RequestError } = require('./_shared/runtime');
const { normalize, prepare, complete } = require('./_shared/enrollment');
const { LEAD_ID_RE } = require('./_shared/leads');

exports.handler = async function (event) {
  try {
    const body = readJson(event);
    if (body.action === 'complete') {
      if (!LEAD_ID_RE.test(body.submission_id) || !/^seti_[A-Za-z0-9]+$/.test(body.setup_id)) {
        throw new RequestError('Invalid submission.');
      }
      return respond(200, await complete(services(), body.setup_id, body.submission_id));
    }
    const data = normalize(body);
    return respond(200, await prepare(services(), data));
  } catch (error) {
    return failure(error);
  }
};
