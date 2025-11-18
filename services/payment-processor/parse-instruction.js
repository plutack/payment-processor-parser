const validator = require('@app-core/validator');
const { SUPPORTED_CURRENCIES, STATUS_CODES } = require('./constants');
const { STATUS_MESSAGES } = require('./status-messages');

const spec = `root {
    accounts[] {
      id string
      balance number
      currency string
    }
    instruction string
  }`;

const parsedSpec = validator.parse(spec);

function createErrorResponse(statusCode, accounts = [], extras = {}) {
  const statusReason = STATUS_MESSAGES[statusCode] || 'An unknown error occurred';
  const response = {
    type: null,
    amount: null,
    currency: null,
    debit_account: null,
    credit_account: null,
    execute_by: null,
    status: 'failed',
    status_reason: statusReason,
    status_code: statusCode,
    accounts,
  };

  if (extras.type) response.type = extras.type;
  if (extras.amount) response.amount = extras.amount;
  if (extras.currency) response.currency = extras.currency;
  if (extras.debitAccountId) response.debit_account = extras.debitAccountId;
  if (extras.creditAccountId) response.credit_account = extras.creditAccountId;

  return response;
}

function parseInstruction(serviceData) {
  const data = validator.validate(serviceData, parsedSpec);
  const { instruction, accounts } = data;

  const tokens = instruction.trim().split(/\s+/);

  if (tokens.length === 0 || (tokens[0] !== 'DEBIT' && tokens[0] !== 'CREDIT')) {
    return createErrorResponse(STATUS_CODES.SYNTAX.MALFORMED_INSTRUCTION);
  }

  const instructionType = tokens[0];
  let amount;
  let currency;
  let debitAccountId;
  let creditAccountId;
  let executeBy = null;

  try {
    if (instructionType === 'DEBIT') {
      // DEBIT [amount] [currency] FROM ACCOUNT [debitAccountId] FOR CREDIT TO ACCOUNT [creditAccountId] [ON [date]]
      if (
        tokens[3] !== 'FROM' ||
        tokens[4] !== 'ACCOUNT' ||
        tokens.indexOf('FOR') === -1 ||
        tokens.indexOf('CREDIT') === -1 ||
        tokens.indexOf('TO') === -1
      ) {
        return createErrorResponse(STATUS_CODES.SYNTAX.MISSING_KEYWORD);
      }
      const fromIndex = tokens.indexOf('FROM');
      const forIndex = tokens.indexOf('FOR');

      const [, amountStr, currencyStr] = tokens;
      amount = parseInt(amountStr, 10);
      currency = currencyStr;
      debitAccountId = tokens.slice(fromIndex + 2, forIndex).join(' ');
      creditAccountId = tokens
        .slice(
          tokens.indexOf('TO') + 2,
          tokens.indexOf('ON') > -1 ? tokens.indexOf('ON') : tokens.length
        )
        .join(' ');
    } else {
      // CREDIT
      // CREDIT [amount] [currency] TO ACCOUNT [creditAccountId] FOR DEBIT FROM ACCOUNT [debitAccountId] [ON [date]]
      if (
        tokens[3] !== 'TO' ||
        tokens[4] !== 'ACCOUNT' ||
        tokens.indexOf('FOR') === -1 ||
        tokens.indexOf('DEBIT') === -1 ||
        tokens.indexOf('FROM') === -1
      ) {
        return createErrorResponse(STATUS_CODES.SYNTAX.MISSING_KEYWORD);
      }
      const toIndex = tokens.indexOf('TO');
      const forIndex = tokens.indexOf('FOR');
      const [, amountStr, currencyStr] = tokens;
      amount = parseInt(amountStr, 10);
      currency = currencyStr;
      creditAccountId = tokens.slice(toIndex + 2, forIndex).join(' ');
      debitAccountId = tokens
        .slice(
          tokens.indexOf('FROM') + 2,
          tokens.indexOf('ON') > -1 ? tokens.indexOf('ON') : tokens.length
        )
        .join(' ');
    }

    const onIndex = tokens.indexOf('ON');
    if (onIndex > -1) {
      executeBy = tokens[onIndex + 1];
      if (!/^\d{4}-\d{2}-\d{2}$/.test(executeBy)) {
        return createErrorResponse(STATUS_CODES.DATE.INVALID_FORMAT, accounts, {
          type: instructionType,
          amount,
          currency,
          debitAccountId,
          creditAccountId,
        });
      }
    }
  } catch (e) {
    return createErrorResponse(STATUS_CODES.SYNTAX.MALFORMED_INSTRUCTION);
  }

  if (Number.isNaN(amount) || amount <= 0) {
    return createErrorResponse(STATUS_CODES.AMOUNT.POSITIVE_INTEGER, accounts, {
      type: instructionType,
      amount,
      currency,
      debitAccountId,
      creditAccountId,
    });
  }

  if (!SUPPORTED_CURRENCIES.includes(currency)) {
    return createErrorResponse(STATUS_CODES.CURRENCY.UNSUPPORTED, accounts, {
      type: instructionType,
      amount,
      currency,
      debitAccountId,
      creditAccountId,
    });
  }

  if (debitAccountId === creditAccountId) {
    return createErrorResponse(STATUS_CODES.ACCOUNT.SAME_DEBIT_CREDIT, accounts, {
      type: instructionType,
    });
  }

  const debitAccount = accounts.find((acc) => acc.id === debitAccountId);
  const creditAccount = accounts.find((acc) => acc.id === creditAccountId);

  if (!debitAccount || !creditAccount) {
    return createErrorResponse(STATUS_CODES.ACCOUNT.NOT_FOUND, accounts, {
      type: instructionType,
      amount,
      currency,
      debitAccountId,
      creditAccountId,
    });
  }

  if (debitAccount.currency !== creditAccount.currency) {
    return createErrorResponse(STATUS_CODES.CURRENCY.MISMATCH, accounts, {
      type: instructionType,
      amount,
      currency,
      debitAccountId,
      creditAccountId,
    });
  }

  if (debitAccount.balance < amount) {
    return createErrorResponse(STATUS_CODES.ACCOUNT.INSUFFICIENT_FUNDS, accounts, {
      type: instructionType,
      amount,
      currency,
      debitAccountId,
      creditAccountId,
    });
  }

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

  // select debit and credit accounts, then make shallow copies (avoid mutating original accounts)
  const matched = accounts.filter((acc) => acc.id === debitAccountId || acc.id === creditAccountId);
  const processedAccounts = matched.map((acc) => ({ ...acc }));

  if (status === 'successful') {
    processedAccounts.forEach((acc) => {
      acc.balance_before = accounts.find((a) => a.id === acc.id).balance;
      if (acc.id === debitAccountId) {
        acc.balance -= amount;
      }
      if (acc.id === creditAccountId) {
        acc.balance += amount;
      }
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
