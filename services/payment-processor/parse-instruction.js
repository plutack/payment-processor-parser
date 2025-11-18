const validator = require('@app-core/validator');
const appError = require('@app-core/errors/app-error');
const { PaymentProcessorMessages } = require('@app/messages');
const { SUPPORTED_CURRENCIES, STATUS_CODES } = require('./constants');

const spec = `root {
  accounts[] {
    id string
    balance number
    currency string
  }
  instruction string
}`;
const parsedSpec = validator.parse(spec);

function throwAppErrorResponse({ statusCode, accounts = [], extras = {} }) {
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

function parseInstruction(serviceData) {
  const data = validator.validate(serviceData, parsedSpec);
  const { instruction, accounts } = data;

  const tokens = instruction.trim().split(/\s+/);

  if (tokens.length === 0 || (tokens[0] !== 'DEBIT' && tokens[0] !== 'CREDIT')) {
    throwAppErrorResponse({ statusCode: STATUS_CODES.SYNTAX.MALFORMED_INSTRUCTION });
  }

  const instructionType = tokens[0];
  let amount;
  let currency;
  let debitAccountId;
  let creditAccountId;
  let executeBy = null;

  try {
    if (instructionType === 'DEBIT') {
      const fromIndex = tokens.indexOf('FROM');
      const forIndex = tokens.indexOf('FOR');
      const toIndex = tokens.indexOf('TO');
      if (fromIndex === -1 || forIndex === -1 || toIndex === -1) {
        throwAppErrorResponse({ statusCode: STATUS_CODES.SYNTAX.MISSING_KEYWORD });
      }

      const [, amountStr, currencyStr] = tokens;
      amount = parseInt(amountStr, 10);
      currency = currencyStr.toUpperCase();
      debitAccountId = tokens.slice(fromIndex + 2, forIndex).join(' ');
      creditAccountId = tokens
        .slice(toIndex + 2, tokens.indexOf('ON') > -1 ? tokens.indexOf('ON') : tokens.length)
        .join(' ');
    } else {
      // CREDIT format
      const toIndex = tokens.indexOf('TO');
      const forIndex = tokens.indexOf('FOR');
      const fromIndex = tokens.indexOf('FROM');
      if (toIndex === -1 || forIndex === -1 || fromIndex === -1) {
        throwAppErrorResponse({ statusCode: STATUS_CODES.SYNTAX.MISSING_KEYWORD });
      }

      const [, amountStr, currencyStr] = tokens;
      amount = parseInt(amountStr, 10);
      currency = currencyStr.toUpperCase();
      creditAccountId = tokens.slice(toIndex + 2, forIndex).join(' ');
      debitAccountId = tokens
        .slice(fromIndex + 2, tokens.indexOf('ON') > -1 ? tokens.indexOf('ON') : tokens.length)
        .join(' ');
    }

    const onIndex = tokens.indexOf('ON');
    if (onIndex > -1) {
      executeBy = tokens[onIndex + 1];
      if (!/^\d{4}-\d{2}-\d{2}$/.test(executeBy)) {
        throwAppErrorResponse({
          statusCode: STATUS_CODES.DATE.INVALID_FORMAT,
          accounts,
          extras: {
            type: instructionType,
            amount,
            currency,
            debitAccountId,
            creditAccountId,
            executeBy,
          },
        });
      }
    }
  } catch (e) {
    if (!e.isApplicationError) {
      throwAppErrorResponse({ statusCode: STATUS_CODES.SYNTAX.MALFORMED_INSTRUCTION });
    }
    throw e; // already an appError
  }

  if (Number.isNaN(amount) || amount <= 0) {
    throwAppErrorResponse({
      statusCode: STATUS_CODES.AMOUNT.POSITIVE_INTEGER,
      accounts,
      extras: { type: instructionType, amount, currency, debitAccountId, creditAccountId },
    });
  }

  if (!SUPPORTED_CURRENCIES.includes(currency)) {
    throwAppErrorResponse({
      statusCode: STATUS_CODES.CURRENCY.UNSUPPORTED,
      accounts,
      extras: { type: instructionType, amount, currency, debitAccountId, creditAccountId },
    });
  }

  if (debitAccountId === creditAccountId) {
    throwAppErrorResponse({
      statusCode: STATUS_CODES.ACCOUNT.SAME_DEBIT_CREDIT,
      accounts,
      extras: { type: instructionType },
    });
  }

  const debitAccount = accounts.find((acc) => acc.id === debitAccountId);
  const creditAccount = accounts.find((acc) => acc.id === creditAccountId);

  if (!debitAccount || !creditAccount) {
    throwAppErrorResponse({
      statusCode: STATUS_CODES.ACCOUNT.NOT_FOUND,
      accounts,
      extras: { type: instructionType, amount, currency, debitAccountId, creditAccountId },
    });
  }

  if (debitAccount.currency !== creditAccount.currency) {
    throwAppErrorResponse({
      statusCode: STATUS_CODES.CURRENCY.MISMATCH,
      accounts,
      extras: { type: instructionType, amount, currency, debitAccountId, creditAccountId },
    });
  }

  if (debitAccount.balance < amount) {
    throwAppErrorResponse({
      statusCode: STATUS_CODES.ACCOUNT.INSUFFICIENT_FUNDS,
      accounts,
      extras: { type: instructionType, amount, currency, debitAccountId, creditAccountId },
    });
  }

  // determine execution status
  let status = 'successful';
  let statusCode = STATUS_CODES.EXECUTION.SUCCESSFUL;
  let statusReason = 'Transaction executed successfully';

  const now = new Date();
  now.setUTCHours(0, 0, 0, 0);

  if (executeBy) {
    const executeDate = new Date(executeBy);
    if (executeDate > now) {
      status = 'pending';
      statusCode = STATUS_CODES.EXECUTION.PENDING;
      statusReason = 'Transaction scheduled for future execution';
    }
  }

  // make shallow copies for response
  const matched = accounts.filter((acc) => acc.id === debitAccountId || acc.id === creditAccountId);
  const processedAccounts = matched.map((acc) => ({ ...acc }));

  if (status === 'successful') {
    processedAccounts.forEach((acc) => {
      acc.balance_before = accounts.find((a) => a.id === acc.id).balance;
      if (acc.id === debitAccountId) acc.balance -= amount;
      if (acc.id === creditAccountId) acc.balance += amount;
    });
  } else {
    processedAccounts.forEach((acc) => {
      acc.balance_before = acc.balance;
    });
  }

  return {
    type: instructionType,
    amount,
    currency,
    debit_account: debitAccountId,
    credit_account: creditAccountId,
    execute_by: executeBy,
    status,
    status_reason: statusReason,
    status_code: statusCode,
    accounts: processedAccounts,
  };
}

module.exports = parseInstruction;
