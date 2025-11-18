const { createHandler } = require('@app-core/server');
const { appLogger } = require('@app-core/logger');
const parseInstructionService = require('@app/services/payment-processor/parse-instruction');

module.exports = createHandler({
  path: '/payment-instructions',
  method: 'post',
  middlewares: [],
  async onResponseEnd(rc, rs) {
    appLogger.info({ requestContext: rc, response: rs }, 'payment instruction executed');
  },
  async handler(rc, helpers) {
    const payload = rc.body;

    const response = parseInstructionService(payload);

    if (response.status === 'failed') {
      return {
        status: helpers.http_statuses.HTTP_400_BAD_REQUEST,
        data: response,
      };
    }

    return {
      status: helpers.http_statuses.HTTP_200_OK,
      data: response,
    };
  },
});
