const test = require('node:test');
const assert = require('node:assert/strict');
const { configured } = require('../utils/integrations');
const { alertAdmins } = require('../utils/twoStep');

test('alertAdmins returns whether email is configured without blocking the change response', () => {
  const oldSetImmediate = global.setImmediate;
  const oldEmail = configured.email;
  global.setImmediate = () => 0;
  configured.email = () => true;

  try {
    const req = {
      user: { firstName: 'Test', lastName: 'Admin', email: 'admin@example.com' },
      ip: '127.0.0.1',
    };
    assert.equal(alertAdmins(req, 'Updated integration credentials'), true);
    configured.email = () => false;
    assert.equal(alertAdmins(req, 'Updated integration credentials'), false);
  } finally {
    global.setImmediate = oldSetImmediate;
    configured.email = oldEmail;
  }
});
