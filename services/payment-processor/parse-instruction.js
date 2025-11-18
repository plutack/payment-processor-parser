const validator = require('@app-core/validator');

const spec = `root {
    accounts[] {
      id string
      balance number
      currency string
    }
    instruction string
  }`;

const parsedSpec = validator.parse(spec);

const SUPPORTED_CURRENCIES = ['NGN', 'USD', 'GBP', 'GHS'];

function createErrorResponse(statusReason, statusCode, accounts = [], extras = {}) {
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

  const tokens = instruction
    .trim()
    .split(/\s+/)
    .map((token) => token.toUpperCase());

  if (tokens.length === 0 || (tokens[0] !== 'DEBIT' && tokens[0] !== 'CREDIT')) {
    return createErrorResponse('Malformed instruction: unable to parse keywords', 'SY03');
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
        return createErrorResponse('Missing required keyword', 'SY01');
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
        return createErrorResponse('Missing required keyword', 'SY01');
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
        return createErrorResponse('Invalid date format', 'DT01', accounts, {
          type: instructionType,
          amount,
          currency,
          debitAccountId,
          creditAccountId,
        });
      }
    }
  } catch (e) {
    return createErrorResponse('Malformed instruction', 'SY03');
  }

  if (amount.isNaN() || amount <= 0) {
    return createErrorResponse('Amount must be a positive integer', 'AM01', accounts, {
      type: instructionType,
      amount,
      currency,
      debitAccountId,
      creditAccountId,
    });
  }

  if (!SUPPORTED_CURRENCIES.includes(currency)) {
    return createErrorResponse(
      `Unsupported currency. Only ${SUPPORTED_CURRENCIES.join(', ')} are supported`,
      'CU02',
      accounts,
      { type: instructionType, amount, currency, debitAccountId, creditAccountId }
    );
  }

  if (debitAccountId === creditAccountId) {
    return createErrorResponse('Debit and credit accounts cannot be the same', 'AC02', accounts, {
      type: instructionType,
      amount,
      currency,
      debitAccountId,
      creditAccountId,
    });
  }

  const debitAccount = accounts.find((acc) => acc.id === debitAccountId);
  const creditAccount = accounts.find((acc) => acc.id === creditAccountId);

  if (!debitAccount || !creditAccount) {
    return createErrorResponse('Account not found', 'AC03', accounts, {
      type: instructionType,
      amount,
      currency,
      debitAccountId,
      creditAccountId,
    });
  }

  if (debitAccount.currency !== creditAccount.currency) {
    return createErrorResponse('Account currency mismatch', 'CU01', accounts, {
      type: instructionType,
      amount,
      currency,
      debitAccountId,
      creditAccountId,
    });
  }

  if (debitAccount.balance < amount) {
    return createErrorResponse(
      `Insufficient funds in debit account. Has ${debitAccount.balance} ${debitAccount.currency}, needs ${amount} ${debitAccount.currency}`,
      'AC01',
      accounts,
      { type: instructionType, amount, currency, debitAccountId, creditAccountId }
    );
  }

  let status = 'successful';
  let statusCode = 'AP00';
  let statusReason = 'Transaction executed successfully';

  const now = new Date();
  now.setUTCHours(0, 0, 0, 0);

  if (executeBy) {
    const executeDate = new Date(executeBy);
    if (executeDate > now) {
      status = 'pending';
      statusCode = 'AP02';
      statusReason = 'Transaction scheduled for future execution';
    }
  }

  const processedAccounts = accounts
    .filter((acc) => acc.id === debitAccountId || acc.id === creditAccountId)
    .map((acc) => ({ ...acc }));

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
