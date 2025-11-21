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

  const tokens = [];
  let currentToken = '';
  for (let i = 0; i < instruction.length; i++) {
    const char = instruction[i];
    if (char.trim() === '') {
      if (currentToken.length > 0) {
        tokens.push(currentToken);
        currentToken = '';
      }
    } else {
      currentToken += char;
    }
  }
  if (currentToken.length > 0) {
    tokens.push(currentToken);
  }
  const tokensUpper = tokens.map((t) => t.toUpperCase());

  if (tokens.length === 0 || (tokensUpper[0] !== 'DEBIT' && tokensUpper[0] !== 'CREDIT')) {
    throwPaymentProcessorErrorResponse({ statusCode: STATUS_CODES.SYNTAX.MALFORMED_INSTRUCTION });
  }

  const instructionType = tokensUpper[0];
  let amount;
  let currency;
  let debitAccountId;
  let creditAccountId;
  let executeBy = null;

  const isPositiveInteger = (str) => {
    if (!str || str.length === 0) return false;
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      if (code < 48 || code > 57) return false; // 0-9
    }
    return true;
  };

  const isValidAccountId = (str) => {
    if (!str || str.length === 0) return false;
    const allowedChars = '-.@';
    for (let i = 0; i < str.length; i++) {
      const char = str[i];
      const code = str.charCodeAt(i);
      // a-z (97-122), A-Z (65-90), 0-9 (48-57)
      const isAlphaNumeric =
        (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

      if (!isAlphaNumeric && !allowedChars.includes(char)) {
        return false;
      }
    }
    return true;
  };

  try {
    if (instructionType === 'DEBIT') {
      const fromIndex = tokensUpper.indexOf('FROM');
      const forIndex = tokensUpper.indexOf('FOR');
      const toIndex = tokensUpper.indexOf('TO');

      // Check for required keywords and their order: DEBIT ... FROM ... FOR CREDIT TO ...
      // We also need to check 'CREDIT' after 'FOR'
      const creditIndex = tokensUpper.indexOf('CREDIT', forIndex);

      if (fromIndex === -1 || forIndex === -1 || toIndex === -1 || creditIndex === -1) {
        throwPaymentProcessorErrorResponse({ statusCode: STATUS_CODES.SYNTAX.MISSING_KEYWORD });
      }

      // Verify order: DEBIT < FROM < FOR < CREDIT < TO
      if (
        !(fromIndex > 0 && forIndex > fromIndex && creditIndex > forIndex && toIndex > creditIndex)
      ) {
        throwPaymentProcessorErrorResponse({
          statusCode: STATUS_CODES.SYNTAX.INVALID_KEYWORD_ORDER,
        });
      }

      const [, amountStr, currencyStr] = tokens;

      // Validate amount is positive integer (no decimals)
      if (!isPositiveInteger(amountStr)) {
        throwPaymentProcessorErrorResponse({
          statusCode: STATUS_CODES.AMOUNT.POSITIVE_INTEGER,
          accounts,
          extras: { type: instructionType },
        });
      }

      amount = parseInt(amountStr, 10);
      currency = currencyStr.toUpperCase();

      // Extract Account IDs (case-sensitive)
      // FROM ACCOUNT [id] ...
      // We need to handle "ACCOUNT" keyword if present, but requirements say:
      // DEBIT [amount] [currency] FROM ACCOUNT [account_id] ...
      // "ACCOUNT" is a keyword.

      const accountKw1 = tokensUpper.indexOf('ACCOUNT', fromIndex);
      const accountKw2 = tokensUpper.indexOf('ACCOUNT', toIndex);

      if (accountKw1 === -1 || accountKw2 === -1) {
        throwPaymentProcessorErrorResponse({ statusCode: STATUS_CODES.SYNTAX.MISSING_KEYWORD });
      }

      debitAccountId = tokens.slice(accountKw1 + 1, forIndex).join(' ');
      creditAccountId = tokens
        .slice(
          accountKw2 + 1,
          tokensUpper.indexOf('ON') > -1 ? tokensUpper.indexOf('ON') : tokens.length
        )
        .join(' ');
    } else {
      // CREDIT format
      // CREDIT [amount] [currency] TO ACCOUNT [account_id] FOR DEBIT FROM ACCOUNT [account_id] ...
      const toIndex = tokensUpper.indexOf('TO');
      const forIndex = tokensUpper.indexOf('FOR');
      const fromIndex = tokensUpper.indexOf('FROM');
      const debitIndex = tokensUpper.indexOf('DEBIT', forIndex);

      if (toIndex === -1 || forIndex === -1 || fromIndex === -1 || debitIndex === -1) {
        throwPaymentProcessorErrorResponse({ statusCode: STATUS_CODES.SYNTAX.MISSING_KEYWORD });
      }

      // Verify order: CREDIT < TO < FOR < DEBIT < FROM
      if (!(toIndex > 0 && forIndex > toIndex && debitIndex > forIndex && fromIndex > debitIndex)) {
        throwPaymentProcessorErrorResponse({
          statusCode: STATUS_CODES.SYNTAX.INVALID_KEYWORD_ORDER,
        });
      }

      const [, amountStr, currencyStr] = tokens;

      // Validate amount is positive integer (no decimals)
      if (!isPositiveInteger(amountStr)) {
        throwPaymentProcessorErrorResponse({
          statusCode: STATUS_CODES.AMOUNT.POSITIVE_INTEGER,
          accounts,
          extras: { type: instructionType },
        });
      }

      amount = parseInt(amountStr, 10);
      currency = currencyStr.toUpperCase();

      const accountKw1 = tokensUpper.indexOf('ACCOUNT', toIndex);
      const accountKw2 = tokensUpper.indexOf('ACCOUNT', fromIndex);

      if (accountKw1 === -1 || accountKw2 === -1) {
        throwPaymentProcessorErrorResponse({ statusCode: STATUS_CODES.SYNTAX.MISSING_KEYWORD });
      }

      creditAccountId = tokens.slice(accountKw1 + 1, forIndex).join(' ');
      debitAccountId = tokens
        .slice(
          accountKw2 + 1,
          tokensUpper.indexOf('ON') > -1 ? tokensUpper.indexOf('ON') : tokens.length
        )
        .join(' ');
    }

    const onIndex = tokensUpper.indexOf('ON');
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

  // Account ID Validation
  if (!isValidAccountId(debitAccountId) || !isValidAccountId(creditAccountId)) {
    throwPaymentProcessorErrorResponse({
      statusCode: STATUS_CODES.ACCOUNT.INVALID_ID_FORMAT,
      accounts,
      extras: { type: instructionType, amount, currency, debitAccountId, creditAccountId },
    });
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
  // Requirement: "accounts - Array of ONLY the two accounts involved... Must maintain the exact order from the request accounts array"
  // The current implementation filters from `accounts` (which is the request array), so order is preserved.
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
