const { PaymentProcessorMessages } = require('@app/messages');
const appError = require('@app-core/errors/app-error');

function throwPaymentProcessorErrorResponse({ statusCode, accounts = [], extras = {} }) {
  const statusReason = PaymentProcessorMessages[statusCode] || 'An unknown error occurred';
  const response = {
    type: extras.type || null,
    amount: extras.amount || null,
    currency: extras.currency || null,
    debit_account: extras.debitAccountId || null,
    credit_account: extras.creditAccountId || null,
    execute_by: extras.executeBy || null,
    status: 'failed',
    status_reason: statusReason,
    status_code: statusCode,
    accounts: accounts.map((acc) => ({
      ...acc,
      balance_before: acc.balance,
    })),
  };

  appError(statusReason, statusCode, { context: response });
}

module.exports = throwPaymentProcessorErrorResponse;
