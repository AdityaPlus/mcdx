/**
 * CodeNoker Key Generator
 * Usage: node keygen.js <MACHINE_ID>
 */
const crypto = require('crypto');

const SALT = "CN-9283-XKQP-2025-SYSTEM-v1"; // MUST MATCH main.ts

const machineId = process.argv[2];

if (!machineId) {
  console.log("Usage: node keygen.js <MACHINE_ID>");
  process.exit(1);
}

const key = crypto
  .createHash('sha256')
  .update(machineId + SALT)
  .digest('hex')
  .substring(0, 16)
  .toUpperCase();

const formatted = key.match(/.{1,4}/g).join('-');

console.log("\n========================================");
console.log("  CODENOKER ACTIVATION KEY GENERATOR");
console.log("========================================");
console.log(`Machine ID: ${machineId}`);
console.log(`License Key: ${formatted}`);
console.log("========================================\n");
