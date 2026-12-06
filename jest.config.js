/** @type {import('jest').Config} */
module.exports = {
  preset: "ts-jest",
  testEnvironment: "node",
  roots: ["<rootDir>/tests"],
  globalSetup: "<rootDir>/tests/globalSetup.ts",
  // All test files share one database and truncate it between tests,
  // so run them one file at a time to stop files wiping each other's data.
  maxWorkers: 1,
};
