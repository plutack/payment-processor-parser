const validator = require('@app-core/validator');
const throwPaymentProcessorErrorResponse = require('@app/services/helpers/service-error');
const { SUPPORTED_CURRENCIES, STATUS_CODES } = require('@app/services/payment-processor/constants');

const spec = `root {
  accounts[] {
    id string
    balance number
    currency string
  }
  instruction string
}`;
const parsedSpec = validator.parse(spec);

function parseInstruction(serviceData) {
  const data = validator.validate(serviceData, parsedSpec);
  const { instruction, accounts } = data;

  const tokens = instruction.trim().split(/\s+/);

  if (tokens.length === 0 || (tokens[0] !== 'DEBIT' && tokens[0] !== 'CREDIT')) {
    throwPaymentProcessorErrorResponse({ statusCode: STATUS_CODES.SYNTAX.MALFORMED_INSTRUCTION });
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
        throwPaymentProcessorErrorResponse({ statusCode: STATUS_CODES.SYNTAX.MISSING_KEYWORD });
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
        throwPaymentProcessorErrorResponse({ statusCode: STATUS_CODES.SYNTAX.MISSING_KEYWORD });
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

      // validate YYYY-MM-DD format
      let isValidDate = false;
      if (typeof executeBy === 'string' && tokens[tokens.length - 1] === executeBy) {
        const parts = executeBy.split('-');
        if (parts.length === 3) {
          const [yStr, mStr, dStr] = parts;
          // require YYYY-MM-DD with exact segment lengths
          if (yStr.length === 4 && mStr.length === 2 && dStr.length === 2) {
            const year = Number(yStr);
            const month = Number(mStr);
            const day = Number(dStr);
            if (
              Number.isInteger(year) &&
              !Number.isNaN(year) &&
              Number.isInteger(month) &&
              Number.isInteger(day) &&
              month >= 1 &&
              month <= 12 &&
              day >= 1
            ) {
              // days in month (handles leap years)
              const daysInMonth = new Date(year, month, 0).getDate();
              if (day <= daysInMonth) {
                const dt = new Date(`${yStr}-${mStr}-${dStr}T00:00:00Z`);
                if (
                  !Number.isNaN(dt.getTime()) &&
                  dt.getUTCFullYear() === year &&
                  dt.getUTCMonth() + 1 === month &&
                  dt.getUTCDate() === day
                ) {
                  isValidDate = true;
                }
              }
            }
          }
        }
      }

      if (!isValidDate) {
        throwPaymentProcessorErrorResponse({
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
      throwPaymentProcessorErrorResponse({ statusCode: STATUS_CODES.SYNTAX.MALFORMED_INSTRUCTION });
    }
    throw e;
  }

  if (Number.isNaN(amount) || amount <= 0) {
    throwPaymentProcessorErrorResponse({
      statusCode: STATUS_CODES.AMOUNT.POSITIVE_INTEGER,
      accounts,
      extras: { type: instructionType, amount, currency, debitAccountId, creditAccountId },
    });
  }

  if (!SUPPORTED_CURRENCIES.includes(currency)) {
    throwPaymentProcessorErrorResponse({
      statusCode: STATUS_CODES.CURRENCY.UNSUPPORTED,
      accounts,
      extras: { type: instructionType, amount, currency, debitAccountId, creditAccountId },
    });
  }

  if (debitAccountId === creditAccountId) {
    throwPaymentProcessorErrorResponse({
      statusCode: STATUS_CODES.ACCOUNT.SAME_DEBIT_CREDIT,
      accounts,
      extras: { type: instructionType },
    });
  }

  const debitAccount = accounts.find((acc) => acc.id === debitAccountId);
  const creditAccount = accounts.find((acc) => acc.id === creditAccountId);

  if (!debitAccount || !creditAccount) {
    throwPaymentProcessorErrorResponse({
      statusCode: STATUS_CODES.ACCOUNT.NOT_FOUND,
      accounts,
      extras: { type: instructionType, amount, currency, debitAccountId, creditAccountId },
    });
  }

  if (debitAccount.currency !== creditAccount.currency) {
    throwPaymentProcessorErrorResponse({
      statusCode: STATUS_CODES.CURRENCY.MISMATCH,
      accounts,
      extras: { type: instructionType, amount, currency, debitAccountId, creditAccountId },
    });
  }

  if (debitAccount.balance < amount) {
    throwPaymentProcessorErrorResponse({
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
